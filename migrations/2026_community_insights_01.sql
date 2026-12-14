-- Anaija Community Insights · migration 01
-- Tracking kinds for community and post opens, indexes, and read-only insight RPCs.
-- Every figure is counted from real rows. Window: rolling 30 days vs the 30 days before.
begin;

do $$ begin
  if to_regclass('public.community_events') is null
     or to_regprocedure('public.community_track(bigint,bigint,text,bigint,bigint,jsonb)') is null
     or to_regclass('public.content_reports') is null or to_regclass('public.poll_votes') is null then
    raise exception 'Community Insights preflight failed: run the communities and Course Desks migrations first';
  end if;
end $$;

-- 1. tracking kinds ---------------------------------------------------------------------------
do $$ declare c record; begin
  for c in select conname from pg_constraint
            where conrelid = 'public.community_events'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) ilike '%material_open%' loop
    execute format('alter table public.community_events drop constraint %I', c.conname);
  end loop;
  alter table public.community_events add constraint community_events_kind_chk
    check (kind in ('join','material_open','first_action','desk_open','announcement_open','community_open','post_open'));
end $$;

-- 2. indexes ------------------------------------------------------------------------------------
create index if not exists community_events_post_open_idx
  on public.community_events (target_id, user_id) where kind = 'post_open';
create index if not exists posts_community_recent_idx
  on public.posts (community_id, created_at desc)
  where community_id is not null and is_active and deleted_at is null;
create index if not exists messages_conversation_created_idx
  on public.messages (conversation_id, created_at desc);
create index if not exists community_members_joined_idx
  on public.community_members (community_id, joined_at desc);

-- 3. per-post stats: members only, never the leader, never the author -------------------------------
create or replace function public.community_post_stats(p_post bigint, p_community bigint, p_author bigint)
returns table (interactions int, interactors int)
language sql stable security definer set search_path = public as $$
  with i as (
    select l.user_id as uid from post_likes l where l.post_id = p_post
    union all
    select c.user_id from comments c where c.post_id = p_post and c.deleted_at is null
    union all
    select distinct v.user_id from poll_votes v where v.post_id = p_post
    union all
    select b.user_id from bookmarks b where b.post_id = p_post
  )
  select count(*)::int, count(distinct i.uid)::int
    from i
    join community_members m on m.community_id = p_community and m.user_id = i.uid and m.role <> 'owner'
   where i.uid <> p_author
$$;

-- 4. the overview ------------------------------------------------------------------------------------
create or replace function public.community_insights(p_community bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  v_now timestamptz := now();
  v_cur timestamptz := now() - interval '30 days';
  v_prev timestamptz := now() - interval '60 days';
  v_from timestamptz := now() - interval '84 days';
  v_conv bigint; v_created timestamptz;
  v_total int; v_base int; v_new_cur int; v_new_prev int;
  v_act jsonb; v_joins jsonb; v_content jsonb; v_disc jsonb; v_poll jsonb;
  v_res jsonb; v_types jsonb; v_health jsonb; v_track jsonb;
begin
  select chat_conversation_id, created_at into v_conv, v_created from communities where id = p_community;
  if not found then return null; end if;

  -- "base" = everyone except the Community Leader, whose own activity never counts as member activity
  select count(*)::int,
         (count(*) filter (where role <> 'owner'))::int,
         (count(*) filter (where role <> 'owner' and joined_at >= v_cur))::int,
         (count(*) filter (where role <> 'owner' and joined_at >= v_prev and joined_at < v_cur))::int
    into v_total, v_base, v_new_cur, v_new_prev
    from community_members where community_id = p_community;

  -- meaningful activity: a post, a comment, a poll vote or a chat message. Likes and app opens do not count.
  with mem as (
    select user_id from community_members where community_id = p_community and role <> 'owner'
  ), act as (
    select p.user_id, p.created_at::timestamptz as ts, 'posts'::text as k
      from posts p
     where p.community_id = p_community and p.is_active and p.deleted_at is null and p.created_at >= v_from
    union all
    select c.user_id, c.created_at::timestamptz, 'comments'
      from comments c join posts p on p.id = c.post_id
     where p.community_id = p_community and c.deleted_at is null and c.created_at >= v_from
    union all
    select v.user_id, v.created_at, 'votes'
      from poll_votes v join posts p on p.id = v.post_id
     where p.community_id = p_community and v.created_at >= v_from
    union all
    select m.sender_id, m.created_at::timestamptz, 'chat'
      from messages m
     where v_conv is not null and m.conversation_id = v_conv and m.deleted_at is null
       and m.type <> 'system' and m.created_at >= v_from
  ), actm as (
    select a.user_id, a.ts from act a join mem on mem.user_id = a.user_id
  ), u as (
    select user_id, bool_or(ts >= v_cur) as in_cur, bool_or(ts >= v_prev and ts < v_cur) as in_prev
      from actm group by user_id
  ), wk as (
    select floor(extract(epoch from (v_now - ts)) / 604800)::int as b,
           count(distinct user_id)::int as n, count(*)::int as acts
      from actm group by 1
  ), tot as (
    select count(*) filter (where ts >= v_cur)::int as cur,
           count(*) filter (where ts >= v_prev and ts < v_cur)::int as prev,
           count(*) filter (where ts >= v_cur and k = 'posts')::int as posts,
           count(*) filter (where ts >= v_cur and k = 'comments')::int as comments,
           count(*) filter (where ts >= v_cur and k = 'votes')::int as votes,
           count(*) filter (where ts >= v_cur and k = 'chat')::int as chat
      from act
  )
  select jsonb_build_object(
    'active',        (select count(*) from u where in_cur),
    'prev_active',   (select count(*) from u where in_prev),
    'returning',     (select count(*) from u where in_cur and in_prev),
    'newly_active',  (select count(*) from u where in_cur and not in_prev),
    'contributions', (select cur from tot),
    'contributions_prev', (select prev from tot),
    'by_kind', (select jsonb_build_object('posts', posts, 'comments', comments, 'votes', votes, 'chat', chat) from tot),
    'weeks', (select coalesce(jsonb_agg(jsonb_build_object('w', g, 'active', coalesce(wk.n, 0), 'acts', coalesce(wk.acts, 0)) order by g desc), '[]'::jsonb)
                from generate_series(0, 11) g left join wk on wk.b = g)
  ) into v_act;

  select coalesce(jsonb_agg(jsonb_build_object('w', g, 'joined', coalesce(j.n, 0)) order by g desc), '[]'::jsonb)
    into v_joins
    from generate_series(0, 11) g
    left join (
      select floor(extract(epoch from (v_now - m.joined_at)) / 604800)::int as b, count(*)::int as n
        from community_members m
       where m.community_id = p_community and m.role <> 'owner' and m.joined_at >= v_from
       group by 1) j on j.b = g;

  select jsonb_build_object(
    'total',         count(*) filter (where created_at >= v_cur),
    'total_prev',    count(*) filter (where created_at >= v_prev and created_at < v_cur),
    'announcements', count(*) filter (where created_at >= v_cur and subtype = 'announcement'),
    'polls',         count(*) filter (where created_at >= v_cur and subtype = 'poll'),
    'documents',     count(*) filter (where created_at >= v_cur and subtype = 'document'),
    'articles',      count(*) filter (where created_at >= v_cur and subtype = 'article'),
    'questions',     count(*) filter (where created_at >= v_cur and subtype = 'question'),
    'posts',         count(*) filter (where created_at >= v_cur and (subtype is null or subtype not in ('announcement','poll','document','article','question')))
  ) into v_content
    from posts
   where community_id = p_community and is_active and deleted_at is null and community_feed and created_at >= v_prev;

  select jsonb_build_object(
    'comments',    count(*) filter (where c.created_at >= v_cur and c.parent_id is null),
    'replies',     count(*) filter (where c.created_at >= v_cur and c.parent_id is not null),
    'discussions', count(distinct c.post_id) filter (where c.created_at >= v_cur),
    'total_prev',  count(*) filter (where c.created_at >= v_prev and c.created_at < v_cur)
  ) into v_disc
    from comments c join posts p on p.id = c.post_id
   where p.community_id = p_community and c.deleted_at is null and c.created_at >= v_prev;

  select jsonb_build_object(
    'voters',      count(distinct v.user_id) filter (where v.created_at >= v_cur),
    'voters_prev', count(distinct v.user_id) filter (where v.created_at >= v_prev and v.created_at < v_cur),
    'published',   (select count(*) from posts where community_id = p_community and subtype = 'poll'
                      and is_active and deleted_at is null and created_at >= v_cur)
  ) into v_poll
    from poll_votes v
    join posts p on p.id = v.post_id
    join community_members m on m.community_id = p_community and m.user_id = v.user_id and m.role <> 'owner'
   where p.community_id = p_community and v.created_at >= v_prev;

  select jsonb_build_object(
    'added', (select count(*) from library_resources where community_id = p_community and is_active and created_at >= v_cur),
    'interactions',
      (select count(*) from post_likes l join posts p on p.id = l.post_id
        where p.community_id = p_community and p.subtype = 'document' and l.created_at >= v_cur)
    + (select count(*) from bookmarks b join posts p on p.id = b.post_id
        where p.community_id = p_community and p.subtype = 'document' and b.created_at >= v_cur)
  ) into v_res;

  -- what drives engagement: members who responded, per kind of post (latest 300 posts of the window)
  select coalesce(jsonb_agg(jsonb_build_object('type', t.type, 'posts', t.n, 'interactors', t.x)), '[]'::jsonb)
    into v_types
    from (
      select p.subtype as type, count(*)::int as n, coalesce(sum(s.interactors), 0)::int as x
        from (select id, user_id,
                     case when subtype in ('announcement','poll','document','article','question') then subtype else 'post' end as subtype
                from posts
               where community_id = p_community and is_active and deleted_at is null and community_feed and created_at >= v_cur
               order by id desc limit 300) p
       cross join lateral community_post_stats(p.id, p_community, p.user_id) s
       group by 1) t;

  select jsonb_build_object(
    'open_reports', (count(*) filter (where status = 'open'))::int,
    'reports_cur',  (count(*) filter (where created_at >= v_cur))::int
  ) into v_health from content_reports where community_id = p_community;

  -- reach tracking only covers activity since tracking began
  select jsonb_build_object(
    'since', min(e.created_at),
    'visitors', count(distinct e.user_id) filter (where e.kind = 'community_open' and e.day >= v_cur::date),
    'visitors_prev', count(distinct e.user_id) filter (where e.kind = 'community_open' and e.day >= v_prev::date and e.day < v_cur::date)
  ) into v_track
    from community_events e
    join community_members m on m.community_id = e.community_id and m.user_id = e.user_id and m.role <> 'owner'
   where e.community_id = p_community and e.kind in ('community_open', 'post_open');

  return jsonb_build_object(
    'window_days', 30, 'generated_at', v_now, 'community_created_at', v_created,
    'history_complete', v_created <= v_prev,
    'members', v_total, 'base_members', v_base, 'new_members', v_new_cur, 'new_members_prev', v_new_prev,
    'activity', v_act, 'joins_weekly', v_joins, 'content', v_content, 'discussion', v_disc, 'polls', v_poll,
    'resources', v_res, 'by_type', v_types, 'health', v_health, 'tracking', v_track
  );
end $$;

-- 5. content performance (bounded: latest 150 posts, ranked, paged) ----------------------------------------
create or replace function public.community_insights_content(
  p_community bigint, p_sort text default 'top', p_type text default null, p_limit int default 20, p_offset int default 0
) returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_base int; v_track timestamptz;
  v_lim int := least(greatest(coalesce(p_limit, 20), 1), 30);
  v_off int := least(greatest(coalesce(p_offset, 0), 0), 120);
  r jsonb;
begin
  select count(*)::int into v_base from community_members where community_id = p_community and role <> 'owner';
  select min(created_at) into v_track from community_events where community_id = p_community and kind = 'post_open';

  with cand as (
    select * from (
      select p.id, p.user_id, p.created_at::timestamptz as created_at, p.community_pinned_at,
             case when p.subtype in ('announcement','poll','document','article','question') then p.subtype else 'post' end as type,
             left(coalesce(nullif(p.content->>'title', ''), nullif(p.content->>'question', ''), nullif(p.caption, ''), ''), 140) as preview
        from posts p
       where p.community_id = p_community and p.is_active and p.deleted_at is null and p.community_feed
    ) x
    where p_type is null or x.type = p_type
    order by x.id desc limit 150
  ), scored as (
    select c.*, s.interactions, s.interactors,
           (select count(distinct e.user_id)::int from community_events e
              join community_members m on m.community_id = e.community_id and m.user_id = e.user_id and m.role <> 'owner'
             where e.community_id = p_community and e.kind = 'post_open' and e.target_id = c.id and e.user_id <> c.user_id) as viewers,
           u.name as author_name, u.username as author_username
      from cand c
      cross join lateral community_post_stats(c.id, p_community, c.user_id) s
      left join users u on u.id = c.user_id
  ), ranked as (
    select sc.*, row_number() over (
             order by (case when p_sort = 'recent' then 0 else sc.interactors end) desc, sc.created_at desc, sc.id desc) as rn
      from scored sc
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(jsonb_build_object(
        'id', id, 'type', type, 'preview', preview, 'created_at', created_at,
        'pinned', community_pinned_at is not null,
        'author', jsonb_build_object('name', author_name, 'username', author_username),
        'viewers', case when v_track is not null then viewers end,
        'reach_partial', (v_track is not null and created_at < v_track),
        'interactions', interactions, 'interactors', interactors,
        'response', case when v_base > 0 then round(100.0 * interactors / v_base)::int end
      ) order by rn) from ranked where rn > v_off and rn <= v_off + v_lim), '[]'::jsonb),
    'has_more', (select count(*) from ranked) > v_off + v_lim
  ) into r;
  return r;
end $$;

-- 6. lock down ------------------------------------------------------------------------------------------------
do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and (p.proname like 'community\_insights%' or p.proname = 'community_post_stats') loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
