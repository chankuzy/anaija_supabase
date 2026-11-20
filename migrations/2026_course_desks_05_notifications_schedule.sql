-- Course Desks · migration 05 · notification fan-out queue, answer grouping, schedule RPCs, reminder + job workers (pg_cron).
-- Requires migration 04. Replaces trg_activity_post and trg_activity_comment (same triggers, new bodies).
begin;

do $$ begin
  if to_regclass('public.desk_jobs') is null or to_regclass('public.desk_events') is null
     or to_regclass('public.desk_event_reminders') is null or to_regprocedure('public.desk_user_can(bigint,bigint,text)') is null
     or to_regprocedure('public.activity_record(bigint,bigint,text,text,text,text,bigint,bigint,bigint,jsonb,timestamptz,boolean,timestamptz)') is null then
    raise exception 'Course Desks 05 preflight failed: run migration 04 and the activity inbox migrations first';
  end if;
  if to_regnamespace('cron') is null then
    raise exception 'Course Desks 05 preflight failed: pg_cron is not installed';
  end if;
end $$;

-- 1. Notification kinds for discussions -------------------------------------------------------------
insert into public.activity_policy (kind, merge, window_secs, max_life_secs, restore_secs, push_mode, push_cooldown_secs) values
  ('course_answer', true, 21600, 86400, 0, 'item', 300),
  ('course_reply',  true, 3600,  21600, 0, 'item', 300)
on conflict (kind) do nothing;

-- 2. Followers must not receive captions of private community posts ------------------------------------------
create or replace function public.trg_activity_post() returns trigger
language plpgsql security definer set search_path = public as $$
declare r bigint; v_tk text;
begin
  begin
    if TG_OP = 'UPDATE' and OLD.is_active is true and OLD.deleted_at is null
       and (NEW.is_active is not true or NEW.deleted_at is not null) then
      perform activity_retract_content(NEW.id);
      return null;
    end if;

    if NEW.type in ('post', 'listing') and NEW.is_active is true and NEW.deleted_at is null
       and NEW.processing_status = 'ready' and NEW.community_id is null
       and (TG_OP = 'INSERT' or OLD.processing_status is distinct from 'ready') then
      v_tk := case when NEW.type = 'listing' then 'listing' else 'post' end;
      for r in select f.follower_id from follows f
                where f.following_id = NEW.user_id and f.notify_posts limit 500 loop
        perform activity_record(
          p_recipient => r, p_actor => NEW.user_id, p_kind => 'post_new',
          p_group_key => 'post_new:' || NEW.id || ':' || r,
          p_dedupe => 'post_new:' || NEW.id || ':' || r,
          p_target_kind => v_tk, p_target_id => NEW.id, p_content_id => NEW.id);
      end loop;
      if coalesce(NEW.visibility, 'public') = 'public' and NEW.caption is not null then
        for r in select activity_mention_ids(NEW.caption, NEW.user_id) loop
          perform activity_record(
            p_recipient => r, p_actor => NEW.user_id, p_kind => 'mention',
            p_group_key => 'mention:post:' || NEW.id || ':' || r,
            p_dedupe => 'mention:post:' || NEW.id || ':' || r,
            p_target_kind => v_tk, p_target_id => NEW.id, p_content_id => NEW.id,
            p_payload => jsonb_build_object('where', 'post', 'preview', left(NEW.caption, 160)));
        end loop;
      end if;
    end if;
  exception when others then
    perform activity_log_error('trg_activity_post', sqlerrm, jsonb_build_object('op', TG_OP));
  end;
  return null;
end $$;

-- 3. Comment trigger: desk questions get grouped answer/reply items; community posts notify members only ----------
create or replace function public.trg_activity_comment() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  p record; c record; par bigint; v_tk text; v_ids bigint[] := '{}'; m bigint;
  v_q boolean := false; v_desk boolean := false; v_pay jsonb; v_staff boolean;
begin
  begin
    if TG_OP = 'INSERT' then
      if NEW.deleted_at is not null then return null; end if;
      select user_id, type, visibility, is_active, community_id, subtype, caption, content into p from posts where id = NEW.post_id;
      if p.user_id is null or p.is_active is not true then return null; end if;
      v_tk := case when p.type = 'listing' then 'listing' else 'post' end;

      v_pay := jsonb_build_object('preview', left(NEW.body, 160));
      if p.community_id is not null then
        select kind, name, slug into c from communities where id = p.community_id;
        v_desk := (c.kind = 'course_desk');
        v_q := v_desk and p.subtype = 'question';
        v_pay := v_pay || jsonb_build_object('community', c.name, 'slug', c.slug,
                   'title', left(coalesce(p.content->>'title', p.caption, ''), 120));
        if v_q then
          v_staff := desk_user_can(p.community_id, NEW.user_id, 'coordinate');
          v_pay := v_pay || jsonb_build_object('by_staff', coalesce(v_staff, false), 'resolved', p.content ? 'resolved_at');
        end if;
      end if;

      if NEW.parent_id is not null then
        select user_id into par from comments where id = NEW.parent_id;
        if par is not null and par <> NEW.user_id
           and (p.community_id is null or exists (select 1 from community_members where community_id = p.community_id and user_id = par)) then
          perform activity_record(
            p_recipient => par, p_actor => NEW.user_id,
            p_kind => case when v_q then 'course_reply' else 'reply' end,
            p_group_key => case when v_q then 'course_reply:' || NEW.parent_id else 'reply:' || NEW.parent_id || ':' || NEW.user_id end,
            p_dedupe => 'reply:' || NEW.id || ':' || par,
            p_target_kind => 'comment', p_target_id => NEW.parent_id, p_content_id => NEW.post_id,
            p_comment_id => NEW.id, p_payload => v_pay);
          v_ids := v_ids || par;
        end if;
      end if;

      if p.user_id <> NEW.user_id and not (p.user_id = any (v_ids))
         and (p.community_id is null or exists (select 1 from community_members where community_id = p.community_id and user_id = p.user_id)) then
        perform activity_record(
          p_recipient => p.user_id, p_actor => NEW.user_id,
          p_kind => case when v_q then 'course_answer' else 'comment' end,
          p_group_key => case when v_q then 'course_answer:' || NEW.post_id else 'comment:' || NEW.post_id || ':' || NEW.user_id end,
          p_dedupe => 'comment:' || NEW.id || ':' || p.user_id,
          p_target_kind => v_tk, p_target_id => NEW.post_id, p_content_id => NEW.post_id,
          p_comment_id => NEW.id, p_payload => v_pay);
        v_ids := v_ids || p.user_id;
      end if;

      if coalesce(p.visibility, 'public') = 'public' or v_desk then
        for m in select activity_mention_ids(NEW.body, NEW.user_id) loop
          if not (m = any (v_ids))
             and (p.community_id is null or exists (select 1 from community_members where community_id = p.community_id and user_id = m)) then
            perform activity_record(
              p_recipient => m, p_actor => NEW.user_id, p_kind => 'mention',
              p_group_key => 'mention:comment:' || NEW.id || ':' || m,
              p_dedupe => 'mention:comment:' || NEW.id || ':' || m,
              p_target_kind => 'comment', p_target_id => NEW.id, p_content_id => NEW.post_id,
              p_comment_id => NEW.id,
              p_payload => jsonb_build_object('where', 'comment', 'preview', left(NEW.body, 160)));
          end if;
        end loop;
      end if;
    elsif TG_OP = 'UPDATE' then
      if NEW.deleted_at is not null and OLD.deleted_at is null then
        perform activity_retract_comment(NEW.id);
      end if;
    elsif TG_OP = 'DELETE' then
      perform activity_retract_comment(OLD.id);
    end if;
  exception when others then
    perform activity_log_error('trg_activity_comment', sqlerrm, jsonb_build_object('op', TG_OP));
  end;
  return null;
end $$;

-- 4. Enqueue triggers: the queue row is written in the same transaction as the thing that caused it ---------------------
create or replace function public.trg_desk_post_jobs() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    if NEW.community_id is not null and NEW.subtype in ('announcement', 'question') and NEW.is_active
       and exists (select 1 from communities where id = NEW.community_id and kind = 'course_desk') then
      insert into desk_jobs (community_id, kind, actor_id, ref_id, payload, dedupe_key)
      values (NEW.community_id, NEW.subtype, NEW.user_id, NEW.id,
              jsonb_build_object('title', left(coalesce(NEW.content->>'title', NEW.caption, ''), 140),
                                 'important', coalesce(NEW.content->>'priority', 'normal') = 'important'),
              NEW.subtype || ':' || NEW.id)
      on conflict (dedupe_key) do nothing;
    end if;
  exception when others then
    perform activity_log_error('trg_desk_post_jobs', sqlerrm, jsonb_build_object('post', NEW.id));
  end;
  return null;
end $$;
drop trigger if exists desk_post_jobs on public.posts;
create trigger desk_post_jobs after insert on public.posts
  for each row when (NEW.community_id is not null) execute function public.trg_desk_post_jobs();

create or replace function public.trg_desk_material_job() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  begin
    if exists (select 1 from communities where id = NEW.community_id and kind = 'course_desk') then
      insert into desk_jobs (community_id, kind, actor_id, ref_id, payload, dedupe_key)
      values (NEW.community_id, 'material', NEW.uploader_id, NEW.id, jsonb_build_object('title', NEW.title, 'doc_type', NEW.doc_type),
              'material:' || NEW.id)
      on conflict (dedupe_key) do nothing;
    end if;
  exception when others then
    perform activity_log_error('trg_desk_material_job', sqlerrm, jsonb_build_object('resource', NEW.id));
  end;
  return null;
end $$;
drop trigger if exists desk_material_job on public.library_resources;
create trigger desk_material_job after insert on public.library_resources
  for each row execute function public.trg_desk_material_job();

-- 5. Job worker: one batch of up to 150 recipients per call. Safe to retry: dedupe keys make every send idempotent. -------
create or replace function public.desk_job_batch(p_job bigint) returns int
language plpgsql security definer set search_path = public as $$
declare
  j desk_jobs%rowtype; c record; r record; ev desk_events%rowtype;
  v_n int := 0; v_last bigint; v_live boolean := true;
  k_batch constant int := 150;
begin
  select * into j from desk_jobs where id = p_job and status = 'pending' and run_after <= now() for update skip locked;
  if not found then return 0; end if;
  begin
    select id, name, slug, kind, is_active, status into c from communities where id = j.community_id;
    if not found or c.kind <> 'course_desk' or c.is_active is not true or c.status <> 'active' then
      v_live := false;
    elsif j.kind in ('announcement', 'question') then
      v_live := exists (select 1 from posts where id = j.ref_id and is_active and deleted_at is null);
    elsif j.kind in ('material', 'material_update') then
      v_live := exists (select 1 from library_resources where id = j.ref_id and is_active);
    elsif j.kind in ('event_new', 'event_change', 'reminder') then
      select * into ev from desk_events where id = j.ref_id;
      if not found then v_live := false;
      elsif j.kind = 'event_new' then v_live := ev.status = 'scheduled' and ev.starts_at > now();
      elsif j.kind = 'reminder' then
        v_live := ev.status = 'scheduled' and ev.starts_at > now()
                  and ev.starts_at = (j.payload->>'starts_at')::timestamptz;
      end if;
    end if;

    if not v_live then
      update desk_jobs set status = 'skipped', done_at = now() where id = j.id;
      return 0;
    end if;

    for r in
      select m.user_id from community_members m
       where m.community_id = j.community_id and m.user_id > j.cursor_user and m.user_id <> coalesce(j.actor_id, 0)
         and case j.kind
               when 'question' then (m.role in ('owner','admin','moderator') or m.discussion_notify
                    or exists (select 1 from community_designations d where d.community_id = m.community_id and d.user_id = m.user_id
                                  and d.revoked_at is null and d.kind in ('lecturer','course_assistant')))
               when 'event_change' then true
               when 'reminder' then true
               else m.announce_notify end
       order by m.user_id limit k_batch
    loop
      if j.kind = 'announcement' then
        perform activity_record(p_recipient => r.user_id, p_actor => j.actor_id, p_kind => 'course_announcement',
          p_group_key => 'course_announcement:' || j.ref_id || ':' || r.user_id,
          p_dedupe => 'course_announcement:' || j.ref_id || ':' || r.user_id,
          p_target_kind => 'community', p_target_id => c.id, p_content_id => j.ref_id,
          p_payload => jsonb_build_object('community', c.name, 'slug', c.slug, 'post_id', j.ref_id,
                                          'title', j.payload->>'title', 'important', coalesce((j.payload->>'important')::boolean, false)));
      elsif j.kind = 'question' then
        perform activity_record(p_recipient => r.user_id, p_actor => j.actor_id, p_kind => 'course_question',
          p_group_key => 'course_question:' || c.id,
          p_dedupe => 'course_question:' || j.ref_id || ':' || r.user_id,
          p_target_kind => 'community', p_target_id => c.id, p_content_id => j.ref_id,
          p_payload => jsonb_build_object('community', c.name, 'slug', c.slug, 'post_id', j.ref_id, 'title', j.payload->>'title'));
      elsif j.kind = 'material' then
        perform activity_record(p_recipient => r.user_id, p_actor => j.actor_id, p_kind => 'course_material',
          p_group_key => 'course_material:' || c.id,
          p_dedupe => 'course_material:' || j.ref_id || ':' || r.user_id,
          p_target_kind => 'community', p_target_id => c.id,
          p_payload => jsonb_build_object('community', c.name, 'slug', c.slug, 'resource_id', j.ref_id, 'title', j.payload->>'title'));
      elsif j.kind = 'material_update' then
        perform activity_record(p_recipient => r.user_id, p_actor => j.actor_id, p_kind => 'course_material_update',
          p_group_key => 'course_material_update:' || j.ref_id || ':' || (j.payload->>'version') || ':' || r.user_id,
          p_dedupe => 'course_material_update:' || j.ref_id || ':' || (j.payload->>'version') || ':' || r.user_id,
          p_target_kind => 'community', p_target_id => c.id,
          p_payload => jsonb_build_object('community', c.name, 'slug', c.slug, 'resource_id', j.ref_id,
                                          'title', j.payload->>'title', 'version', (j.payload->>'version')::int));
      elsif j.kind = 'event_new' then
        perform activity_record(p_recipient => r.user_id, p_actor => j.actor_id, p_kind => 'course_event',
          p_group_key => 'course_event:' || c.id,
          p_dedupe => 'course_event:' || j.ref_id || ':' || r.user_id,
          p_target_kind => 'community', p_target_id => c.id,
          p_payload => jsonb_build_object('community', c.name, 'slug', c.slug, 'event_id', j.ref_id,
                                          'title', j.payload->>'title', 'event_kind', j.payload->>'event_kind',
                                          'starts_at', j.payload->>'starts_at', 'venue', j.payload->>'venue'));
      elsif j.kind = 'event_change' then
        perform activity_record(p_recipient => r.user_id, p_actor => j.actor_id, p_kind => 'course_event_change',
          p_group_key => 'course_event_change:' || j.dedupe_key || ':' || r.user_id,
          p_dedupe => 'course_event_change:' || j.dedupe_key || ':' || r.user_id,
          p_target_kind => 'community', p_target_id => c.id,
          p_payload => jsonb_build_object('community', c.name, 'slug', c.slug, 'event_id', j.ref_id,
                                          'title', j.payload->>'title', 'event_kind', j.payload->>'event_kind', 'change', j.payload->>'change',
                                          'starts_at', j.payload->>'starts_at', 'previous_starts_at', j.payload->>'previous_starts_at',
                                          'venue', j.payload->>'venue', 'reason', j.payload->>'reason'));
      elsif j.kind = 'reminder' then
        perform activity_record(p_recipient => r.user_id, p_actor => null, p_kind => 'course_deadline',
          p_group_key => 'course_deadline:' || j.dedupe_key || ':' || r.user_id,
          p_dedupe => 'course_deadline:' || j.dedupe_key || ':' || r.user_id,
          p_target_kind => 'community', p_target_id => c.id,
          p_payload => jsonb_build_object('community', c.name, 'slug', c.slug, 'event_id', j.ref_id,
                                          'title', j.payload->>'title', 'event_kind', j.payload->>'event_kind',
                                          'starts_at', j.payload->>'starts_at', 'offset', (j.payload->>'offset')::int,
                                          'venue', j.payload->>'venue'));
      end if;
      v_n := v_n + 1;
      v_last := r.user_id;
    end loop;

    update desk_jobs
       set cursor_user = coalesce(v_last, cursor_user), recipients = recipients + v_n,
           status = case when v_n < k_batch then 'done' else 'pending' end,
           done_at = case when v_n < k_batch then now() else null end
     where id = j.id;
    return v_n;
  exception when others then
    update desk_jobs
       set attempts = attempts + 1, last_error = left(sqlerrm, 300),
           status = case when attempts + 1 >= 5 then 'failed' else 'pending' end,
           run_after = now() + make_interval(mins => least(30, 2 * (attempts + 1)))
     where id = p_job;
    return 0;
  end;
end $$;

create or replace function public.desk_jobs_tick() returns int
language plpgsql security definer set search_path = public as $$
declare j record; v_n int; v_batches int := 0; v_total int := 0;
begin
  for j in select id from desk_jobs where status = 'pending' and run_after <= now() order by id limit 20 loop
    loop
      exit when v_batches >= 4;
      v_n := desk_job_batch(j.id);
      v_batches := v_batches + 1;
      v_total := v_total + v_n;
      exit when v_n < 150;
    end loop;
    exit when v_batches >= 4;
  end loop;
  return v_total;
end $$;

-- Reminders: due rows become jobs exactly once (queued_at + the job's dedupe key). A passed or cancelled event is skipped.
create or replace function public.desk_reminders_tick() returns int
language plpgsql security definer set search_path = public as $$
declare r record; v_n int := 0;
begin
  for r in
    select rm.id, rm.event_id, rm.offset_minutes, e.community_id, e.title, e.kind, e.starts_at, e.venue, e.status
      from desk_event_reminders rm join desk_events e on e.id = rm.event_id
     where rm.queued_at is null and rm.fire_at <= now()
     order by rm.fire_at limit 200
       for update of rm skip locked
  loop
    if r.status = 'scheduled' and r.starts_at > now() then
      insert into desk_jobs (community_id, kind, actor_id, ref_id, payload, dedupe_key)
      values (r.community_id, 'reminder', null, r.event_id,
              jsonb_build_object('title', r.title, 'event_kind', r.kind, 'starts_at', r.starts_at, 'offset', r.offset_minutes, 'venue', r.venue),
              'reminder:' || r.event_id || ':' || r.offset_minutes || ':' || extract(epoch from r.starts_at)::bigint)
      on conflict (dedupe_key) do nothing;
      v_n := v_n + 1;
    end if;
    update desk_event_reminders set queued_at = now() where id = r.id;
  end loop;
  return v_n;
end $$;

create or replace function public.desk_jobs_purge() returns void language sql security definer set search_path = public as $$
  delete from desk_jobs where status in ('done','skipped','failed') and created_at < now() - interval '30 days';
  delete from desk_event_reminders where queued_at is not null and queued_at < now() - interval '30 days';
$$;

-- 6. Schedule RPCs (permission, concurrency, reminders and notification job in one transaction) ----------------------------
create or replace function public.desk_event_create(p_community bigint, p_actor bigint, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_id bigint; v_starts timestamptz; v_offs int[]; o int; ev desk_events%rowtype;
begin
  if not exists (select 1 from communities where id = p_community and kind = 'course_desk' and is_active and status = 'active') then
    return jsonb_build_object('result', 'not_a_desk');
  end if;
  if not desk_user_can(p_community, p_actor, 'schedule') then return jsonb_build_object('result', 'forbidden'); end if;
  if (select count(*) from desk_events where community_id = p_community and status = 'scheduled' and starts_at > now() - interval '30 days') >= 300 then
    return jsonb_build_object('result', 'limit');
  end if;
  v_starts := (p->>'starts_at')::timestamptz;
  if v_starts < now() - interval '5 minutes' then return jsonb_build_object('result', 'in_the_past'); end if;
  v_offs := coalesce(array(select distinct t.x::int from jsonb_array_elements_text(coalesce(p->'remind_minutes', '[]'::jsonb)) as t(x) order by 1), '{}');
  if exists (select 1 from unnest(v_offs) y where y <> all (array[60, 180, 1440, 4320])) then
    return jsonb_build_object('result', 'bad_reminder');
  end if;

  insert into desk_events (community_id, kind, title, description, starts_at, ends_at, venue, meeting_url, remind_minutes, created_by, updated_by)
  values (p_community, p->>'kind', btrim(p->>'title'), nullif(btrim(coalesce(p->>'description', '')), ''), v_starts,
          nullif(p->>'ends_at', '')::timestamptz, nullif(btrim(coalesce(p->>'venue', '')), ''),
          nullif(btrim(coalesce(p->>'meeting_url', '')), ''), v_offs, p_actor, p_actor)
  returning * into ev;

  foreach o in array v_offs loop
    if v_starts - make_interval(mins => o) > now() then
      insert into desk_event_reminders (event_id, offset_minutes, fire_at)
      values (ev.id, o, v_starts - make_interval(mins => o)) on conflict do nothing;
    end if;
  end loop;

  insert into desk_jobs (community_id, kind, actor_id, ref_id, payload, dedupe_key)
  values (p_community, 'event_new', p_actor, ev.id,
          jsonb_build_object('title', ev.title, 'event_kind', ev.kind, 'starts_at', ev.starts_at, 'venue', ev.venue), 'event_new:' || ev.id)
  on conflict (dedupe_key) do nothing;

  insert into community_mod_log (community_id, actor_id, action, target_kind, target_id)
  values (p_community, p_actor, 'create_event', 'event', ev.id);
  return jsonb_build_object('result', 'ok', 'id', ev.id);
end $$;

create or replace function public.desk_event_update(p_event bigint, p_actor bigint, p jsonb, p_expected_version int default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  e desk_events%rowtype; o int; v_offs int[]; v_starts timestamptz; v_ends timestamptz; v_title text; v_kind text;
  v_desc text; v_venue text; v_url text; v_move boolean; v_place boolean; v_any boolean; v_changed text;
begin
  select * into e from desk_events where id = p_event for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if not desk_user_can(e.community_id, p_actor, 'schedule') then return jsonb_build_object('result', 'forbidden'); end if;
  if e.status = 'cancelled' then return jsonb_build_object('result', 'cancelled'); end if;
  if p_expected_version is not null and p_expected_version <> e.version then
    return jsonb_build_object('result', 'conflict', 'version', e.version);
  end if;

  v_kind   := case when p ? 'kind' then p->>'kind' else e.kind end;
  v_title  := case when p ? 'title' then btrim(p->>'title') else e.title end;
  v_desc   := case when p ? 'description' then nullif(btrim(coalesce(p->>'description', '')), '') else e.description end;
  v_starts := case when p ? 'starts_at' then (p->>'starts_at')::timestamptz else e.starts_at end;
  v_ends   := case when p ? 'ends_at' then nullif(p->>'ends_at', '')::timestamptz else e.ends_at end;
  v_venue  := case when p ? 'venue' then nullif(btrim(coalesce(p->>'venue', '')), '') else e.venue end;
  v_url    := case when p ? 'meeting_url' then nullif(btrim(coalesce(p->>'meeting_url', '')), '') else e.meeting_url end;
  v_offs   := case when p ? 'remind_minutes'
                   then coalesce(array(select distinct t.x::int from jsonb_array_elements_text(coalesce(p->'remind_minutes', '[]'::jsonb)) as t(x) order by 1), '{}')
                   else e.remind_minutes end;
  if exists (select 1 from unnest(v_offs) y where y <> all (array[60, 180, 1440, 4320])) then
    return jsonb_build_object('result', 'bad_reminder');
  end if;

  v_move  := v_starts is distinct from e.starts_at;
  v_place := v_venue is distinct from e.venue or v_url is distinct from e.meeting_url;
  v_any   := v_move or v_place or v_kind is distinct from e.kind or v_title is distinct from e.title
             or v_desc is distinct from e.description or v_ends is distinct from e.ends_at or v_offs is distinct from e.remind_minutes;
  if not v_any then return jsonb_build_object('result', 'no_change', 'version', e.version); end if;
  if v_move and v_starts < now() - interval '5 minutes' then return jsonb_build_object('result', 'in_the_past'); end if;

  v_changed := case when v_move then 'rescheduled' else 'updated' end;
  update desk_events set
      kind = v_kind, title = v_title, description = v_desc, starts_at = v_starts, ends_at = v_ends, venue = v_venue, meeting_url = v_url,
      remind_minutes = v_offs, version = e.version + 1, updated_by = p_actor, updated_at = now(), changed_at = now(),
      change_kind = v_changed, previous_starts_at = case when v_move then e.starts_at else e.previous_starts_at end
    where id = e.id;

  delete from desk_event_reminders where event_id = e.id and queued_at is null;
  foreach o in array v_offs loop
    if v_starts - make_interval(mins => o) > now() then
      insert into desk_event_reminders (event_id, offset_minutes, fire_at)
      values (e.id, o, v_starts - make_interval(mins => o)) on conflict do nothing;
    end if;
  end loop;

  if (v_move or v_place) and e.starts_at > now() then
    insert into desk_jobs (community_id, kind, actor_id, ref_id, payload, dedupe_key)
    values (e.community_id, 'event_change', p_actor, e.id,
            jsonb_build_object('title', v_title, 'event_kind', v_kind, 'change', case when v_move then 'rescheduled' else 'updated' end,
                               'starts_at', v_starts, 'previous_starts_at', e.starts_at, 'venue', v_venue),
            'event_change:' || e.id || ':' || (e.version + 1))
    on conflict (dedupe_key) do nothing;
  end if;

  insert into community_mod_log (community_id, actor_id, action, target_kind, target_id, note)
  values (e.community_id, p_actor, 'update_event', 'event', e.id, v_changed);
  return jsonb_build_object('result', 'ok', 'version', e.version + 1);
end $$;

create or replace function public.desk_event_cancel(p_event bigint, p_actor bigint, p_reason text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare e desk_events%rowtype;
begin
  select * into e from desk_events where id = p_event for update;
  if not found then return jsonb_build_object('result', 'not_found'); end if;
  if not desk_user_can(e.community_id, p_actor, 'schedule') then return jsonb_build_object('result', 'forbidden'); end if;
  if e.status = 'cancelled' then return jsonb_build_object('result', 'already_cancelled'); end if;

  update desk_events set status = 'cancelled', cancelled_at = now(), cancelled_by = p_actor,
         cancel_reason = nullif(left(btrim(coalesce(p_reason, '')), 200), ''), version = e.version + 1,
         updated_by = p_actor, updated_at = now(), changed_at = now(), change_kind = null
   where id = e.id;
  delete from desk_event_reminders where event_id = e.id and queued_at is null;

  if e.starts_at > now() then
    insert into desk_jobs (community_id, kind, actor_id, ref_id, payload, dedupe_key)
    values (e.community_id, 'event_change', p_actor, e.id,
            jsonb_build_object('title', e.title, 'event_kind', e.kind, 'change', 'cancelled', 'starts_at', e.starts_at,
                               'venue', e.venue, 'reason', nullif(left(btrim(coalesce(p_reason, '')), 200), '')),
            'event_cancel:' || e.id)
    on conflict (dedupe_key) do nothing;
  end if;
  insert into community_mod_log (community_id, actor_id, action, target_kind, target_id)
  values (e.community_id, p_actor, 'cancel_event', 'event', e.id);
  return jsonb_build_object('result', 'ok');
end $$;

-- 7. Schedule the workers (every minute; idempotent by name) ------------------------------------------------------------
select cron.schedule('desk-jobs', '* * * * *', $cron$ select public.desk_reminders_tick(); select public.desk_jobs_tick(); $cron$);
select cron.schedule('desk-jobs-purge', '23 3 * * *', $cron$ select public.desk_jobs_purge(); $cron$);

-- 8. Lock down ------------------------------------------------------------------------------------------------------------
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and (p.proname like 'desk\_%' or p.proname like 'trg\_desk\_%' or p.proname in ('trg_activity_post', 'trg_activity_comment')) loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
