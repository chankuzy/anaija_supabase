-- No documents in feeds.
-- A document (posts.subtype = 'document': PDF, Word, slides, sheets, text) is read through a community's Library
-- (Materials on a Course Desk) or its own post page, never through a feed.
--   1. Main feeds: the ranked pool (for_you, reels) and the chronological pools (following, campus) skip documents.
--      feed_pool_base is the single entry every ranked candidate source reads from.
--   2. Community and Course Desk feeds: a document that belongs to a community is always library-only
--      (posts.community_feed = false), whatever the uploader chose. A trigger enforces it and a backfill fixes old rows.
begin;

-- 1a. ranked pool base (followed, institution, interest, creator, fresh, wide, listings and explore all read this)
create or replace function public.feed_pool_base(p_viewer bigint, p_days int, p_seen int, p_cons int)
returns table (post_id bigint, author_id bigint, kind text, created_at timestamp, inst bigint)
language sql stable as $$
  select e.id, e.author_id, e.type::text, e.created_at,
         coalesce(e.institution_id, e.author_institution_id)
    from public.feed_eligible_posts e
   where e.created_at > now() - make_interval(days => p_days)
     and (p_viewer is null or e.author_id <> p_viewer)
     and public.feed_visible_to(p_viewer, e.author_id, e.visibility, e.public_since, e.institution_id)
     and public.feed_not_seen(p_viewer, e.id, p_seen, p_cons)
     and (p_viewer is null or not exists (
            select 1 from public.user_creator_hides h
             where h.user_id = p_viewer and h.creator_id = e.author_id))
     and not exists (select 1 from public.posts d where d.id = e.id and d.subtype::text = 'document')
$$;

-- 1b. chronological pools (following, campus)
create or replace function public.feed_chrono_pool(p_viewer bigint, p_scope text, p_limit int)
returns table (post_id bigint, author_id bigint, kind text, created_at timestamp)
language sql stable as $$
  select e.id, e.author_id, e.type::text, e.created_at
    from public.feed_eligible_posts e
   where p_viewer is not null
     and e.author_id <> p_viewer
     and public.feed_visible_to(p_viewer, e.author_id, e.visibility, e.public_since, e.institution_id)
     and not exists (select 1 from public.user_creator_hides h
                      where h.user_id = p_viewer and h.creator_id = e.author_id)
     and not exists (select 1 from public.feed_exposures x
                      where x.user_id = p_viewer and x.post_id = e.id and x.negative)
     and not exists (select 1 from public.posts d where d.id = e.id and d.subtype::text = 'document')
     and case p_scope
           when 'following' then exists (
             select 1 from public.follows f
              where f.follower_id = p_viewer and f.following_id = e.author_id)
           when 'campus' then coalesce(e.institution_id, e.author_institution_id) is not null
             and coalesce(e.institution_id, e.author_institution_id) =
                 (select u.institution_id from public.users u where u.id = p_viewer)
           else false end
   order by e.created_at desc, e.id desc
   limit least(greatest(p_limit, 1), 200)
$$;

revoke all on function public.feed_pool_base(bigint, int, int, int) from public, anon, authenticated;
revoke all on function public.feed_chrono_pool(bigint, text, int) from public, anon, authenticated;
grant execute on function public.feed_pool_base(bigint, int, int, int) to service_role;
grant execute on function public.feed_chrono_pool(bigint, text, int) to service_role;

-- 2a. a document inside a community never goes to the community feed (Library only)
create or replace function public.trg_posts_document_not_in_feed() returns trigger
language plpgsql as $$
begin
  if new.subtype::text = 'document' and new.community_id is not null then
    new.community_feed := false;
  end if;
  return new;
end $$;

drop trigger if exists posts_document_not_in_feed on public.posts;
create trigger posts_document_not_in_feed
  before insert or update of subtype, community_id, community_feed on public.posts
  for each row execute function public.trg_posts_document_not_in_feed();

-- 2b. backfill: documents already published into community feeds
update public.posts
   set community_feed = false
 where subtype::text = 'document' and community_id is not null and community_feed;

-- should return 0
select count(*) as documents_still_in_community_feeds
  from public.posts
 where subtype::text = 'document' and community_id is not null and community_feed;

commit;
