-- Anaija Shishi · migration 01 · ledger, wallets, reward rules, audit, staff role extension
-- Nothing is activated: economy_enabled=false and every rule is created inactive.
begin;

do $$ begin
  if to_regclass('public.users') is null or to_regclass('public.platform_audit_log') is null
     or to_regclass('public.platform_staff') is null then
    raise exception 'Shishi preflight failed: users / platform_audit_log / platform_staff missing';
  end if;
end $$;

-- 1. config (kill switch + settings) ---------------------------------------------------------
create table if not exists public.shishi_config (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);
insert into public.shishi_config (key, value) values
  ('economy_enabled', 'false'::jsonb),
  ('leaderboard_size', '5'::jsonb),
  ('timezone', '"Africa/Lagos"'::jsonb)
on conflict (key) do nothing;

-- 2. wallets (derived cache of the ledger; written only by shishi_post) ------------------------
create table if not exists public.shishi_wallets (
  user_id bigint primary key references public.users(id),
  available bigint not null default 0 check (available >= 0),
  pending bigint not null default 0 check (pending >= 0),
  lifetime_earned bigint not null default 0,
  lifetime_spent bigint not null default 0,
  updated_at timestamptz not null default now()
);

-- 3. reward rules (all values configurable; nothing hardcoded) -----------------------------------
create table if not exists public.shishi_reward_rules (
  key text primary key check (key ~ '^[a-z0-9_.]{2,60}$'),
  label text not null,
  category text not null check (category in ('participation','creation','discovery','commerce','referral','campaign')),
  amount bigint not null check (amount > 0),
  source text not null default 'contribution' check (source in ('contribution','promotional','admin','purchased')),
  active boolean not null default false,
  requires_review boolean not null default false,
  daily_cap bigint check (daily_cap is null or daily_cap > 0),
  weekly_cap bigint check (weekly_cap is null or weekly_cap > 0),
  user_cap bigint check (user_cap is null or user_cap > 0),
  budget_total bigint check (budget_total is null or budget_total > 0),
  starts_at timestamptz,
  ends_at timestamptz,
  updated_by bigint references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 4. ledger (append-only) ------------------------------------------------------------------------
create table if not exists public.shishi_ledger (
  id bigint generated always as identity primary key,
  user_id bigint not null references public.users(id),
  kind text not null check (kind in ('credit','hold','release','reject','debit','reversal','adjustment','expiry')),
  source text not null check (source in ('contribution','promotional','admin','purchased')),
  avail_delta bigint not null default 0,
  pend_delta bigint not null default 0,
  rule_key text,
  ref_type text,
  ref_id text,
  idempotency_key text not null unique,
  reverses_id bigint references public.shishi_ledger(id),
  resolves_id bigint references public.shishi_ledger(id),
  actor_id bigint references public.users(id),
  reason text,
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint shishi_ledger_shape_chk check (
    (kind = 'credit'  and avail_delta > 0 and pend_delta = 0) or
    (kind = 'hold'    and avail_delta = 0 and pend_delta > 0) or
    (kind = 'release' and avail_delta > 0 and pend_delta = -avail_delta) or
    (kind = 'reject'  and avail_delta = 0 and pend_delta < 0) or
    (kind in ('debit','expiry','reversal') and avail_delta < 0 and pend_delta = 0) or
    (kind = 'adjustment' and avail_delta <> 0 and pend_delta = 0)
  ),
  constraint shishi_ledger_links_chk check (
    (kind <> 'reversal' or reverses_id is not null) and
    (kind not in ('release','reject') or resolves_id is not null)
  )
);
create index if not exists shishi_ledger_user_idx on public.shishi_ledger (user_id, id desc);
create index if not exists shishi_ledger_rule_idx on public.shishi_ledger (rule_key, created_at) where rule_key is not null;
create index if not exists shishi_ledger_week_idx on public.shishi_ledger (created_at)
  where source = 'contribution' and kind in ('credit','release','reversal');
create unique index if not exists shishi_ledger_event_uniq on public.shishi_ledger (user_id, rule_key, ref_type, ref_id)
  where kind in ('credit','hold') and rule_key is not null and ref_type is not null and ref_id is not null;
create unique index if not exists shishi_ledger_reversal_uniq on public.shishi_ledger (reverses_id) where reverses_id is not null;
create unique index if not exists shishi_ledger_resolve_uniq on public.shishi_ledger (resolves_id) where resolves_id is not null;

create or replace function public.trg_shishi_ledger_immutable() returns trigger
language plpgsql as $$ begin raise exception 'shishi_ledger is append-only'; end $$;
drop trigger if exists shishi_ledger_immutable on public.shishi_ledger;
create trigger shishi_ledger_immutable before update or delete on public.shishi_ledger
  for each row execute function public.trg_shishi_ledger_immutable();

-- 5. the only writer of ledger + wallets --------------------------------------------------------------
create or replace function public.shishi_post(
  p_user bigint, p_kind text, p_avail bigint, p_pend bigint, p_source text,
  p_rule text, p_ref_type text, p_ref_id text, p_idem text,
  p_reverses bigint default null, p_resolves bigint default null,
  p_actor bigint default null, p_reason text default null, p_meta jsonb default '{}'::jsonb
) returns bigint language plpgsql security definer set search_path = public as $$
declare v bigint; w public.shishi_wallets;
begin
  if p_idem is null or length(p_idem) < 3 then raise exception 'idempotency_key_required'; end if;
  select id into v from shishi_ledger where idempotency_key = p_idem;
  if found then return v; end if;

  insert into shishi_wallets (user_id) values (p_user) on conflict do nothing;
  select * into w from shishi_wallets where user_id = p_user for update;

  select id into v from shishi_ledger where idempotency_key = p_idem;
  if found then return v; end if;

  if w.available + p_avail < 0 or w.pending + p_pend < 0 then
    raise exception 'insufficient_balance';
  end if;

  insert into shishi_ledger (user_id, kind, source, avail_delta, pend_delta, rule_key, ref_type, ref_id,
                             idempotency_key, reverses_id, resolves_id, actor_id, reason, meta)
  values (p_user, p_kind, p_source, p_avail, p_pend, p_rule, p_ref_type, p_ref_id,
          p_idem, p_reverses, p_resolves, p_actor, p_reason, coalesce(p_meta, '{}'::jsonb))
  returning id into v;

  update shishi_wallets set
    available = available + p_avail,
    pending = pending + p_pend,
    lifetime_earned = lifetime_earned + case when p_kind in ('credit','release') then p_avail
                                             when p_kind = 'reversal' then p_avail else 0 end,
    lifetime_spent = lifetime_spent + case when p_kind = 'debit' then -p_avail else 0 end,
    updated_at = now()
  where user_id = p_user;
  return v;
end $$;

-- 6. reward issuance: all rules enforced server-side ---------------------------------------------------
create or replace function public.shishi_award(
  p_user bigint, p_rule text, p_ref_type text, p_ref_id text, p_idem text
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  r public.shishi_reward_rules; v bigint; used bigint; tz text;
  day_start timestamptz; week_start timestamptz;
begin
  if not coalesce((select value = 'true'::jsonb from shishi_config where key = 'economy_enabled'), false) then
    return jsonb_build_object('awarded', false, 'reason', 'economy_disabled');
  end if;

  select id into v from shishi_ledger where idempotency_key = p_idem;
  if found then return jsonb_build_object('awarded', true, 'duplicate', true, 'ledger_id', v); end if;

  if not exists (select 1 from users where id = p_user and is_active and deleted_at is null) then
    return jsonb_build_object('awarded', false, 'reason', 'user_ineligible');
  end if;

  select * into r from shishi_reward_rules where key = p_rule;
  if not found or not r.active then return jsonb_build_object('awarded', false, 'reason', 'rule_inactive'); end if;
  if (r.starts_at is not null and now() < r.starts_at) or (r.ends_at is not null and now() >= r.ends_at) then
    return jsonb_build_object('awarded', false, 'reason', 'outside_window');
  end if;

  perform pg_advisory_xact_lock(p_user);
  tz := coalesce((select value #>> '{}' from shishi_config where key = 'timezone'), 'Africa/Lagos');
  day_start := date_trunc('day', now() at time zone tz) at time zone tz;
  week_start := date_trunc('week', now() at time zone tz) at time zone tz;

  if r.daily_cap is not null then
    select coalesce(sum(avail_delta + pend_delta), 0) into used from shishi_ledger
     where user_id = p_user and rule_key = p_rule and kind in ('credit','hold') and created_at >= day_start;
    if used + r.amount > r.daily_cap then return jsonb_build_object('awarded', false, 'reason', 'daily_cap'); end if;
  end if;
  if r.weekly_cap is not null then
    select coalesce(sum(avail_delta + pend_delta), 0) into used from shishi_ledger
     where user_id = p_user and rule_key = p_rule and kind in ('credit','hold') and created_at >= week_start;
    if used + r.amount > r.weekly_cap then return jsonb_build_object('awarded', false, 'reason', 'weekly_cap'); end if;
  end if;
  if r.user_cap is not null then
    select coalesce(sum(avail_delta + pend_delta), 0) into used from shishi_ledger
     where user_id = p_user and rule_key = p_rule and kind in ('credit','hold');
    if used + r.amount > r.user_cap then return jsonb_build_object('awarded', false, 'reason', 'user_cap'); end if;
  end if;
  if r.budget_total is not null then
    select coalesce(sum(avail_delta + pend_delta), 0) into used from shishi_ledger
     where rule_key = p_rule and kind in ('credit','hold');
    if used + r.amount > r.budget_total then return jsonb_build_object('awarded', false, 'reason', 'budget_exhausted'); end if;
  end if;

  begin
    v := shishi_post(p_user,
      case when r.requires_review then 'hold' else 'credit' end,
      case when r.requires_review then 0 else r.amount end,
      case when r.requires_review then r.amount else 0 end,
      r.source, p_rule, p_ref_type, p_ref_id, p_idem);
  exception when unique_violation then
    return jsonb_build_object('awarded', false, 'reason', 'duplicate_event');
  end;
  return jsonb_build_object('awarded', true, 'ledger_id', v, 'pending', r.requires_review, 'amount', r.amount);
end $$;

-- 7. review, reversal, adjustment (all audited) -------------------------------------------------------------
create or replace function public.shishi_release(p_hold bigint, p_actor bigint)
returns bigint language plpgsql security definer set search_path = public as $$
declare h public.shishi_ledger; v bigint;
begin
  select * into h from shishi_ledger where id = p_hold and kind = 'hold';
  if not found then raise exception 'hold_not_found'; end if;
  v := shishi_post(h.user_id, 'release', h.pend_delta, -h.pend_delta, h.source, h.rule_key, h.ref_type, h.ref_id,
                   'release:' || h.id, null, h.id, p_actor, 'approved');
  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'shishi.release', 'user', h.user_id, jsonb_build_object('hold', h.id, 'ledger', v, 'amount', h.pend_delta));
  return v;
end $$;

create or replace function public.shishi_reject(p_hold bigint, p_actor bigint, p_reason text)
returns bigint language plpgsql security definer set search_path = public as $$
declare h public.shishi_ledger; v bigint;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required'; end if;
  select * into h from shishi_ledger where id = p_hold and kind = 'hold';
  if not found then raise exception 'hold_not_found'; end if;
  v := shishi_post(h.user_id, 'reject', 0, -h.pend_delta, h.source, h.rule_key, h.ref_type, h.ref_id,
                   'reject:' || h.id, null, h.id, p_actor, p_reason);
  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'shishi.reject', 'user', h.user_id, jsonb_build_object('hold', h.id, 'ledger', v, 'reason', p_reason));
  return v;
end $$;

create or replace function public.shishi_reverse(p_entry bigint, p_actor bigint, p_reason text)
returns bigint language plpgsql security definer set search_path = public as $$
declare o public.shishi_ledger; v bigint;
begin
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required'; end if;
  select * into o from shishi_ledger where id = p_entry and kind in ('credit','release');
  if not found then raise exception 'entry_not_reversible'; end if;
  v := shishi_post(o.user_id, 'reversal', -o.avail_delta, 0, o.source, o.rule_key, o.ref_type, o.ref_id,
                   'reverse:' || o.id, o.id, null, p_actor, p_reason);
  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'shishi.reverse', 'user', o.user_id, jsonb_build_object('entry', o.id, 'ledger', v, 'reason', p_reason));
  return v;
end $$;

create or replace function public.shishi_admin_adjust(p_actor bigint, p_user bigint, p_amount bigint, p_reason text, p_idem text)
returns bigint language plpgsql security definer set search_path = public as $$
declare v bigint;
begin
  if p_amount = 0 then raise exception 'amount_required'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required'; end if;
  v := shishi_post(p_user, 'adjustment', p_amount, 0, 'admin', null, 'admin_adjust', null, p_idem, null, null, p_actor, p_reason);
  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'shishi.adjust', 'user', p_user, jsonb_build_object('ledger', v, 'amount', p_amount, 'reason', p_reason));
  return v;
end $$;

create or replace function public.shishi_rule_upsert(
  p_actor bigint, p_key text, p_label text, p_category text, p_amount bigint, p_source text, p_active boolean,
  p_requires_review boolean, p_daily_cap bigint, p_weekly_cap bigint, p_user_cap bigint, p_budget_total bigint,
  p_starts_at timestamptz, p_ends_at timestamptz
) returns void language plpgsql security definer set search_path = public as $$
declare before_row jsonb;
begin
  select to_jsonb(r) into before_row from shishi_reward_rules r where key = p_key;
  insert into shishi_reward_rules (key, label, category, amount, source, active, requires_review, daily_cap, weekly_cap,
                                   user_cap, budget_total, starts_at, ends_at, updated_by)
  values (p_key, p_label, p_category, p_amount, p_source, coalesce(p_active, false), coalesce(p_requires_review, false),
          p_daily_cap, p_weekly_cap, p_user_cap, p_budget_total, p_starts_at, p_ends_at, p_actor)
  on conflict (key) do update set label = excluded.label, category = excluded.category, amount = excluded.amount,
    source = excluded.source, active = excluded.active, requires_review = excluded.requires_review,
    daily_cap = excluded.daily_cap, weekly_cap = excluded.weekly_cap, user_cap = excluded.user_cap,
    budget_total = excluded.budget_total, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
    updated_by = excluded.updated_by, updated_at = now();
  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'shishi.rule.upsert', 'shishi_rule', null,
          jsonb_build_object('key', p_key, 'before', before_row, 'after', (select to_jsonb(r) from shishi_reward_rules r where key = p_key)));
end $$;

create or replace function public.shishi_set_config(p_actor bigint, p_key text, p_value jsonb)
returns void language plpgsql security definer set search_path = public as $$
declare old jsonb;
begin
  select value into old from shishi_config where key = p_key;
  insert into shishi_config (key, value) values (p_key, p_value)
  on conflict (key) do update set value = excluded.value, updated_at = now();
  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'shishi.config', 'shishi_config', null, jsonb_build_object('key', p_key, 'before', old, 'after', p_value));
end $$;

-- 8. weekly contribution leaderboard (ledger-derived; ignores balance and spending) ------------------------
create or replace function public.shishi_weekly_leaderboard(p_week_start timestamptz default null, p_limit int default 5)
returns table (rank bigint, user_id bigint, username varchar, name varchar, avatar varchar, earned bigint)
language plpgsql stable security definer set search_path = public as $$
declare tz text; ws timestamptz;
begin
  tz := coalesce((select value #>> '{}' from shishi_config where key = 'timezone'), 'Africa/Lagos');
  ws := coalesce(p_week_start, date_trunc('week', now() at time zone tz) at time zone tz);
  return query
    select row_number() over (order by s.earned desc, s.first_at asc), s.uid, u.username, u.name, u.avatar, s.earned
    from (select l.user_id as uid, sum(l.avail_delta)::bigint as earned, min(l.created_at) as first_at
            from shishi_ledger l
           where l.source = 'contribution' and l.kind in ('credit','release','reversal')
             and l.created_at >= ws and l.created_at < ws + interval '7 days'
           group by l.user_id having sum(l.avail_delta) > 0) s
    join users u on u.id = s.uid and u.is_active and u.deleted_at is null
    order by 1 limit greatest(p_limit, 1);
end $$;

-- 9. integrity check: returns rows only if a wallet disagrees with its ledger ---------------------------------
create or replace function public.shishi_wallet_reconcile()
returns table (user_id bigint, wallet_available bigint, ledger_available bigint, wallet_pending bigint, ledger_pending bigint)
language sql stable security definer set search_path = public as $$
  select w.user_id, w.available, coalesce(l.a, 0), w.pending, coalesce(l.p, 0)
    from shishi_wallets w
    left join (select user_id, sum(avail_delta) a, sum(pend_delta) p from shishi_ledger group by user_id) l using (user_id)
   where w.available <> coalesce(l.a, 0) or w.pending <> coalesce(l.p, 0)
$$;

-- 10. staff roles: extend the CHECK without touching existing roles ----------------------------------------------
do $$ declare c record; begin
  for c in select conname from pg_constraint
            where conrelid = 'public.platform_staff'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%role%' loop
    execute format('alter table public.platform_staff drop constraint %I', c.conname);
  end loop;
  alter table public.platform_staff add constraint platform_staff_role_chk check (role in
    ('super_admin','comms_admin','editor','moderator','analyst','economy_manager','verified_ops','vendor_manager','support'));
end $$;

-- 11. lock down: service_role only; the frontend never touches these tables ---------------------------------------
do $$ declare t text; begin
  foreach t in array array['shishi_config','shishi_wallets','shishi_reward_rules','shishi_ledger'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and (p.proname like 'shishi\_%' or p.proname like 'trg\_shishi\_%') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
