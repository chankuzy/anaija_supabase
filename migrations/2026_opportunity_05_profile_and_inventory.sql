-- Opportunity profile + curated opportunity inventory · migration 05
-- Declared data (interests, skills with stance, seeking, offers, availability) is kept apart from inferred signals.
-- Opportunities carry provenance, verification, requirements and expiry. Nothing here is seeded except taxonomies from the product brief.
begin;

do $$ begin
  if to_regclass('public.users') is null or to_regclass('public.communities') is null or to_regclass('public.institutions') is null then
    raise exception 'Opportunity 05 preflight failed: base tables are missing';
  end if;
  if to_regprocedure('public.trg_academic_touch()') is null then
    raise exception 'Opportunity 05 preflight failed: run academic migration 01 first';
  end if;
end $$;

-- 1. taxonomies (one source of truth; users pick from these, custom skills are queued, never silently merged) --------------
create table if not exists public.opp_interests (
  id bigint generated always as identity primary key,
  slug text not null unique check (slug ~ '^[a-z0-9_]{2,40}$'),
  label text not null check (char_length(label) between 2 and 40),
  group_key text not null default 'general',
  sort_order int not null default 0,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.opp_skills (
  id bigint generated always as identity primary key,
  slug text not null unique check (slug ~ '^[a-z0-9_]{2,60}$'),
  label text not null check (char_length(label) between 2 and 60),
  category text not null default 'general',
  status text not null default 'curated' check (status in ('curated','custom','merged','rejected')),
  merged_into bigint references public.opp_skills(id),
  created_by bigint references public.users(id) on delete set null,
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists opp_skills_label_uniq on public.opp_skills (lower(btrim(label)));

create table if not exists public.opp_seek_kinds (
  id bigint generated always as identity primary key,
  slug text not null unique check (slug ~ '^[a-z0-9_]{2,40}$'),
  label text not null,
  sort_order int not null default 0,
  is_active boolean not null default true
);

-- 2. declared profile ----------------------------------------------------------------------------------------------------
create table if not exists public.user_personalization (
  user_id bigint primary key references public.users(id) on delete cascade,
  personalization_enabled boolean not null default true,
  stage_done text[] not null default '{}',
  stage_skipped text[] not null default '{}',
  completed_at timestamptz,
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.user_interests (
  user_id bigint not null references public.users(id) on delete cascade,
  interest_id bigint not null references public.opp_interests(id),
  created_at timestamptz not null default now(),
  primary key (user_id, interest_id)
);
create index if not exists user_interests_interest_idx on public.user_interests (interest_id);

-- stance is what the user SAID. 'offering' is a declaration, not a verified qualification.
create table if not exists public.user_skills (
  user_id bigint not null references public.users(id) on delete cascade,
  skill_id bigint not null references public.opp_skills(id),
  stance text not null check (stance in ('learning','practising','offering','want_to_learn')),
  visibility text not null default 'public' check (visibility in ('public','campus','private')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, skill_id, stance)
);
create index if not exists user_skills_skill_idx on public.user_skills (skill_id, stance);

create table if not exists public.user_seeking (
  user_id bigint not null references public.users(id) on delete cascade,
  seek_id bigint not null references public.opp_seek_kinds(id),
  created_at timestamptz not null default now(),
  primary key (user_id, seek_id)
);
create index if not exists user_seeking_seek_idx on public.user_seeking (seek_id);

create table if not exists public.user_offers (
  id bigint generated always as identity primary key,
  user_id bigint not null references public.users(id) on delete cascade,
  kind text not null check (kind in ('service','product','project','teach','collaborate','business')),
  title text not null check (char_length(title) between 3 and 80),
  description text check (char_length(description) <= 500),
  skill_id bigint references public.opp_skills(id),
  visibility text not null default 'public' check (visibility in ('public','campus','private')),
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists user_offers_user_idx on public.user_offers (user_id) where is_active;
create index if not exists user_offers_kind_idx on public.user_offers (kind, skill_id) where is_active;

create table if not exists public.user_availability (
  user_id bigint primary key references public.users(id) on delete cascade,
  status text not null default 'open' check (status in ('open','limited','closed')),
  modes text[] not null default '{}' check (modes <@ array['remote','on_campus','in_person']),
  note text check (char_length(note) <= 160),
  updated_at timestamptz not null default now()
);

-- 3. inferred signals: behavioural observations ONLY. Never read as a declared skill, offer or qualification. ----------------
create table if not exists public.user_signals (
  id bigint generated always as identity primary key,
  user_id bigint not null references public.users(id) on delete cascade,
  signal text not null check (signal in ('interest','community_affinity','creator_affinity')),
  ref_kind text not null check (ref_kind in ('interest','community','user')),
  ref_id bigint not null,
  weight real not null default 0,
  source text not null check (source in ('engagement','save','community_participation','marketplace_activity')),
  updated_at timestamptz not null default now(),
  unique (user_id, signal, ref_kind, ref_id, source)
);
create index if not exists user_signals_user_idx on public.user_signals (user_id, signal);

-- 4. opportunity inventory -----------------------------------------------------------------------------------------------
create table if not exists public.opportunities (
  id bigint generated always as identity primary key,
  kind text not null check (kind in ('scholarship','internship','job','freelance','mentorship','collaboration','competition','event','service_request','learning')),
  title text not null check (char_length(title) between 5 and 140),
  summary text not null check (char_length(summary) between 10 and 1000),
  requirements text check (char_length(requirements) <= 1500),
  provider_name text,
  source_type text not null check (source_type in ('user','business','community','curated_external','platform')),
  owner_user_id bigint references public.users(id) on delete set null,
  community_id bigint references public.communities(id) on delete set null,
  institution_id bigint references public.institutions(id),
  eligible_unit_id bigint references public.academic_units(id),
  source_url text,
  provenance text not null check (char_length(provenance) >= 10),
  verification text not null default 'unverified' check (verification in ('verified','unverified','self_reported','rejected')),
  verified_by bigint references public.users(id) on delete set null,
  verified_at timestamptz,
  verification_note text,
  apply_method text not null default 'external_link' check (apply_method in ('external_link','in_app','contact')),
  apply_url text,
  location_mode text check (location_mode in ('remote','on_campus','in_person','hybrid')),
  location_text text,
  opens_at timestamptz,
  expires_at timestamptz,
  is_rolling boolean not null default false,
  status text not null default 'draft' check (status in ('draft','pending_review','published','closed','withdrawn')),
  published_at timestamptz,
  created_by bigint references public.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- the database refuses a published opportunity without provenance, an end date (or an explicit rolling flag) and a way to act
  constraint opportunities_publish_chk check (
    status <> 'published' or (
      (expires_at is not null or is_rolling)
      and (apply_method <> 'external_link' or apply_url is not null)
      and (source_type <> 'curated_external' or source_url is not null)
      and verification <> 'rejected'
    )),
  constraint opportunities_verified_chk check (verification <> 'verified' or (verified_by is not null and verified_at is not null and char_length(coalesce(verification_note, '')) >= 10)),
  constraint opportunities_dates_chk check (expires_at is null or opens_at is null or expires_at > opens_at)
);
create index if not exists opportunities_live_idx on public.opportunities (kind, expires_at) where status = 'published';
create index if not exists opportunities_inst_idx on public.opportunities (institution_id, eligible_unit_id) where status = 'published';
create index if not exists opportunities_owner_idx on public.opportunities (owner_user_id) where owner_user_id is not null;

create table if not exists public.opportunity_skills (
  opportunity_id bigint not null references public.opportunities(id) on delete cascade,
  skill_id bigint not null references public.opp_skills(id),
  required boolean not null default false,
  primary key (opportunity_id, skill_id)
);
create index if not exists opportunity_skills_skill_idx on public.opportunity_skills (skill_id);

create table if not exists public.opportunity_interests (
  opportunity_id bigint not null references public.opportunities(id) on delete cascade,
  interest_id bigint not null references public.opp_interests(id),
  primary key (opportunity_id, interest_id)
);

create table if not exists public.opportunity_seek_kinds (
  opportunity_id bigint not null references public.opportunities(id) on delete cascade,
  seek_id bigint not null references public.opp_seek_kinds(id),
  primary key (opportunity_id, seek_id)
);

-- one row per (user, opportunity, action); save and dismiss are toggled by deleting/inserting
create table if not exists public.opportunity_interactions (
  user_id bigint not null references public.users(id) on delete cascade,
  opportunity_id bigint not null references public.opportunities(id) on delete cascade,
  action text not null check (action in ('save','dismiss','apply_click','view')),
  created_at timestamptz not null default now(),
  primary key (user_id, opportunity_id, action)
);
create index if not exists opportunity_interactions_opp_idx on public.opportunity_interactions (opportunity_id, action);

-- what the app may show: published, started, not expired. Expiry needs no cron.
create or replace view public.opportunities_live as
  select * from public.opportunities o
   where o.status = 'published'
     and (o.opens_at is null or o.opens_at <= now())
     and (o.is_rolling or o.expires_at > now());

-- 5. timestamps ----------------------------------------------------------------------------------------------------------
do $$ declare t text; begin
  foreach t in array array['user_personalization','user_skills','user_offers','user_availability','user_signals','opportunities'] loop
    execute format('drop trigger if exists %I on public.%I', t || '_touch', t);
    execute format('create trigger %I before update on public.%I for each row execute function public.trg_academic_touch()', t || '_touch', t);
  end loop;
end $$;

-- 6. taxonomy seeds: only the lists written in the product brief --------------------------------------------------------------
insert into public.opp_interests (slug, label, group_key, sort_order) values
  ('technology','Technology','tech',10), ('football','Football','sport',20), ('anime','Anime','entertainment',30),
  ('gaming','Gaming','entertainment',40), ('music','Music','entertainment',50), ('fashion','Fashion','lifestyle',60),
  ('business','Business','business',70), ('entrepreneurship','Entrepreneurship','business',80), ('education','Education','learning',90),
  ('engineering','Engineering','tech',100), ('design','Design','creative',110), ('photography','Photography','creative',120),
  ('writing','Writing','creative',130), ('entertainment','Entertainment','entertainment',140), ('sports','Sports','sport',150),
  ('lifestyle','Lifestyle','lifestyle',160), ('science','Science','learning',170), ('creativity','Creativity','creative',180)
on conflict (slug) do nothing;

insert into public.opp_skills (slug, label, category) values
  ('programming','Programming','tech'), ('graphic_design','Graphic design','creative'), ('video_editing','Video editing','creative'),
  ('photography','Photography','creative'), ('writing','Writing','creative'), ('engineering','Engineering','tech'),
  ('marketing','Marketing','business'), ('business_development','Business development','business'), ('sales','Sales','business'),
  ('teaching','Teaching','learning'), ('ui_ux_design','UI/UX design','creative'), ('animation','Animation','creative')
on conflict (slug) do nothing;

insert into public.opp_seek_kinds (slug, label, sort_order) values
  ('clients','Clients',10), ('employment','Employment',20), ('freelance_projects','Freelance projects',30), ('mentorship','Mentorship',40),
  ('collaborators','Collaborators',50), ('learning','Learning opportunities',60), ('scholarships','Scholarships',70),
  ('internships','Internships',80), ('customers','Business customers',90), ('communities','Communities',100),
  ('friendships','Friendships',110), ('professional_connections','Professional connections',120),
  ('competitions','Competitions',130), ('creator_opportunities','Creator opportunities',140)
on conflict (slug) do nothing;

-- 7. lock down: the app reaches these only through edge functions (service_role) -----------------------------------------------
do $$ declare t text; begin
  foreach t in array array['opp_interests','opp_skills','opp_seek_kinds','user_personalization','user_interests','user_skills','user_seeking',
                           'user_offers','user_availability','user_signals','opportunities','opportunity_skills','opportunity_interests',
                           'opportunity_seek_kinds','opportunity_interactions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
revoke all on public.opportunities_live from anon, authenticated;
grant select on public.opportunities_live to service_role;
grant usage, select on all sequences in schema public to service_role;

commit;

select
  (select count(*) from public.opp_interests) as interests,
  (select count(*) from public.opp_skills) as skills,
  (select count(*) from public.opp_seek_kinds) as seek_kinds,
  (select count(*) from public.opportunities) as opportunities_must_be_zero,
  (select count(*) from public.user_skills) as user_skills_must_be_zero;
