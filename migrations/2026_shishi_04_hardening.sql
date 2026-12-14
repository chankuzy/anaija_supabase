-- Anaija Shishi · migration 04 · hardening
-- 1) leaderboard attributes reversals to the week of the ORIGINAL entry
-- 2) shishi_award serialises budget-capped rules (no overshoot under concurrency)
begin;

create or replace function public.shishi_weekly_leaderboard(p_week_start timestamptz default null, p_limit int default 5)
returns table (rank bigint, user_id bigint, username varchar, name varchar, avatar varchar, earned bigint)
language plpgsql stable security definer set search_path = public as $$
declare tz text; ws timestamptz;
begin
  tz := coalesce((select value #>> '{}' from shishi_config where key = 'timezone'), 'Africa/Lagos');
  ws := coalesce(p_week_start, date_trunc('week', now() at time zone tz) at time zone tz);
  return query
    select row_number() over (order by s.earned desc, s.first_at asc), s.uid, u.username, u.name, u.avatar, s.earned
    from (select e.uid, sum(e.d)::bigint as earned, min(e.ts) as first_at
            from (
              select l.user_id as uid, l.avail_delta as d, l.created_at as ts
                from shishi_ledger l
               where l.source = 'contribution' and l.kind in ('credit','release')
                 and l.created_at >= ws and l.created_at < ws + interval '7 days'
              union all
              select l.user_id, l.avail_delta, o.created_at
                from shishi_ledger l
                join shishi_ledger o on o.id = l.reverses_id
               where l.source = 'contribution' and l.kind = 'reversal'
                 and o.created_at >= ws and o.created_at < ws + interval '7 days'
            ) e
           group by e.uid having sum(e.d) > 0) s
    join users u on u.id = s.uid and u.is_active and u.deleted_at is null
    order by 1 limit greatest(p_limit, 1);
end $$;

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
  -- budget-capped rules are serialised across users (lock order: user, then rule)
  if r.budget_total is not null then
    perform pg_advisory_xact_lock(7001, hashtext(p_rule));
  end if;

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

commit;
