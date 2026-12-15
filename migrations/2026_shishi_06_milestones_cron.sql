-- Anaija Shishi · migration 06 · referral milestones + hourly advance sweep. Milestone rules are INACTIVE dev defaults.
begin;

insert into public.shishi_reward_rules (key, label, category, amount, source, active, requires_review) values
  ('referral.milestone_3',  'Referral milestone: 3 active friends (dev default)',  'referral', 20,   'promotional', false, true),
  ('referral.milestone_5',  'Referral milestone: 5 active friends (dev default)',  'referral', 50,   'promotional', false, true),
  ('referral.milestone_10', 'Referral milestone: 10 active friends (dev default)', 'referral', 150,  'promotional', false, true),
  ('referral.milestone_25', 'Referral milestone: 25 active friends (dev default)', 'referral', 400,  'promotional', false, true),
  ('referral.milestone_50', 'Referral milestone: 50 active friends (dev default)', 'referral', 1000, 'promotional', false, true)
on conflict (key) do nothing;

create table if not exists public.referral_milestones (
  threshold int primary key check (threshold > 0),
  rule_key text not null references public.shishi_reward_rules(key)
);
insert into public.referral_milestones (threshold, rule_key) values
  (3, 'referral.milestone_3'), (5, 'referral.milestone_5'), (10, 'referral.milestone_10'),
  (25, 'referral.milestone_25'), (50, 'referral.milestone_50')
on conflict (threshold) do nothing;

-- Pays every milestone the inviter has reached (retained referrals). Idempotent: shishi_award dedupes per milestone.
create or replace function public.referral_milestones_pay(p_inviter bigint) returns void
language plpgsql security definer set search_path = public as $$
declare n int; m record;
begin
  select count(*) into n from referrals where inviter_id = p_inviter and status = 'retained';
  for m in select * from referral_milestones where threshold <= n order by threshold loop
    perform shishi_award(p_inviter, m.rule_key, 'milestone', m.threshold::text,
                         'award:' || m.rule_key || ':' || p_inviter || ':milestone:' || m.threshold);
  end loop;
end $$;

-- Entry point for the API: advance this user's referrals, then check milestones for every inviter involved.
create or replace function public.referral_advance_all(p_user bigint) returns void
language plpgsql security definer set search_path = public as $$
declare i bigint;
begin
  perform referral_advance_for(p_user);
  for i in select distinct inviter_id from referrals
            where (inviter_id = p_user or invitee_id = p_user) and status <> 'rejected' loop
    perform referral_milestones_pay(i);
  end loop;
end $$;

-- Hourly sweep: bounded, idempotent, safe to run often.
create or replace function public.referral_advance_sweep() returns int
language plpgsql security definer set search_path = public as $$
declare r record; n int := 0; i bigint;
begin
  for r in select invitee_id from referrals
            where status <> 'rejected' and not (status = 'retained' and invitee_rewarded and inviter_rewarded)
            order by id limit 500 loop
    perform referral_advance_for(r.invitee_id);
    n := n + 1;
  end loop;
  for i in select inviter_id from referrals where status = 'retained'
            group by inviter_id having count(*) >= (select coalesce(min(threshold), 1) from referral_milestones) loop
    perform referral_milestones_pay(i);
  end loop;
  return n;
end $$;

-- Progress for the invite screen. A reward amount is shown only while its rule is active.
create or replace function public.referral_milestone_progress(p_user bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare n int;
begin
  select count(*) into n from referrals where inviter_id = p_user and status = 'retained';
  return jsonb_build_object('retained', n, 'items', coalesce((
    select jsonb_agg(jsonb_build_object('threshold', m.threshold,
                                        'amount', case when r.active then r.amount end,
                                        'reached', m.threshold <= n) order by m.threshold)
      from referral_milestones m join shishi_reward_rules r on r.key = m.rule_key), '[]'::jsonb));
end $$;

alter table public.referral_milestones enable row level security;
revoke all on public.referral_milestones from anon, authenticated;
grant select, insert, update, delete on public.referral_milestones to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.proname like 'referral\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

-- Hourly schedule, only if pg_cron is installed.
do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin execute $q$select cron.unschedule('referral-advance-hourly')$q$; exception when others then null; end;
    execute $q$select cron.schedule('referral-advance-hourly', '7 * * * *', 'select public.referral_advance_sweep()')$q$;
  else
    raise notice 'pg_cron is not installed: referral_advance_sweep() was created but not scheduled.';
  end if;
end $$;

commit;
