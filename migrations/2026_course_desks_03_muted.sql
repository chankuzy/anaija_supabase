-- Course Desks · migration 03 · muted_until must exist before the desk guard ships. Idempotent.
begin;
alter table public.community_members add column if not exists muted_until timestamptz;
commit;
