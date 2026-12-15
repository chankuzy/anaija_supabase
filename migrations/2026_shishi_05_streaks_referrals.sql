-- Anaija Shishi · migration 05 · streaks (derived from the ledger) and referrals. Both reward rules are INACTIVE dev defaults.
begin;

insert into public.shishi_config (key, value) values ('referral_retention_days', '7'::jsonb) on conflict (key) do nothing;

insert into public.shishi_reward_rules (key, label, category, amount, source, active, requires_review) values
  ('referral.invitee_activated', 'Referral: invited friend finished setup (dev default)', 'referral', 10, 'promotional', false, false),
  ('referral.inviter_retained',  'Referral: invited friend stayed active (dev default)',  'referral', 50, 'contribution', false, true)
on conflict (key) do nothing;

create table if not exists public.referral_codes (
  user_id bigint primary key references public.users(id),
  code text not null unique,
  opens bigint not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.referrals (
  id bigint generated always as identity primary key,
  inviter_id bigint not null references public.users(id),
  invitee_id bigint not null unique references public.users(id),
  code text not null,
  status text not null default 'registered' check (status in ('registered','activated','retained','rejected')),
  registered_at timestamptz not null default now(),
  activated_at timestamptz,
  retained_at timestamptz,
  invitee_rewarded boolean not null default false,
  inviter_rewarded boolean not null default false,
  constraint referrals_not_self check (inviter_id <> invitee_id)
);
create index if not exists referrals_inviter_idx on public.referrals (inviter_id, id desc);

-- Streak: consecutive Lagos days with a participation.daily credit/hold. Display only; awards nothing.
create or replace function public.shishi_streak(p_user bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare tz text; today date; ds date[]; d date; prev date; cur int := 0; best int := 0; run int := 0; wk jsonb;
begin
  tz := coalesce((select value #>> '{}' from shishi_config where key = 'timezone'), 'Africa/Lagos');
  today := (now() at time zone tz)::date;
  select coalesce(array_agg(x order by x), '{}'::date[]) into ds from (
    select distinct (case when ref_id ~ '^\d{4}-\d{2}-\d{2}$' then ref_id::date end) as x
      from shishi_ledger
     where user_id = p_user and rule_key = 'participation.daily' and ref_type = 'day' and kind in ('credit','hold')
  ) s where x is not null;
  foreach d in array ds loop
    if prev is not null and d = prev + 1 then run := run + 1; else run := 1; end if;
    best := greatest(best, run); prev := d;
  end loop;
  d := case when today = any(ds) then today when today - 1 = any(ds) then today - 1 else null end;
  if d is not null then
    while d = any(ds) loop cur := cur + 1; d := d - 1; end loop;
  end if;
  select jsonb_agg(jsonb_build_object('date', (today - 6 + i), 'done', (today - 6 + i) = any(ds)) order by i)
    into wk from generate_series(0, 6) i;
  return jsonb_build_object('current', cur, 'best', best, 'today_done', today = any(ds), 'week', wk);
end $$;

create or replace function public.referral_code_for(p_user bigint) returns text
language plpgsql security definer set search_path = public as $$
declare c text; i int := 0;
begin
  select code into c from referral_codes where user_id = p_user;
  if found then return c; end if;
  loop
    i := i + 1;
    c := (select string_agg(substr('ABCDEFGHJKLMNPQRSTUVWXYZ23456789', 1 + floor(random() * 32)::int, 1), '') from generate_series(1, 8));
    begin
      insert into referral_codes (user_id, code) values (p_user, c) on conflict (user_id) do nothing;
      select code into c from referral_codes where user_id = p_user;
      return c;
    exception when unique_violation then
      if i > 10 then raise; end if;
    end;
  end loop;
end $$;

create or replace function public.referral_open(p_code text) returns boolean
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update referral_codes set opens = opens + 1 where code = upper(trim(p_code));
  get diagnostics n = row_count;
  return n > 0;
end $$;

-- Called once, by social-auth, for a brand-new account. Never for existing users.
create or replace function public.referral_attach(p_invitee bigint, p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare inv bigint; cc text := upper(trim(p_code));
begin
  select user_id into inv from referral_codes where code = cc;
  if not found then return jsonb_build_object('attached', false, 'reason', 'invalid_code'); end if;
  if inv = p_invitee then return jsonb_build_object('attached', false, 'reason', 'self_referral'); end if;
  if not exists (select 1 from users where id = inv and is_active and deleted_at is null) then
    return jsonb_build_object('attached', false, 'reason', 'inviter_ineligible');
  end if;
  insert into referrals (inviter_id, invitee_id, code) values (inv, p_invitee, cc) on conflict (invitee_id) do nothing;
  if not found then return jsonb_build_object('attached', false, 'reason', 'already_referred'); end if;
  return jsonb_build_object('attached', true);
end $$;

-- Moves a user's referrals (as inviter or invitee) forward and pays through shishi_award. Idempotent; safe to call often.
-- Activated = invitee finished profile setup. Retained = invitee posted or commented after the retention window.
create or replace function public.referral_advance_for(p_user bigint) returns void
language plpgsql security definer set search_path = public as $$
declare r record; ud record; st text; inv_ok boolean; inr_ok boolean; res jsonb; days int; due timestamptz;
begin
  days := coalesce((select (value #>> '{}')::int from shishi_config where key = 'referral_retention_days'), 7);
  for r in select * from referrals
            where status <> 'rejected' and (inviter_id = p_user or invitee_id = p_user)
              and not (status = 'retained' and invitee_rewarded and inviter_rewarded) loop
    st := r.status; inv_ok := r.invitee_rewarded; inr_ok := r.inviter_rewarded;
    select is_active, deleted_at, profile_completed into ud from users where id = r.invitee_id;
    if not found or not ud.is_active or ud.deleted_at is not null then
      update referrals set status = 'rejected' where id = r.id;
      continue;
    end if;
    due := r.registered_at + make_interval(days => days);
    if st = 'registered' and ud.profile_completed then
      update referrals set status = 'activated', activated_at = now() where id = r.id;
      st := 'activated';
    end if;
    if st = 'activated' and now() >= due and (
         exists (select 1 from posts p where p.user_id = r.invitee_id and p.created_at >= due)
      or exists (select 1 from comments c where c.user_id = r.invitee_id and c.created_at >= due)) then
      update referrals set status = 'retained', retained_at = now() where id = r.id;
      st := 'retained';
    end if;
    if st in ('activated','retained') and not inv_ok then
      res := shishi_award(r.invitee_id, 'referral.invitee_activated', 'referral', r.id::text,
                          'award:referral.invitee_activated:' || r.invitee_id || ':referral:' || r.id);
      if coalesce((res ->> 'awarded')::boolean, false) then update referrals set invitee_rewarded = true where id = r.id; end if;
    end if;
    if st = 'retained' and not inr_ok then
      res := shishi_award(r.inviter_id, 'referral.inviter_retained', 'referral', r.id::text,
                          'award:referral.inviter_retained:' || r.inviter_id || ':referral:' || r.id);
      if coalesce((res ->> 'awarded')::boolean, false) then update referrals set inviter_rewarded = true where id = r.id; end if;
    end if;
  end loop;
end $$;

create or replace function public.referral_summary(p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_code text; res jsonb;
begin
  v_code := referral_code_for(p_user);
  select jsonb_build_object(
    'code', v_code,
    'opens', (select opens from referral_codes where user_id = p_user),
    'registered', count(*) filter (where status <> 'rejected'),
    'activated', count(*) filter (where status in ('activated','retained')),
    'retained', count(*) filter (where status = 'retained'),
    'approved', coalesce((select sum(avail_delta) from shishi_ledger
                           where user_id = p_user and rule_key like 'referral.%' and kind in ('credit','release','reversal')), 0),
    'pending', coalesce((select sum(pend_delta) from shishi_ledger
                          where user_id = p_user and rule_key like 'referral.%'), 0),
    'invitees', coalesce((select jsonb_agg(jsonb_build_object('name', u.name, 'username', u.username, 'avatar', u.avatar, 'stage', x.status) order by x.id desc)
                            from (select * from referrals where inviter_id = p_user and status <> 'rejected' order by id desc limit 30) x
                            join users u on u.id = x.invitee_id), '[]'::jsonb)
  ) into res from referrals where inviter_id = p_user;
  return res;
end $$;

do $$ declare t text; begin
  foreach t in array array['referral_codes','referrals'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and (p.proname like 'shishi\_%' or p.proname like 'referral\_%') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
