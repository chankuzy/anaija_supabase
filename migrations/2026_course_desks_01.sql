-- Anaija Course Desks · migration 01 · desks as a specialization of communities
-- Additive only: communities.kind defaults to 'community', so every existing row, member, invite and post is untouched.
begin;

do $$ begin
  if to_regclass('public.communities') is null or to_regclass('public.community_invites') is null
     or to_regclass('public.community_designations') is null or to_regclass('public.platform_audit_log') is null
     or to_regprocedure('public.community_create(bigint,jsonb)') is null then
    raise exception 'Course Desks preflight failed: run the communities and platform migrations first';
  end if;
end $$;

-- 1. communities.kind ---------------------------------------------------------------------------
alter table public.communities add column if not exists kind text not null default 'community';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'communities_kind_chk') then
    alter table public.communities add constraint communities_kind_chk check (kind in ('community','course_desk'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'communities_desk_code_chk') then
    alter table public.communities add constraint communities_desk_code_chk
      check (kind <> 'course_desk' or course_code is not null);
  end if;
end $$;

-- contextual discovery (Institution -> Department -> Level) and duplicate-desk review
create index if not exists communities_context_idx
  on public.communities (institution_id, department, level, members_count desc)
  where is_active and status = 'active' and discoverability = 'listed';
create index if not exists communities_desk_dup_idx
  on public.communities (institution_id, lower(course_code), academic_session)
  where kind = 'course_desk';
create index if not exists communities_kind_idx on public.communities (kind, id desc) where kind <> 'community';

-- 2. course_desks: 1:1 extension -----------------------------------------------------------------
create table if not exists public.course_desks (
  community_id bigint primary key references public.communities(id) on delete cascade,
  course_title text not null check (char_length(course_title) between 3 and 120),
  semester text check (semester is null or semester in ('first','second','summer')),
  institution_only boolean not null default false,
  lecturer_name text check (lecturer_name is null or char_length(lecturer_name) <= 80),
  verification_status text not null default 'unverified'
    check (verification_status in ('unverified','pending','verified','rejected')),
  verification_requested_at timestamptz,
  verification_note text check (verification_note is null or char_length(verification_note) <= 500),
  verified_by bigint references public.users(id),
  verified_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists course_desks_queue_idx
  on public.course_desks (verification_requested_at) where verification_status = 'pending';

-- 3. designation kinds: lecturer (admin-granted only), course_assistant (owner-granted) ------------
do $$ declare c record; begin
  for c in select conname from pg_constraint
            where conrelid = 'public.community_designations'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%class_rep%' loop
    execute format('alter table public.community_designations drop constraint %I', c.conname);
  end loop;
  alter table public.community_designations add constraint community_designations_kind_chk
    check (kind in ('class_rep','course_rep','dept_exec','contributor','lecturer','course_assistant'));
end $$;

-- 4. invite attribution + lightweight analytics ----------------------------------------------------
alter table public.community_invites add column if not exists views int not null default 0;
alter table public.community_members add column if not exists invite_id bigint references public.community_invites(id) on delete set null;
create index if not exists community_members_invite_idx on public.community_members (invite_id) where invite_id is not null;

create table if not exists public.community_events (
  id bigint generated always as identity primary key,
  community_id bigint not null references public.communities(id) on delete cascade,
  user_id bigint not null references public.users(id) on delete cascade,
  kind text not null check (kind in ('join','material_open','first_action')),
  target_id bigint,
  invite_id bigint references public.community_invites(id) on delete set null,
  meta jsonb not null default '{}'::jsonb,
  day date not null default current_date,
  created_at timestamptz not null default now()
);
create unique index if not exists community_events_once_uniq
  on public.community_events (community_id, user_id, kind) where kind in ('join','first_action');
create unique index if not exists community_events_daily_uniq
  on public.community_events (community_id, user_id, kind, coalesce(target_id, 0), day);
create index if not exists community_events_report_idx on public.community_events (community_id, kind, created_at desc);

create or replace function public.community_track(
  p_community bigint, p_user bigint, p_kind text, p_target bigint default null,
  p_invite bigint default null, p_meta jsonb default '{}'::jsonb
) returns void language plpgsql security definer set search_path = public as $$
begin
  insert into community_events (community_id, user_id, kind, target_id, invite_id, meta)
  values (p_community, p_user, p_kind, p_target, p_invite, coalesce(p_meta, '{}'::jsonb))
  on conflict do nothing;
exception when others then
  null; -- analytics must never break a join or a read
end $$;

create or replace function public.community_invite_view(p_token text) returns void
language sql security definer set search_path = public as $$
  update community_invites set views = views + 1 where token = p_token and revoked_at is null
$$;

-- 5. eligibility helper -------------------------------------------------------------------------------
create or replace function public.desk_user_eligible(p_community bigint, p_user bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select not exists (
    select 1 from course_desks d join communities c on c.id = d.community_id
     where d.community_id = p_community and d.institution_only
       and not exists (select 1 from users u
                        where u.id = p_user and c.institution_id is not null and u.institution_id = c.institution_id)
  )
$$;

-- 6. community_create: same signature, now kind-aware ----------------------------------------------------
drop function if exists public.community_create(bigint, jsonb);
create function public.community_create(p_creator bigint, p jsonb) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v bigint;
  k text := coalesce(p->>'kind', 'community');
  d jsonb := coalesce(p->'desk', '{}'::jsonb);
  inst bigint := nullif(p->>'institution_id', '')::bigint;
  desk boolean;
begin
  if k not in ('community','course_desk') then raise exception 'bad kind'; end if;
  desk := (k = 'course_desk');
  if desk then
    if nullif(p->>'course_code', '') is null then raise exception 'course_code required'; end if;
    if coalesce((d->>'institution_only')::boolean, false) and inst is null then raise exception 'institution required'; end if;
    if (select count(*) from communities where creator_id = p_creator and kind = 'course_desk') >= 30 then
      raise exception 'desk_limit';
    end if;
  end if;

  insert into communities (
    creator_id, name, slug, description, avatar_key, cover_key, category, institution_id,
    faculty, department, level, course_code, academic_session,
    discoverability, join_policy, read_policy, permissions, rules, links, kind
  ) values (
    p_creator, p->>'name', p->>'slug', p->>'description', p->>'avatar_key', p->>'cover_key',
    case when desk then 'class' else coalesce(p->>'category', 'other') end, inst,
    p->>'faculty', p->>'department', p->>'level', p->>'course_code', p->>'academic_session',
    coalesce(p->>'discoverability', case when desk then 'unlisted' else 'listed' end),
    coalesce(p->>'join_policy', 'open'),
    coalesce(p->>'read_policy', case when desk then 'members_only' else 'public_preview' end),
    coalesce(p->'permissions', case when desk
      then '{"post":"member","chat":"member","invite":"moderator","session":"admin","announce":"moderator","library":"moderator"}'::jsonb
      else '{"post":"member","chat":"member","invite":"moderator","session":"moderator","announce":"moderator","library":"moderator"}'::jsonb end),
    coalesce(p->'rules', '[]'::jsonb), coalesce(p->'links', '[]'::jsonb), k
  ) returning id into v;

  insert into community_members (community_id, user_id, role, joined_via)
  values (v, p_creator, 'owner', 'creator')
  on conflict (community_id, user_id) do update set role = 'owner';

  if desk then
    insert into course_desks (community_id, course_title, semester, institution_only, lecturer_name)
    values (v, coalesce(nullif(d->>'course_title', ''), p->>'name'), nullif(d->>'semester', ''),
            coalesce((d->>'institution_only')::boolean, false), nullif(d->>'lecturer_name', ''));
  end if;
  return v;
end $$;

-- 7. join paths: institutional eligibility + attribution (same contracts as migration 01, one new state) ---
create or replace function public.community_join_open(p_community bigint, p_user bigint) returns text
language plpgsql security definer set search_path = public as $$
declare c record;
begin
  select id, join_policy, status, is_active into c from communities where id = p_community for share;
  if not found or c.is_active is not true or c.status <> 'active' then return 'not_found'; end if;
  if exists (select 1 from community_bans b where b.community_id = p_community and b.user_id = p_user
              and (b.expires_at is null or b.expires_at > now())) then return 'banned'; end if;
  if exists (select 1 from community_members where community_id = p_community and user_id = p_user) then return 'already_member'; end if;
  if not desk_user_eligible(p_community, p_user) then return 'ineligible'; end if;
  if c.join_policy = 'request' then return 'needs_request'; end if;
  if c.join_policy = 'invite' then return 'invite_only'; end if;
  insert into community_members (community_id, user_id, role, joined_via)
  values (p_community, p_user, 'member', 'direct') on conflict do nothing;
  perform community_track(p_community, p_user, 'join', null, null, jsonb_build_object('via', 'direct'));
  return 'joined';
end $$;

create or replace function public.community_request_join(p_community bigint, p_user bigint, p_message text) returns text
language plpgsql security definer set search_path = public as $$
declare c record; v bigint;
begin
  select id, join_policy, status, is_active into c from communities where id = p_community for share;
  if not found or c.is_active is not true or c.status <> 'active' then return 'not_found'; end if;
  if exists (select 1 from community_bans b where b.community_id = p_community and b.user_id = p_user
              and (b.expires_at is null or b.expires_at > now())) then return 'banned'; end if;
  if exists (select 1 from community_members where community_id = p_community and user_id = p_user) then return 'already_member'; end if;
  if not desk_user_eligible(p_community, p_user) then return 'ineligible'; end if;
  if c.join_policy <> 'request' then return 'not_requestable'; end if;
  insert into community_join_requests (community_id, user_id, message)
  values (p_community, p_user, nullif(left(coalesce(p_message, ''), 300), ''))
  on conflict do nothing returning id into v;
  return case when v is null then 'already_requested' else 'requested' end;
end $$;

create or replace function public.community_redeem_invite(p_token text, p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i record; c record; fresh boolean;
begin
  select * into i from community_invites where token = p_token for update;
  if not found or i.revoked_at is not null then return jsonb_build_object('result', 'invalid'); end if;
  select id, slug, name, status, is_active into c from communities where id = i.community_id;
  if not found or c.is_active is not true or c.status <> 'active' then return jsonb_build_object('result', 'invalid'); end if;
  if i.expires_at is not null and i.expires_at <= now() then
    return jsonb_build_object('result', 'expired', 'slug', c.slug);
  end if;
  if exists (select 1 from community_bans b where b.community_id = c.id and b.user_id = p_user
              and (b.expires_at is null or b.expires_at > now())) then
    return jsonb_build_object('result', 'banned', 'slug', c.slug);
  end if;
  if exists (select 1 from community_members where community_id = c.id and user_id = p_user) then
    return jsonb_build_object('result', 'already_member', 'community_id', c.id, 'slug', c.slug);
  end if;
  if not desk_user_eligible(c.id, p_user) then
    return jsonb_build_object('result', 'ineligible', 'slug', c.slug);
  end if;
  if i.max_uses is not null and i.uses >= i.max_uses then
    return jsonb_build_object('result', 'exhausted', 'slug', c.slug);
  end if;
  insert into community_members (community_id, user_id, role, joined_via, invite_id)
  values (c.id, p_user, 'member', 'invite', i.id) on conflict do nothing;
  update community_invites set uses = uses + 1 where id = i.id;
  update community_join_requests set status = 'cancelled'
   where community_id = c.id and user_id = p_user and status = 'pending';
  select (u.created_at is not null and u.created_at > (now() - interval '1 day')::timestamp) into fresh
    from users u where u.id = p_user;
  perform community_track(c.id, p_user, 'join', null, i.id,
    jsonb_build_object('via', 'invite', 'new_user', coalesce(fresh, false)));
  return jsonb_build_object('result', 'joined', 'community_id', c.id, 'slug', c.slug);
end $$;

-- 8. lecturer verification (atomic with its audit row) ------------------------------------------------------
create or replace function public.desk_request_verification(p_community bigint, p_actor bigint, p_lecturer_name text, p_note text)
returns text language plpgsql security definer set search_path = public as $$
declare s text;
begin
  if not exists (select 1 from community_members where community_id = p_community and user_id = p_actor and role = 'owner') then
    return 'forbidden';
  end if;
  select verification_status into s from course_desks where community_id = p_community for update;
  if not found then return 'not_a_desk'; end if;
  if s not in ('unverified', 'rejected') then return 'already_' || s; end if;
  update course_desks
     set verification_status = 'pending', verification_requested_at = now(),
         lecturer_name = nullif(left(coalesce(p_lecturer_name, ''), 80), ''),
         verification_note = nullif(left(coalesce(p_note, ''), 500), '')
   where community_id = p_community;
  return 'pending';
end $$;

create or replace function public.desk_set_verification(p_community bigint, p_staff bigint, p_status text, p_note text)
returns text language plpgsql security definer set search_path = public as $$
declare d record; v_owner bigint;
begin
  if p_status not in ('verified', 'rejected', 'unverified') then raise exception 'bad status'; end if;
  select * into d from course_desks where community_id = p_community for update;
  if not found then return 'not_a_desk'; end if;
  select user_id into v_owner from community_members where community_id = p_community and role = 'owner';

  update course_desks
     set verification_status = p_status,
         verification_note = nullif(left(coalesce(p_note, ''), 500), ''),
         verified_by = case when p_status = 'verified' then p_staff else null end,
         verified_at = case when p_status = 'verified' then now() else null end
   where community_id = p_community;

  if p_status = 'verified' and v_owner is not null then
    if not exists (select 1 from community_designations
                    where community_id = p_community and user_id = v_owner and kind = 'lecturer' and revoked_at is null) then
      insert into community_designations (community_id, user_id, kind, can_announce, granted_by)
      values (p_community, v_owner, 'lecturer', true, p_staff);
    end if;
  else
    update community_designations set revoked_at = now(), revoked_by = p_staff
     where community_id = p_community and kind = 'lecturer' and revoked_at is null;
  end if;

  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_staff, 'desk.' || p_status, 'community', p_community,
          jsonb_build_object('from', d.verification_status, 'owner', v_owner, 'note', left(coalesce(p_note, ''), 200)));
  return p_status;
end $$;

-- 9. lock down ----------------------------------------------------------------------------------------------------
do $$ declare t text; begin
  foreach t in array array['course_desks','community_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and (p.proname like 'desk\_%' or p.proname like 'community\_%' or p.proname like 'trg\_community\_%') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
