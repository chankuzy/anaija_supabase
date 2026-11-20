-- Course Desks · migration 04 · schema for Q&A attachments and resolution, scoped permissions, insights tracking,
-- schedule tables, resource versions and the notification job queue.
-- Additive and idempotent. The only thing dropped is community_events.kind's CHECK, re-created wider.
begin;

do $$ begin
  if to_regclass('public.course_desks') is null or to_regclass('public.library_resources') is null
     or to_regclass('public.community_events') is null or to_regclass('public.activity_policy') is null
     or to_regclass('public.notification_preferences') is null or to_regclass('public.poll_votes') is null
     or to_regclass('public.community_designations') is null or to_regclass('public.community_mod_log') is null then
    raise exception 'Course Desks 04 preflight failed: run Course Desks 01-03 and the activity inbox migrations first';
  end if;
  if (select data_type from information_schema.columns
       where table_schema = 'public' and table_name = 'posts' and column_name = 'content') is distinct from 'jsonb' then
    raise exception 'Course Desks 04 preflight failed: posts.content must be jsonb';
  end if;
end $$;

-- 1. Q&A: resolution, reply edits, reply images ------------------------------------------------------------
alter table public.posts add column if not exists resolved_at timestamptz;
alter table public.posts add column if not exists resolved_by bigint references public.users(id);
create index if not exists posts_desk_question_idx
  on public.posts (community_id, id desc) where subtype = 'question' and is_active;

alter table public.comments add column if not exists edited_at timestamptz;

-- Question images live in post_media (same as every other post). Reply images live here.
create table if not exists public.comment_media (
  id bigint generated always as identity primary key,
  comment_id bigint not null references public.comments(id) on delete cascade,
  storage_key text not null unique,
  width int,
  height int,
  size_bytes bigint,
  mime_type text,
  aspect_ratio numeric,
  sort_order smallint not null default 0 check (sort_order between 0 and 3),
  created_at timestamptz not null default now(),
  unique (comment_id, sort_order)
);
create index if not exists comment_media_comment_idx on public.comment_media (comment_id);

-- 2. Notification preferences ---------------------------------------------------------------------------------
alter table public.notification_preferences
  add column if not exists course_updates boolean not null default true,      -- announcements, materials, schedule
  add column if not exists course_discussions boolean not null default true,  -- questions, answers, replies in desks
  add column if not exists course_reminders boolean not null default true;    -- deadline reminders
-- Per-desk: new-question alerts are opt-in for students (staff always receive them).
alter table public.community_members add column if not exists discussion_notify boolean not null default false;

-- 3. Insights tracking: unique users vs total activity ------------------------------------------------------------
alter table public.community_events add column if not exists hits int not null default 1;
do $$ declare c record; begin
  for c in select conname from pg_constraint
            where conrelid = 'public.community_events'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%material_open%' loop
    execute format('alter table public.community_events drop constraint %I', c.conname);
  end loop;
  alter table public.community_events add constraint community_events_kind_chk
    check (kind in ('join','material_open','first_action','desk_open','announcement_open'));
end $$;
create index if not exists community_events_day_idx on public.community_events (community_id, kind, day);

-- join / first_action stay "once ever"; repeat views bump hits on the per-day row instead of being thrown away.
create or replace function public.community_track(
  p_community bigint, p_user bigint, p_kind text, p_target bigint default null,
  p_invite bigint default null, p_meta jsonb default '{}'::jsonb
) returns void language plpgsql security definer set search_path = public as $$
begin
  if p_kind in ('join', 'first_action') then
    insert into community_events (community_id, user_id, kind, target_id, invite_id, meta)
    values (p_community, p_user, p_kind, p_target, p_invite, coalesce(p_meta, '{}'::jsonb))
    on conflict do nothing;
  else
    insert into community_events (community_id, user_id, kind, target_id, invite_id, meta)
    values (p_community, p_user, p_kind, p_target, p_invite, coalesce(p_meta, '{}'::jsonb))
    on conflict (community_id, user_id, kind, coalesce(target_id, 0), day)
    do update set hits = community_events.hits + 1;
  end if;
exception when others then
  null; -- analytics must never break a read or a join
end $$;

-- 4. Scoped permissions on designations (a title is not a power) ---------------------------------------------------------
alter table public.community_designations add column if not exists permissions text[] not null default '{}';
update public.community_designations set permissions = array['announce'] where can_announce and permissions = '{}';
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'community_designations_perms_chk') then
    alter table public.community_designations add constraint community_designations_perms_chk
      check (permissions <@ array['announce','schedule','materials','coordinate']::text[]);
  end if;
end $$;

-- can_announce (read by the existing community code and the Flutter app) and permissions['announce'] never disagree.
create or replace function public.trg_desig_sync() returns trigger language plpgsql as $$
begin
  if TG_OP = 'INSERT' then
    if new.can_announce and not ('announce' = any (new.permissions)) then
      new.permissions := array_append(new.permissions, 'announce');
    end if;
  elsif new.permissions is distinct from old.permissions then
    null; -- permissions are the source of truth when they change
  elsif new.can_announce is distinct from old.can_announce then
    new.permissions := case when new.can_announce
      then (select coalesce(array_agg(distinct x), '{}') from unnest(array_append(new.permissions, 'announce')) x)
      else array_remove(new.permissions, 'announce') end;
  end if;
  new.can_announce := ('announce' = any (new.permissions));
  return new;
end $$;
drop trigger if exists desig_sync on public.community_designations;
create trigger desig_sync before insert or update on public.community_designations
  for each row execute function public.trg_desig_sync();

-- 5. Notification job queue (fan-out that survives the request that caused it) ------------------------------------------------
create table if not exists public.desk_jobs (
  id bigint generated always as identity primary key,
  community_id bigint not null references public.communities(id) on delete cascade,
  kind text not null check (kind in ('announcement','question','material','material_update','event_new','event_change','reminder')),
  actor_id bigint references public.users(id) on delete set null,
  ref_id bigint,
  payload jsonb not null default '{}'::jsonb,
  dedupe_key text not null unique,
  cursor_user bigint not null default 0,
  status text not null default 'pending' check (status in ('pending','done','failed','skipped')),
  attempts int not null default 0,
  last_error text,
  recipients int not null default 0,
  run_after timestamptz not null default now(),
  created_at timestamptz not null default now(),
  done_at timestamptz
);
create index if not exists desk_jobs_due_idx on public.desk_jobs (run_after) where status = 'pending';

-- 6. Course schedule ---------------------------------------------------------------------------------------------------------
create table if not exists public.desk_events (
  id bigint generated always as identity primary key,
  community_id bigint not null references public.communities(id) on delete cascade,
  kind text not null check (kind in ('lecture','extra_class','test','revision','deadline','other')),
  title text not null check (char_length(title) between 3 and 140),
  description text check (description is null or char_length(description) <= 1000),
  starts_at timestamptz not null,
  ends_at timestamptz,
  venue text check (venue is null or char_length(venue) <= 120),
  meeting_url text check (meeting_url is null or (char_length(meeting_url) <= 300 and meeting_url ~* '^https?://')),
  status text not null default 'scheduled' check (status in ('scheduled','cancelled')),
  cancel_reason text check (cancel_reason is null or char_length(cancel_reason) <= 200),
  cancelled_at timestamptz,
  cancelled_by bigint references public.users(id),
  change_kind text check (change_kind is null or change_kind in ('rescheduled','updated')),
  previous_starts_at timestamptz,
  changed_at timestamptz,
  remind_minutes int[] not null default '{}',
  version int not null default 1,
  created_by bigint not null references public.users(id),
  updated_by bigint references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint desk_events_end_chk check (ends_at is null or ends_at > starts_at),
  constraint desk_events_remind_chk check (cardinality(remind_minutes) <= 3)
);
create index if not exists desk_events_upcoming_idx on public.desk_events (community_id, starts_at);
create index if not exists desk_events_status_idx on public.desk_events (community_id, status, starts_at);

create table if not exists public.desk_event_reminders (
  id bigint generated always as identity primary key,
  event_id bigint not null references public.desk_events(id) on delete cascade,
  offset_minutes int not null check (offset_minutes between 5 and 10080),
  fire_at timestamptz not null,
  queued_at timestamptz,
  unique (event_id, offset_minutes, fire_at)
);
create index if not exists desk_event_reminders_due_idx on public.desk_event_reminders (fire_at) where queued_at is null;

-- 7. Resource versions -------------------------------------------------------------------------------------------------------
alter table public.library_resources
  add column if not exists version int not null default 1,
  add column if not exists updated_at timestamptz,
  add column if not exists replaced_at timestamptz,
  add column if not exists replaced_by bigint references public.users(id);

create table if not exists public.library_resource_versions (
  id bigint generated always as identity primary key,
  resource_id bigint not null references public.library_resources(id) on delete cascade,
  version int not null check (version >= 1),
  post_id bigint not null references public.posts(id),
  uploader_id bigint not null references public.users(id),
  note text check (note is null or char_length(note) <= 200),
  restored_from int,
  created_at timestamptz not null default now(),
  unique (resource_id, version)
);
create index if not exists library_resource_versions_post_idx on public.library_resource_versions (post_id);

insert into public.library_resource_versions (resource_id, version, post_id, uploader_id, created_at)
select id, 1, post_id, uploader_id, created_at from public.library_resources
on conflict (resource_id, version) do nothing;

create or replace function public.trg_library_resource_v1() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into library_resource_versions (resource_id, version, post_id, uploader_id, created_at)
  values (new.id, 1, new.post_id, new.uploader_id, new.created_at)
  on conflict (resource_id, version) do nothing;
  return null;
end $$;
drop trigger if exists library_resource_v1 on public.library_resources;
create trigger library_resource_v1 after insert on public.library_resources
  for each row execute function public.trg_library_resource_v1();

-- 8. Functions ----------------------------------------------------------------------------------------------------------------
-- One place that answers "may this member do X in this desk". Owner/admin/lecturer: everything.
-- Moderator: coordinate + materials (what they could already do). Representatives: only what was granted.
create or replace function public.desk_user_can(p_community bigint, p_user bigint, p_perm text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from community_members m
     where m.community_id = p_community and m.user_id = p_user
       and (m.role in ('owner','admin') or (m.role = 'moderator' and p_perm in ('coordinate','materials')))
  ) or exists (
    select 1 from community_designations d
      join community_members m on m.community_id = d.community_id and m.user_id = d.user_id
     where d.community_id = p_community and d.user_id = p_user and d.revoked_at is null
       and (d.kind = 'lecturer' or p_perm = any (d.permissions))
  )
$$;

-- Author, or someone with 'coordinate'. Mirrors the state into posts.content so the feed payload carries it.
create or replace function public.desk_question_resolve(p_post bigint, p_actor bigint, p_resolved boolean) returns text
language plpgsql security definer set search_path = public as $$
declare q record;
begin
  select p.id, p.user_id, p.community_id into q
    from posts p join communities c on c.id = p.community_id
   where p.id = p_post and p.subtype = 'question' and p.is_active and p.deleted_at is null and c.kind = 'course_desk'
   for update of p;
  if not found then return 'not_found'; end if;
  if not exists (select 1 from community_members where community_id = q.community_id and user_id = p_actor) then
    return 'forbidden';
  end if;
  if q.user_id <> p_actor and not desk_user_can(q.community_id, p_actor, 'coordinate') then return 'forbidden'; end if;

  if p_resolved then
    update posts set resolved_at = now(), resolved_by = p_actor,
           content = coalesce(content, '{}'::jsonb) || jsonb_build_object('resolved_at', now(), 'resolved_by', p_actor)
     where id = p_post;
  else
    update posts set resolved_at = null, resolved_by = null,
           content = coalesce(content, '{}'::jsonb) - 'resolved_at' - 'resolved_by'
     where id = p_post;
  end if;
  insert into community_mod_log (community_id, actor_id, action, target_user_id, target_kind, target_id)
  values (q.community_id, p_actor, case when p_resolved then 'resolve_question' else 'reopen_question' end,
          q.user_id, 'post', p_post);
  return 'ok';
end $$;

-- Replaces the file behind a resource. The old post stays active (and referenced) as a previous version.
create or replace function public.library_replace(
  p_resource bigint, p_new_post bigint, p_actor bigint, p_note text default null, p_notify boolean default false
) returns jsonb language plpgsql security definer set search_path = public as $$
declare r library_resources%rowtype; np record; v int; v_old bigint; v_desk boolean;
begin
  select * into r from library_resources where id = p_resource and is_active for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if not exists (select 1 from community_members where community_id = r.community_id and user_id = p_actor) then
    return jsonb_build_object('result', 'forbidden');
  end if;
  if r.uploader_id <> p_actor and not desk_user_can(r.community_id, p_actor, 'materials') then
    return jsonb_build_object('result', 'forbidden');
  end if;

  select id, community_id, subtype, is_active, deleted_at, user_id into np from posts where id = p_new_post;
  if not found or np.community_id is distinct from r.community_id or np.subtype is distinct from 'document'
     or np.is_active is not true or np.deleted_at is not null or np.user_id <> p_actor
     or exists (select 1 from library_resource_versions where post_id = p_new_post)
     or exists (select 1 from library_resources where post_id = p_new_post) then
    return jsonb_build_object('result', 'invalid_post');
  end if;

  v_old := r.post_id;
  v := r.version + 1;
  insert into library_resource_versions (resource_id, version, post_id, uploader_id, note)
  values (r.id, v, p_new_post, p_actor, nullif(left(coalesce(p_note, ''), 200), ''));
  update library_resources
     set post_id = p_new_post, version = v, replaced_at = now(), replaced_by = p_actor, updated_at = now()
   where id = r.id;
  update posts set community_feed = false where id in (v_old, p_new_post); -- versions are reached through the library
  insert into community_mod_log (community_id, actor_id, action, target_kind, target_id, note)
  values (r.community_id, p_actor, 'replace_resource', 'resource', r.id, 'v' || v);

  select (kind = 'course_desk') into v_desk from communities where id = r.community_id;
  if p_notify and v_desk then
    insert into desk_jobs (community_id, kind, actor_id, ref_id, payload, dedupe_key)
    values (r.community_id, 'material_update', p_actor, r.id,
            jsonb_build_object('title', r.title, 'version', v), 'material_update:' || r.id || ':' || v)
    on conflict (dedupe_key) do nothing;
  end if;
  return jsonb_build_object('result', 'ok', 'version', v, 'previous_post_id', v_old);
end $$;

create or replace function public.library_restore(p_resource bigint, p_version int, p_actor bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r library_resources%rowtype; t record; v int;
begin
  select * into r from library_resources where id = p_resource and is_active for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if not desk_user_can(r.community_id, p_actor, 'materials') then return jsonb_build_object('result', 'forbidden'); end if;

  select vv.post_id, p.is_active, p.deleted_at into t
    from library_resource_versions vv join posts p on p.id = vv.post_id
   where vv.resource_id = r.id and vv.version = p_version;
  if not found or t.is_active is not true or t.deleted_at is not null then return jsonb_build_object('result', 'not_found'); end if;
  if t.post_id = r.post_id then return jsonb_build_object('result', 'already_current'); end if;

  v := r.version + 1;
  insert into library_resource_versions (resource_id, version, post_id, uploader_id, restored_from)
  values (r.id, v, t.post_id, p_actor, p_version);
  update library_resources
     set post_id = t.post_id, version = v, replaced_at = now(), replaced_by = p_actor, updated_at = now()
   where id = r.id;
  insert into community_mod_log (community_id, actor_id, action, target_kind, target_id, note)
  values (r.community_id, p_actor, 'restore_resource', 'resource', r.id, 'v' || p_version || ' -> v' || v);
  return jsonb_build_object('result', 'ok', 'version', v);
end $$;

-- Lecturer-facing numbers. Students = role 'member'. Every figure is counted from real rows; nothing is estimated.
-- "opens" are tracked views (hits), "users" are distinct students. Tracking only covers activity since tracking_started.
create or replace function public.desk_insights(p_community bigint, p_days int default 7) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_days int := least(greatest(coalesce(p_days, 7), 1), 90);
  v_from date;
  v_since timestamptz;
  v_students int; v_staff int; v_active int;
  v_opens int; v_open_users int; v_series jsonb; v_top jsonb; v_anns jsonb; v_polls jsonb; v_avg numeric;
  q_total int; q_period int; q_resolved int; q_unanswered int; r_total int; r_period int; r_users int;
  v_started timestamptz;
begin
  v_from := current_date - v_days;
  v_since := now() - make_interval(days => v_days);
  if not exists (select 1 from communities where id = p_community and kind = 'course_desk') then return null; end if;

  select count(*) filter (where role = 'member'), count(*) filter (where role <> 'member')
    into v_students, v_staff from community_members where community_id = p_community;

  select count(*) into v_active from community_members m
   where m.community_id = p_community and m.role = 'member' and (
     exists (select 1 from community_events e where e.community_id = p_community and e.user_id = m.user_id
                and e.kind in ('desk_open','material_open','announcement_open') and e.day >= v_from)
     or exists (select 1 from comments c join posts p on p.id = c.post_id
                 where p.community_id = p_community and c.user_id = m.user_id and c.deleted_at is null and c.created_at >= v_since)
     or exists (select 1 from posts p where p.community_id = p_community and p.user_id = m.user_id
                  and p.is_active and p.deleted_at is null and p.created_at >= v_since)
     or exists (select 1 from poll_votes pv join posts p on p.id = pv.post_id
                 where p.community_id = p_community and pv.user_id = m.user_id and pv.created_at >= v_since));

  select coalesce(sum(e.hits), 0)::int, count(distinct e.user_id)::int into v_opens, v_open_users
    from community_events e
    join community_members m on m.community_id = e.community_id and m.user_id = e.user_id and m.role = 'member'
   where e.community_id = p_community and e.kind = 'material_open' and e.day >= v_from;

  select coalesce(jsonb_agg(jsonb_build_object('day', g.d, 'opens', coalesce(x.opens, 0), 'users', coalesce(x.users, 0)) order by g.d), '[]'::jsonb)
    into v_series
    from (select current_date - n as d from generate_series(0, 13) n) g
    left join (
      select e.day, sum(e.hits)::int as opens, count(distinct e.user_id)::int as users
        from community_events e
        join community_members m on m.community_id = e.community_id and m.user_id = e.user_id and m.role = 'member'
       where e.community_id = p_community and e.kind = 'material_open' and e.day >= current_date - 13
       group by e.day) x on x.day = g.d;

  select coalesce(jsonb_agg(t.x order by t.o desc), '[]'::jsonb) into v_top from (
    select sum(e.hits) as o,
           jsonb_build_object('resource_id', r.id, 'title', r.title, 'opens', sum(e.hits)::int, 'users', count(distinct e.user_id)::int) as x
      from community_events e
      join library_resources r on r.id = e.target_id and r.community_id = p_community
      join community_members m on m.community_id = e.community_id and m.user_id = e.user_id and m.role = 'member'
     where e.community_id = p_community and e.kind = 'material_open' and e.day >= v_from
     group by r.id, r.title order by sum(e.hits) desc limit 5) t;

  select coalesce(jsonb_agg(t.x order by t.created desc), '[]'::jsonb) into v_anns from (
    select p.created_at as created,
           jsonb_build_object(
             'post_id', p.id, 'title', coalesce(p.content->>'title', p.caption), 'created_at', p.created_at,
             'unique_opens', (select count(distinct e.user_id) from community_events e
                               join community_members m on m.community_id = e.community_id and m.user_id = e.user_id and m.role = 'member'
                              where e.community_id = p_community and e.kind = 'announcement_open' and e.target_id = p.id),
             'total_opens', (select coalesce(sum(e.hits), 0) from community_events e
                               join community_members m on m.community_id = e.community_id and m.user_id = e.user_id and m.role = 'member'
                              where e.community_id = p_community and e.kind = 'announcement_open' and e.target_id = p.id)
           ) as x
      from posts p
     where p.community_id = p_community and p.subtype = 'announcement' and p.is_active and p.deleted_at is null
     order by p.created_at desc limit 5) t;

  select count(*), count(*) filter (where created_at >= v_since), count(*) filter (where resolved_at is not null),
         count(*) filter (where resolved_at is null
                            and not exists (select 1 from comments c where c.post_id = posts.id and c.deleted_at is null))
    into q_total, q_period, q_resolved, q_unanswered
    from posts where community_id = p_community and subtype = 'question' and is_active and deleted_at is null;

  select count(*), count(*) filter (where c.created_at >= v_since), count(distinct c.user_id) filter (where c.created_at >= v_since)
    into r_total, r_period, r_users
    from comments c join posts q on q.id = c.post_id
   where q.community_id = p_community and q.subtype = 'question' and q.is_active and q.deleted_at is null and c.deleted_at is null;

  select coalesce(jsonb_agg(t.x order by t.created desc), '[]'::jsonb), avg(t.pct) into v_polls, v_avg from (
    select p.created_at as created, s.pct,
           jsonb_build_object('post_id', p.id, 'question', p.content->>'question', 'voters', s.voters, 'participation', s.pct) as x
      from posts p
      cross join lateral (
        select count(distinct v.user_id)::int as voters,
               case when v_students > 0 then round(100.0 * count(distinct v.user_id) / v_students) end as pct
          from poll_votes v
          join community_members m on m.community_id = p_community and m.user_id = v.user_id and m.role = 'member'
         where v.post_id = p.id) s
     where p.community_id = p_community and p.subtype = 'poll' and p.is_active and p.deleted_at is null
     order by p.created_at desc limit 5) t;

  select min(created_at) into v_started from community_events where community_id = p_community;

  return jsonb_build_object(
    'period_days', v_days, 'students', v_students, 'staff', v_staff, 'active_students', v_active,
    'tracking_started', v_started,
    'material', jsonb_build_object('opens', v_opens, 'unique_users', v_open_users, 'series', v_series, 'top', v_top),
    'announcements', v_anns,
    'discussions', jsonb_build_object(
      'questions_total', q_total, 'questions_period', q_period, 'resolved', q_resolved, 'unanswered', q_unanswered,
      'responses_total', r_total, 'responses_period', r_period, 'responders_period', r_users),
    'polls', jsonb_build_object('items', v_polls, 'avg_participation', round(v_avg))
  );
end $$;

-- 9. Notification kinds (activity_record drops any kind that has no policy row) -----------------------------------------
insert into public.activity_policy (kind, merge, window_secs, max_life_secs, restore_secs, push_mode, push_cooldown_secs) values
  ('course_announcement',    false, 0,    0,     0, 'each', 0),
  ('course_question',        true,  3600, 86400, 0, 'item', 1800),
  ('course_material',        true,  3600, 21600, 0, 'item', 3600),
  ('course_material_update', false, 0,    0,     0, 'each', 0),
  ('course_event',           true,  1800, 21600, 0, 'item', 1800),
  ('course_event_change',    false, 0,    0,     0, 'each', 0),
  ('course_deadline',        false, 0,    0,     0, 'each', 0)
on conflict (kind) do nothing;

-- 10. Lock down -------------------------------------------------------------------------------------------------------------
do $$ declare t text; begin
  foreach t in array array['comment_media','desk_jobs','desk_events','desk_event_reminders','library_resource_versions'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on public.%I to service_role', t);
  end loop;
end $$;
grant usage, select on all sequences in schema public to service_role;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and (p.proname like 'desk\_%' or p.proname like 'library\_%' or p.proname = 'community_track'
                   or p.proname like 'trg\_desig\_%' or p.proname like 'trg\_library\_%') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
