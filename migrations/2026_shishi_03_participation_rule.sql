-- Anaija Shishi · migration 03 · participation.daily rule. INACTIVE. Amount and caps are development defaults, not policy.
begin;
insert into public.shishi_reward_rules
  (key, label, category, amount, source, active, requires_review, daily_cap, weekly_cap)
values
  ('participation.daily', 'Daily participation (dev default)', 'participation', 2, 'contribution', false, false, 2, 10)
on conflict (key) do nothing;
commit;
