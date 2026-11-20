-- Anaija onboarding · migration 02
-- Curated faculty/department structure per institution, so onboarding is a pick, never a typed guess.
-- Each row is a department carrying its faculty. Institutions with no rows fall back to free text in the app.
begin;

create table if not exists public.institution_units (
  id bigint generated always as identity primary key,
  institution_id bigint not null references public.institutions(id) on delete cascade,
  faculty text not null,
  department text not null,
  sort_order integer not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (institution_id, faculty, department)
);
create index if not exists institution_units_inst_idx
  on public.institution_units (institution_id, is_active, sort_order);

alter table public.institution_units enable row level security;
revoke all on public.institution_units from anon, authenticated;
grant select, insert, update, delete on public.institution_units to service_role;
grant usage, select on all sequences in schema public to service_role;

-- AFIT, Kaduna. DRAFT from public information: verify every name before running.
-- sort_order only orders the faculties (100, 200, ...); departments sort alphabetically inside each.
do $$
declare inst bigint;
begin
  select id into inst from public.institutions where short_name = 'AFIT' order by id limit 1;
  if inst is null then raise exception 'AFIT not found in public.institutions'; end if;

  insert into public.institution_units (institution_id, faculty, department, sort_order)
  select inst, v.faculty, v.department, v.sort_order
  from (values
    ('Faculty of Engineering', 'Aerospace Engineering', 100),
    ('Faculty of Engineering', 'Computer Engineering', 100),
    ('Faculty of Engineering', 'Electrical and Electronics Engineering', 100),
    ('Faculty of Engineering', 'Information and Communication Engineering', 100),
    ('Faculty of Engineering', 'Mechanical Engineering', 100),
    ('Faculty of Computing', 'Computer Science', 200),
    ('Faculty of Computing', 'Cyber Security', 200),
    ('Faculty of Computing', 'Software Engineering', 200)
  ) as v(faculty, department, sort_order)
  on conflict (institution_id, faculty, department) do nothing;
end $$;

commit;
