-- Anaija Shishi smoke test. Runs in a transaction and ROLLS BACK. Needs migrations 01-03 applied.
begin;
do $$
declare
  u bigint; r jsonb; cnt int; w public.shishi_wallets; led bigint; deb bigint; ok boolean;
  tag text := to_char(clock_timestamp(), 'HH24MISSUS');
begin
  select id into u from users where is_active and deleted_at is null order by id limit 1;
  if u is null then raise exception 'no active user to test with'; end if;

  -- off by default: nothing is issued
  r := shishi_award(u, 'participation.daily', 'day', 't'||tag, 'smoke:off:'||tag);
  assert (r->>'awarded')::boolean = false and r->>'reason' = 'economy_disabled', 'economy off must not award';

  perform shishi_set_config(u, 'economy_enabled', 'true'::jsonb);

  -- rule inactive: nothing is issued
  r := shishi_award(u, 'participation.daily', 'day', 't'||tag, 'smoke:inactive:'||tag);
  assert r->>'reason' = 'rule_inactive', 'inactive rule must not award';

  update shishi_reward_rules set active = true where key = 'participation.daily';

  -- 1. one valid award
  r := shishi_award(u, 'participation.daily', 'day', 'a'||tag, 'smoke:a:'||tag);
  assert (r->>'awarded')::boolean, 'first award should succeed';
  led := (r->>'ledger_id')::bigint;

  -- 2. same event again: no duplicate
  r := shishi_award(u, 'participation.daily', 'day', 'a'||tag, 'smoke:a:'||tag);
  assert (r->>'duplicate')::boolean, 'same idempotency key must be a duplicate';

  -- 3. daily cap: a second event the same day is refused
  r := shishi_award(u, 'participation.daily', 'day', 'b'||tag, 'smoke:b:'||tag);
  assert r->>'reason' in ('daily_cap','duplicate_event'), 'cap or unique index must stop a second award: '||r::text;

  select * into w from shishi_wallets where user_id = u;
  assert w.available >= 2, 'wallet should hold the award';

  -- 4. wallet reconciles with the ledger
  select count(*) into cnt from shishi_wallet_reconcile();
  assert cnt = 0, 'wallets must reconcile';

  -- 5. leaderboard shows the user
  select count(*) into cnt from shishi_weekly_leaderboard(null, 50) where user_id = u and earned >= 2;
  assert cnt = 1, 'user should be on the weekly leaderboard';

  -- 6. spending does not lower contribution score
  deb := shishi_spend(u, 1, 'smoke', tag, 'smoke:spend:'||tag);
  select count(*) into cnt from shishi_weekly_leaderboard(null, 50) where user_id = u and earned >= 2;
  assert cnt = 1, 'spending must not reduce leaderboard score';

  -- 7. reversal of spent Shishi is refused until the spend is refunded
  ok := false;
  begin
    perform shishi_reverse(led, u, 'smoke');
  exception when others then ok := sqlerrm like '%insufficient_balance%'; end;
  assert ok, 'reversal must fail when the Shishi was already spent';
  perform shishi_refund(deb, u, 'smoke refund');

  -- 8. reversal succeeds and drops the user off the leaderboard
  perform shishi_reverse(led, u, 'smoke reversal');
  select count(*) into cnt from shishi_weekly_leaderboard(null, 50) where user_id = u;
  assert cnt = 0, 'reversed rewards must be excluded from the leaderboard';

  select count(*) into cnt from shishi_wallet_reconcile();
  assert cnt = 0, 'wallets must still reconcile';

  -- 9. ledger is append-only
  ok := false;
  begin update shishi_ledger set reason = 'x' where id = led;
  exception when others then ok := true; end;
  assert ok, 'ledger must be immutable';

  raise notice 'SHISHI SMOKE: ALL CHECKS PASSED';
end $$;
rollback;
