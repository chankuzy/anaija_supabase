-- Anaija Academic reference data · migration 01
-- One source of truth for institution structure: units (faculty > department), programmes, levels,
-- provenance, an append-only audit trail and an open-discrepancy queue.
-- users/communities gain real FKs; the legacy faculty/department text columns stay and are kept in sync by triggers,
-- so the Flutter app and existing matching code keep working. Nothing is guessed: unresolved text is queued for review.
-- verification: verified = matched in a current official source; conflicting = official sources disagree on the name;
--               unverified = not found in a current official source. is_active alone controls what onboarding shows.
begin;

do $$ begin
  if to_regclass('public.institutions') is null or to_regclass('public.users') is null or to_regclass('public.communities') is null then
    raise exception 'Academic 01 preflight failed: base tables are missing';
  end if;
end $$;

-- 1. normaliser (shared by matching, aliases and uniqueness) --------------------------------------------------
create or replace function public.academic_norm(t text) returns text
language sql immutable as $$
  select nullif(btrim(regexp_replace(
    regexp_replace(replace(lower(coalesce(t, '')), '&', ' and '), '^\s*(faculty|department|dept)\s+of\s+', ''),
    '[^a-z0-9]+', ' ', 'g')), '')
$$;

-- 2. tables ----------------------------------------------------------------------------------------------------
create table if not exists public.academic_units (
  id bigint generated always as identity primary key,
  institution_id bigint not null references public.institutions(id),
  parent_id bigint references public.academic_units(id),
  kind text not null check (kind in ('faculty','department','unit')),
  name text not null check (char_length(name) between 2 and 120),
  aliases text[] not null default '{}',
  sort_order int not null default 0,
  is_active boolean not null default true,
  source_url text,
  verification text not null default 'unverified' check (verification in ('verified','unverified','conflicting')),
  last_verified_at timestamptz,
  verified_by bigint references public.users(id),
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists academic_units_name_uniq
  on public.academic_units (institution_id, kind, coalesce(parent_id, 0), public.academic_norm(name));
create index if not exists academic_units_tree_idx
  on public.academic_units (institution_id, kind, parent_id, sort_order) where is_active;

create table if not exists public.academic_programmes (
  id bigint generated always as identity primary key,
  institution_id bigint not null references public.institutions(id),
  unit_id bigint references public.academic_units(id),
  tier text not null check (tier in ('degree','diploma','postgraduate','remedial')),
  award text not null check (char_length(award) between 2 and 20),
  name text not null check (char_length(name) between 2 and 160),
  aliases text[] not null default '{}',
  is_active boolean not null default true,
  source_url text,
  verification text not null default 'unverified' check (verification in ('verified','unverified','conflicting')),
  last_verified_at timestamptz,
  verified_by bigint references public.users(id),
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists academic_programmes_name_uniq
  on public.academic_programmes (institution_id, award, public.academic_norm(name));
create index if not exists academic_programmes_unit_idx
  on public.academic_programmes (unit_id, tier) where is_active;

create table if not exists public.academic_levels (
  id bigint generated always as identity primary key,
  institution_id bigint not null references public.institutions(id),
  tier text not null check (tier in ('degree','diploma','postgraduate','remedial')),
  code text not null check (char_length(code) between 1 and 12),
  label text not null check (char_length(label) between 1 and 40),
  sort_order int not null default 0,
  is_active boolean not null default true,
  source_url text,
  verification text not null default 'unverified' check (verification in ('verified','unverified','conflicting')),
  last_verified_at timestamptz,
  verified_by bigint references public.users(id),
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (institution_id, tier, code)
);

create table if not exists public.reference_discrepancies (
  id bigint generated always as identity primary key,
  institution_id bigint references public.institutions(id),
  entity_kind text not null check (entity_kind in ('unit','programme','level','user','community','institution_units')),
  entity_id bigint,
  kind text not null check (kind in ('name_conflict','unlisted','not_in_current_sources','unresolved_text','scope_unclear')),
  summary text not null,
  sources text[] not null default '{}',
  status text not null default 'open' check (status in ('open','resolved','dismissed')),
  resolution text,
  resolved_by bigint references public.users(id),
  resolved_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists reference_discrepancies_open_idx
  on public.reference_discrepancies (institution_id, kind, id desc) where status = 'open';

create table if not exists public.reference_audit (
  id bigint generated always as identity primary key,
  table_name text not null,
  row_id bigint,
  action text not null,
  actor_id bigint references public.users(id),
  before jsonb,
  after jsonb,
  created_at timestamptz not null default now()
);
create index if not exists reference_audit_row_idx on public.reference_audit (table_name, row_id, id desc);

-- 3. integrity, audit, timestamps ------------------------------------------------------------------------------
create or replace function public.trg_academic_units_check() returns trigger language plpgsql as $$
declare par public.academic_units%rowtype;
begin
  if NEW.parent_id is not null then
    select * into par from public.academic_units where id = NEW.parent_id;
    if not found or par.institution_id <> NEW.institution_id then
      raise exception 'academic_parent_invalid' using errcode = '23514';
    end if;
  end if;
  if NEW.kind = 'faculty' and NEW.parent_id is not null then
    raise exception 'academic_parent_invalid' using errcode = '23514';
  end if;
  if NEW.kind = 'department' and (NEW.parent_id is null or par.kind is distinct from 'faculty') then
    raise exception 'academic_parent_invalid' using errcode = '23514';
  end if;
  return NEW;
end $$;
drop trigger if exists academic_units_check on public.academic_units;
create trigger academic_units_check before insert or update of institution_id, parent_id, kind on public.academic_units
  for each row execute function public.trg_academic_units_check();

create or replace function public.trg_academic_programmes_check() returns trigger language plpgsql as $$
declare par public.academic_units%rowtype;
begin
  if NEW.unit_id is not null then
    select * into par from public.academic_units where id = NEW.unit_id;
    if not found or par.institution_id <> NEW.institution_id then
      raise exception 'academic_unit_invalid' using errcode = '23514';
    end if;
  end if;
  return NEW;
end $$;
drop trigger if exists academic_programmes_check on public.academic_programmes;
create trigger academic_programmes_check before insert or update of institution_id, unit_id on public.academic_programmes
  for each row execute function public.trg_academic_programmes_check();

create or replace function public.trg_academic_touch() returns trigger language plpgsql as $$
begin NEW.updated_at := now(); return NEW; end $$;

create or replace function public.trg_reference_audit() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_id bigint; v_before jsonb; v_after jsonb;
begin
  if TG_OP = 'INSERT' then
    v_after := to_jsonb(NEW); v_id := (v_after->>'id')::bigint;
  elsif TG_OP = 'DELETE' then
    v_before := to_jsonb(OLD); v_id := (v_before->>'id')::bigint;
  else
    v_before := to_jsonb(OLD); v_after := to_jsonb(NEW); v_id := (v_after->>'id')::bigint;
  end if;
  insert into public.reference_audit (table_name, row_id, action, before, after)
  values (TG_TABLE_NAME, v_id, TG_OP, v_before, v_after);
  return null;
end $$;

create or replace function public.trg_reference_audit_immutable() returns trigger language plpgsql as $$
begin raise exception 'reference_audit is append-only'; end $$;
drop trigger if exists reference_audit_immutable on public.reference_audit;
create trigger reference_audit_immutable before update or delete on public.reference_audit
  for each row execute function public.trg_reference_audit_immutable();

do $$ declare t text; begin
  foreach t in array array['academic_units','academic_programmes','academic_levels'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_touch', t);
    execute format('create trigger %I before update on public.%I for each row execute function public.trg_academic_touch()', t || '_touch', t);
    execute format('drop trigger if exists %I on public.%I', t || '_audit', t);
    execute format('create trigger %I after insert or update or delete on public.%I for each row execute function public.trg_reference_audit()', t || '_audit', t);
  end loop;
end $$;

-- 4. resolver: exactly one match on name or alias, otherwise null (never a guess) -------------------------------------
create or replace function public.academic_unit_resolve(p_inst bigint, p_kind text, p_text text) returns bigint
language sql stable as $$
  select case when count(distinct u.id) = 1 then min(u.id) end
    from public.academic_units u
   where public.academic_norm(p_text) is not null
     and u.institution_id = p_inst and u.kind = p_kind
     and (public.academic_norm(u.name) = public.academic_norm(p_text)
          or exists (select 1 from unnest(u.aliases) a where public.academic_norm(a) = public.academic_norm(p_text)))
$$;

-- 5. users / communities: real references + legacy text kept in sync ---------------------------------------------------
alter table public.users
  add column if not exists academic_unit_id bigint references public.academic_units(id),
  add column if not exists academic_programme_id bigint references public.academic_programmes(id);
alter table public.communities
  add column if not exists academic_unit_id bigint references public.academic_units(id);
create index if not exists users_academic_unit_idx on public.users (academic_unit_id) where academic_unit_id is not null;
create index if not exists communities_academic_unit_idx on public.communities (academic_unit_id) where academic_unit_id is not null;

-- FK changed  -> FK is authoritative: validate it and rewrite the legacy text from the tree.
-- Text changed (old writers, e.g. profile-update) -> re-resolve the FK; the text is left exactly as typed.
create or replace function public.trg_users_academic_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare u public.academic_units%rowtype; pr public.academic_programmes%rowtype; fname text; path_b boolean := false;
begin
  if NEW.institution_id is null then
    NEW.academic_unit_id := null;
    NEW.academic_programme_id := null;
    return NEW;
  end if;

  if TG_OP = 'INSERT' or NEW.academic_unit_id is distinct from OLD.academic_unit_id then
    if NEW.academic_unit_id is not null then
      select * into u from academic_units where id = NEW.academic_unit_id;
      if not found or u.institution_id <> NEW.institution_id or u.kind = 'unit' then
        raise exception 'academic_unit_mismatch' using errcode = '23514';
      end if;
      if u.kind = 'department' then
        select name into fname from academic_units where id = u.parent_id;
        NEW.faculty := fname;
        NEW.department := u.name;
      else
        NEW.faculty := u.name;
        NEW.department := null;
      end if;
    else
      path_b := true;
    end if;
  elsif NEW.faculty is distinct from OLD.faculty or NEW.department is distinct from OLD.department
        or NEW.institution_id is distinct from OLD.institution_id then
    path_b := true;
  end if;

  if path_b then
    NEW.academic_unit_id := case when academic_norm(NEW.department) is not null
      then academic_unit_resolve(NEW.institution_id, 'department', NEW.department)
      else academic_unit_resolve(NEW.institution_id, 'faculty', NEW.faculty) end;
  end if;

  if NEW.academic_programme_id is not null then
    select * into pr from academic_programmes where id = NEW.academic_programme_id;
    if not found or pr.institution_id <> NEW.institution_id then
      raise exception 'academic_programme_mismatch' using errcode = '23514';
    end if;
    if pr.unit_id is not null and pr.unit_id is distinct from NEW.academic_unit_id then
      if path_b then NEW.academic_programme_id := null;
      else raise exception 'academic_programme_mismatch' using errcode = '23514'; end if;
    end if;
  end if;
  return NEW;
end $$;
drop trigger if exists users_academic_sync on public.users;
create trigger users_academic_sync
  before insert or update of institution_id, faculty, department, academic_unit_id, academic_programme_id on public.users
  for each row execute function public.trg_users_academic_sync();

create or replace function public.trg_communities_academic_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare u public.academic_units%rowtype; fname text; path_b boolean := false;
begin
  if NEW.institution_id is null then
    NEW.academic_unit_id := null;
    return NEW;
  end if;

  if TG_OP = 'INSERT' or NEW.academic_unit_id is distinct from OLD.academic_unit_id then
    if NEW.academic_unit_id is not null then
      select * into u from academic_units where id = NEW.academic_unit_id;
      if not found or u.institution_id <> NEW.institution_id or u.kind = 'unit' then
        raise exception 'academic_unit_mismatch' using errcode = '23514';
      end if;
      if u.kind = 'department' then
        select name into fname from academic_units where id = u.parent_id;
        NEW.faculty := fname;
        NEW.department := u.name;
      else
        NEW.faculty := u.name;
        NEW.department := null;
      end if;
    else
      path_b := true;
    end if;
  elsif NEW.faculty is distinct from OLD.faculty or NEW.department is distinct from OLD.department
        or NEW.institution_id is distinct from OLD.institution_id then
    path_b := true;
  end if;

  if path_b then
    NEW.academic_unit_id := case when academic_norm(NEW.department) is not null
      then academic_unit_resolve(NEW.institution_id, 'department', NEW.department)
      else academic_unit_resolve(NEW.institution_id, 'faculty', NEW.faculty) end;
  end if;
  return NEW;
end $$;
drop trigger if exists communities_academic_sync on public.communities;
create trigger communities_academic_sync
  before insert or update of institution_id, faculty, department, academic_unit_id on public.communities
  for each row execute function public.trg_communities_academic_sync();

-- 6. AFIT seed (sources read 2026-11-25; see reference_discrepancies for everything unresolved) -------------------------
do $$
declare
  inst bigint;
  u_courses constant text := 'https://afit.edu.ng/home/admissions/courses/';
  u_sms constant text := 'https://afit.edu.ng/home/faculty-of-social-management-science/';
  u_accr constant text := 'https://afit.edu.ng/home/accreditation-of-academic-programmes-of-afit/';
  u_adm constant text := 'https://afit.edu.ng/home/amp/post-utme-and-direct-entry-admission-into-degree-and-national-diploma-programmes-at-the-air-force-institute-of-technology-afit-for-2026-2027-academic-session/';
  checked constant timestamptz := '2026-11-25 00:00:00+00';
begin
  select id into inst from public.institutions where short_name = 'AFIT' order by id limit 1;
  if inst is null then raise exception 'AFIT not found in public.institutions'; end if;
  if exists (select 1 from public.academic_units where institution_id = inst) then
    raise notice 'AFIT academic structure already seeded; skipping seed';
    return;
  end if;

  insert into public.academic_units (institution_id, kind, name, aliases, sort_order, verification, source_url, last_verified_at, note) values
    (inst, 'faculty', 'Faculty of Air Engineering', '{}', 100, 'verified', u_courses, checked, 'Listed in the programmes menu on every page checked.'),
    (inst, 'faculty', 'Faculty of Ground & Communication Engineering', array['Ground & Communication Eng.'], 200, 'verified', u_courses, checked, 'Menu abbreviates it as "Ground & Communication Eng.".'),
    (inst, 'faculty', 'Faculty of Sciences', array['Science'], 300, 'verified', u_courses, checked, null),
    (inst, 'faculty', 'Faculty of Computing', '{}', 400, 'verified', u_courses, checked, null),
    (inst, 'faculty', 'Faculty of Social & Management Science', array['Social and Management Sciences','Management and Social Sciences'], 500, 'conflicting', u_sms, checked,
      'Site title is "Social & Management Science"; the 2022 accreditation post says "Management and Social Sciences".');

  insert into public.academic_units (institution_id, parent_id, kind, name, aliases, is_active, verification, source_url, last_verified_at, note)
  select inst, f.id, 'department', v.name, v.aliases, v.active, v.verification, v.src, checked, v.note
    from (values
      ('Faculty of Air Engineering', 'Aerospace Engineering', '{}'::text[], true, 'verified', u_courses, null::text),
      ('Faculty of Air Engineering', 'Automotive Engineering', '{}', true, 'verified', u_courses, null),
      ('Faculty of Air Engineering', 'Mechanical Engineering', '{}', true, 'verified', u_courses, null),
      ('Faculty of Air Engineering', 'Mechatronics Engineering', '{}', true, 'verified', u_courses, null),
      ('Faculty of Air Engineering', 'Metallurgical and Materials Engineering', '{}', true, 'verified', u_courses, null),
      ('Faculty of Ground & Communication Engineering', 'Civil Engineering', '{}', true, 'verified', u_courses, null),
      ('Faculty of Ground & Communication Engineering', 'Electrical and Electronics Engineering',
        array['EEE','Electrical Engineering','Electrical/Electronics Engineering'], true, 'conflicting', u_courses,
        'Courses page says "Electrical Engineering"; the accreditation post and 2026/27 admission notice say "Electrical/Electronics".'),
      ('Faculty of Ground & Communication Engineering', 'Information and Communication Engineering',
        array['ICE','ICT','Information and Communication Technology'], true, 'conflicting', u_courses,
        'Courses page says "Engineering"; the accreditation post and 2026/27 admission notice say "Technology".'),
      ('Faculty of Ground & Communication Engineering', 'Telecommunication Engineering', '{}', true, 'verified', u_courses, null),
      ('Faculty of Sciences', 'Chemistry', '{}', true, 'verified', u_courses, null),
      ('Faculty of Sciences', 'Mathematics', '{}', true, 'verified', u_courses, null),
      ('Faculty of Sciences', 'Physics', '{}', true, 'verified', u_courses, null),
      ('Faculty of Sciences', 'Physics with Electronics', '{}', true, 'verified', u_courses, null),
      ('Faculty of Sciences', 'Statistics', '{}', true, 'verified', u_courses, null),
      ('Faculty of Computing', 'Computer Science', '{}', true, 'verified', u_courses, null),
      ('Faculty of Computing', 'Cyber Security', array['Cybersecurity'], true, 'verified', u_courses, null),
      ('Faculty of Social & Management Science', 'Accounting', '{}', true, 'verified', u_sms, null),
      ('Faculty of Social & Management Science', 'Business Administration', '{}', true, 'verified', u_sms, null),
      ('Faculty of Social & Management Science', 'Economics', '{}', true, 'verified', u_sms, null),
      ('Faculty of Social & Management Science', 'International Relations', '{}', true, 'verified', u_sms, null),
      ('Faculty of Social & Management Science', 'Banking and Finance', '{}', false, 'unverified', u_accr,
        'Named only in the 2022 accreditation post; absent from the faculty page and the 2026/27 admission list.'),
      ('Faculty of Social & Management Science', 'Marketing', '{}', false, 'unverified', u_accr,
        'Named only in the 2022 accreditation post; absent from the faculty page and the 2026/27 admission list.')
    ) as v(fac, name, aliases, active, verification, src, note)
    join public.academic_units f on f.institution_id = inst and f.kind = 'faculty' and f.name = v.fac;

  insert into public.academic_programmes (institution_id, unit_id, tier, award, name, aliases, verification, source_url, last_verified_at, note)
  select inst, d.id, 'degree', v.award, v.name, v.aliases, v.verification, u_adm, checked, v.note
    from (values
      ('Aerospace Engineering', 'BEng', 'Aerospace Engineering', '{}'::text[], 'verified', null::text),
      ('Automotive Engineering', 'BEng', 'Automotive Engineering', '{}', 'verified', null),
      ('Mechanical Engineering', 'BEng', 'Mechanical Engineering', '{}', 'verified', null),
      ('Mechatronics Engineering', 'BEng', 'Mechatronics Engineering', '{}', 'verified', null),
      ('Metallurgical and Materials Engineering', 'BEng', 'Metallurgical and Materials Engineering', '{}', 'verified', null),
      ('Civil Engineering', 'BEng', 'Civil Engineering', '{}', 'verified', null),
      ('Electrical and Electronics Engineering', 'BEng', 'Electrical/Electronics Engineering', '{}', 'verified', null),
      ('Information and Communication Engineering', 'BEng', 'Information and Communication Technology',
        array['Information and Communication Engineering'], 'conflicting', 'Admission notice says Technology; the faculty courses page says Engineering.'),
      ('Telecommunication Engineering', 'BEng', 'Telecommunication Engineering', '{}', 'verified', null),
      ('Chemistry', 'BSc', 'Chemistry', '{}', 'verified', null),
      ('Mathematics', 'BSc', 'Mathematics', '{}', 'verified', null),
      ('Statistics', 'BSc', 'Statistics', '{}', 'verified', null),
      ('Physics', 'BSc', 'Physics', '{}', 'verified', null),
      ('Physics with Electronics', 'BSc', 'Physics with Electronics', '{}', 'verified', null),
      ('Computer Science', 'BSc', 'Computer Science', '{}', 'verified', null),
      ('Cyber Security', 'BSc', 'Cyber Security', '{}', 'verified', null),
      ('Accounting', 'BSc', 'Accounting', '{}', 'verified', null),
      ('Business Administration', 'BSc', 'Business Administration', '{}', 'verified', null),
      ('Economics', 'BSc', 'Economics', '{}', 'verified', null),
      ('International Relations', 'BSc', 'International Relations', '{}', 'verified', null)
    ) as v(dept, award, name, aliases, verification, note)
    join public.academic_units d on d.institution_id = inst and d.kind = 'department' and d.name = v.dept;

  -- ND / HND / Pre-HND: listed in the 2026/27 notice, but no source says which faculty or school owns them. unit_id stays null.
  insert into public.academic_programmes (institution_id, unit_id, tier, award, name, verification, source_url, last_verified_at, note)
  select inst, null::bigint, 'diploma', v.award, v.name, 'verified', u_adm, checked,
         'Listed in the 2026/27 admission notice. No faculty or school stated in any source checked.'
    from (values
      ('ND', 'Aircraft Engineering Technology'),
      ('ND', 'Civil Engineering Technology'),
      ('ND', 'Electrical/Electronics Engineering Technology'),
      ('ND', 'Mechanical Engineering Technology'),
      ('ND', 'Business Administration and Management'),
      ('HND', 'Aircraft Engineering Technology (Airframe/Power Plant Option)'),
      ('HND', 'Aircraft Engineering Technology (Avionics Option)'),
      ('HND', 'Electrical/Electronics Engineering Technology'),
      ('HND', 'Mechanical Engineering Technology (Manufacturing Option)'),
      ('HND', 'Procurement and Supply Chain Management'),
      ('Pre-HND', 'Aircraft Engineering Technology'),
      ('Pre-HND', 'Procurement and Supply Chain Management')
    ) as v(award, name);

  insert into public.academic_levels (institution_id, tier, code, label, sort_order, verification, note) values
    (inst, 'degree', '100', '100 Level', 100, 'unverified', 'Matches the levels the app already offers. Programme durations are not stated in any source checked.'),
    (inst, 'degree', '200', '200 Level', 200, 'unverified', null),
    (inst, 'degree', '300', '300 Level', 300, 'unverified', null),
    (inst, 'degree', '400', '400 Level', 400, 'unverified', null),
    (inst, 'degree', '500', '500 Level', 500, 'unverified', null),
    (inst, 'diploma', 'ND1', 'ND 1', 10, 'unverified', 'Standard national structure; no AFIT page checked states it.'),
    (inst, 'diploma', 'ND2', 'ND 2', 20, 'unverified', null),
    (inst, 'diploma', 'HND1', 'HND 1', 30, 'unverified', null),
    (inst, 'diploma', 'HND2', 'HND 2', 40, 'unverified', null),
    (inst, 'postgraduate', 'PG', 'Postgraduate', 900, 'unverified', 'Kept because the app already offers it. Postgraduate structure lives on spgs.afit.edu.ng, not yet read.');

  insert into public.reference_discrepancies (institution_id, entity_kind, entity_id, kind, summary, sources) values
    (inst, 'unit', (select id from public.academic_units where institution_id = inst and kind = 'department' and name = 'Information and Communication Engineering'),
      'name_conflict', 'Engineering (courses page) vs Technology (accreditation post, 2026/27 admission notice). Canonical name is Engineering; confirm with the department.', array[u_courses, u_accr, u_adm]),
    (inst, 'unit', (select id from public.academic_units where institution_id = inst and kind = 'department' and name = 'Electrical and Electronics Engineering'),
      'name_conflict', 'Electrical Engineering (courses page) vs Electrical/Electronics Engineering (accreditation post, admission notice).', array[u_courses, u_accr, u_adm]),
    (inst, 'unit', (select id from public.academic_units where institution_id = inst and kind = 'faculty' and name = 'Faculty of Social & Management Science'),
      'name_conflict', 'Faculty is "Social & Management Science" on its page and "Management and Social Sciences" in the 2022 accreditation post.', array[u_sms, u_accr]),
    (inst, 'unit', (select id from public.academic_units where institution_id = inst and kind = 'department' and name = 'Banking and Finance'),
      'not_in_current_sources', 'Pending accreditation in 2022 but not on the faculty page or the 2026/27 admission list. Seeded inactive.', array[u_accr, u_sms, u_adm]),
    (inst, 'unit', (select id from public.academic_units where institution_id = inst and kind = 'department' and name = 'Marketing'),
      'not_in_current_sources', 'Pending accreditation in 2022 but not on the faculty page or the 2026/27 admission list. Seeded inactive.', array[u_accr, u_sms, u_adm]),
    (inst, 'programme', null, 'scope_unclear', 'ND, HND and Pre-HND programmes have no stated faculty or school. They may follow a different structure from degrees.', array[u_adm]),
    (inst, 'unit', null, 'unlisted', 'A Biology Unit was reported but appeared on no page checked. Not seeded; do not treat it as a department.', '{}'),
    (inst, 'level', null, 'scope_unclear', 'Levels are unverified: per-programme durations, ND/HND levels and the postgraduate structure are not in any source checked.', array[u_adm]),
    (inst, 'institution_units', null, 'not_in_current_sources',
      'Draft rows in institution_units ("Faculty of Engineering", Computer Engineering, Software Engineering and others) match no official source. Superseded by academic_units.', '{}');
end $$;

-- 7. backfill by exact name/alias match; anything ambiguous is queued, never guessed -----------------------------------
update public.users us set academic_unit_id = r.uid
  from (select id, case when public.academic_norm(department) is not null
                        then public.academic_unit_resolve(institution_id, 'department', department)
                        else public.academic_unit_resolve(institution_id, 'faculty', faculty) end as uid
          from public.users
         where institution_id is not null and academic_unit_id is null and (department is not null or faculty is not null)) r
 where us.id = r.id and r.uid is not null;

update public.communities c set academic_unit_id = r.uid
  from (select id, case when public.academic_norm(department) is not null
                        then public.academic_unit_resolve(institution_id, 'department', department)
                        else public.academic_unit_resolve(institution_id, 'faculty', faculty) end as uid
          from public.communities
         where institution_id is not null and academic_unit_id is null and (department is not null or faculty is not null)) r
 where c.id = r.id and r.uid is not null;

insert into public.reference_discrepancies (institution_id, entity_kind, entity_id, kind, summary)
select u.institution_id, 'user', u.id, 'unresolved_text', format('faculty=%L department=%L', u.faculty, u.department)
  from public.users u
 where u.academic_unit_id is null and u.institution_id is not null and (u.faculty is not null or u.department is not null)
   and exists (select 1 from public.academic_units a where a.institution_id = u.institution_id)
   and not exists (select 1 from public.reference_discrepancies d
                    where d.entity_kind = 'user' and d.entity_id = u.id and d.kind = 'unresolved_text' and d.status = 'open');

insert into public.reference_discrepancies (institution_id, entity_kind, entity_id, kind, summary)
select c.institution_id, 'community', c.id, 'unresolved_text', format('faculty=%L department=%L', c.faculty, c.department)
  from public.communities c
 where c.academic_unit_id is null and c.institution_id is not null and (c.faculty is not null or c.department is not null)
   and exists (select 1 from public.academic_units a where a.institution_id = c.institution_id)
   and not exists (select 1 from public.reference_discrepancies d
                    where d.entity_kind = 'community' and d.entity_id = c.id and d.kind = 'unresolved_text' and d.status = 'open');

-- 8. lock down ------------------------------------------------------------------------------------------------------------
do $$ declare t text; begin
  foreach t in array array['academic_units','academic_programmes','academic_levels','reference_discrepancies','reference_audit'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and (p.proname = 'academic_unit_resolve' or p.proname like 'trg\_academic\_%' or p.proname like 'trg\_reference\_%'
                   or p.proname = 'trg_users_academic_sync' or p.proname = 'trg_communities_academic_sync') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
