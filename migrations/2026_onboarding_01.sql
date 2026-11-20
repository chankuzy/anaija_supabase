-- Anaija onboarding · migration 01
-- users.department (the campus hierarchy needs it) + a small, honest event log.
begin;

alter table public.users add column if not exists department character varying;

create table if not exists public.onboarding_events (
  id bigint generated always as identity primary key,
  user_id bigint not null references public.users(id) on delete cascade,
  kind text not null check (kind in ('start','step_done','step_skip','discovery_shown','complete','first_action')),
  step text not null default '',
  source text not null default 'direct' check (source in ('direct','invite_desk','invite_community')),
  meta jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  unique (user_id, kind, step)
);
create index if not exists onboarding_events_report_idx on public.onboarding_events (kind, step, created_at desc);

alter table public.onboarding_events enable row level security;
revoke all on public.onboarding_events from anon, authenticated;
grant select, insert, update, delete on public.onboarding_events to service_role;
grant usage, select on all sequences in schema public to service_role;

commit;
