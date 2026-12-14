-- Declared-data people candidates (sibling of feed_people_candidates, which is untouched).
-- Reads ONLY declared data: academic ids, user_interests, user_skills, user_seeking, user_offers.
-- Never reads user_signals. Honours personalization_enabled (viewer and candidate) and per-row visibility.
begin;

insert into public.feed_config (key, value) values
('declared_people', $j${"size":12,"min_score":0.15,"jitter":0.02,
  "weights":{"department":0.20,"programme":0.14,"interest":0.20,"skill":0.24,"seek":0.22,"teach":0.26}}$j$::jsonb)
on conflict (key) do nothing;

create or replace function public.declared_people_candidates(p_viewer bigint, p_limit int default 60)
returns table (
  uid bigint, reasons text[], same_department boolean, same_programme boolean,
  shared_interests int, shared_skills int, offers_match int, teaches_match int, detail jsonb
) language plpgsql stable as $$
#variable_conflict use_column
declare v_inst bigint; v_unit bigint; v_prog bigint;
begin
  select u.institution_id, u.academic_unit_id, u.academic_programme_id into v_inst, v_unit, v_prog
    from public.users u where u.id = p_viewer and u.is_active and u.deleted_at is null;
  if not found then return; end if;
  if not coalesce((select p.personalization_enabled from public.user_personalization p where p.user_id = p_viewer), true) then
    return;
  end if;

  return query
  with my_int as (
    select ui.interest_id from public.user_interests ui where ui.user_id = p_viewer
  ), my_sk as (
    select us.skill_id, us.stance from public.user_skills us where us.user_id = p_viewer
  ), my_seek as (
    select s.slug from public.user_seeking sk2 join public.opp_seek_kinds s on s.id = sk2.seek_id where sk2.user_id = p_viewer
  ), pool as (
    select u.id as uid from public.users u where v_unit is not null and u.academic_unit_id = v_unit
    union select u.id from public.users u where v_prog is not null and u.academic_programme_id = v_prog
    union select ui.user_id from public.user_interests ui where ui.interest_id in (select interest_id from my_int)
    union select us.user_id from public.user_skills us where us.skill_id in (select skill_id from my_sk)
    union select o.user_id from public.user_offers o
           where o.is_active and o.kind in ('teach','collaborate') and exists (select 1 from my_seek)
  ), base as (
    select u.id as uid, u.institution_id as inst, u.academic_unit_id as au, u.academic_programme_id as ap
      from public.users u
     where u.id in (select uid from pool)
       and u.id <> p_viewer
       and u.is_active and u.deleted_at is null and u.profile_completed
       and coalesce((select p.personalization_enabled from public.user_personalization p where p.user_id = u.id), true)
       and not exists (select 1 from public.follows f where f.follower_id = p_viewer and f.following_id = u.id)
       and not exists (select 1 from public.user_blocks b
                        where (b.blocker_id = p_viewer and b.blocked_id = u.id)
                           or (b.blocker_id = u.id and b.blocked_id = p_viewer))
       and not exists (select 1 from public.people_suggestions ps
                        where ps.user_id = p_viewer and ps.target_id = u.id
                          and ps.dismissed_at > now() - interval '60 days')
  ), ints as (
    select ui.user_id as uid, count(*)::int as n, array_agg(i.label order by i.sort_order) as labels
      from public.user_interests ui
      join base b on b.uid = ui.user_id
      join public.opp_interests i on i.id = ui.interest_id and i.is_active
     where ui.interest_id in (select interest_id from my_int)
     group by ui.user_id
  ), sk as (  -- both sides declared the skill (learning / practising / offering)
    select cs.user_id as uid, count(distinct cs.skill_id)::int as n, array_agg(distinct k.label) as labels
      from public.user_skills cs
      join base b on b.uid = cs.user_id
      join public.opp_skills k on k.id = cs.skill_id and k.is_active and k.status in ('curated','custom')
     where cs.stance in ('learning','practising','offering')
       and (cs.visibility = 'public' or (cs.visibility = 'campus' and v_inst is not null and b.inst = v_inst))
       and exists (select 1 from my_sk m where m.skill_id = cs.skill_id and m.stance in ('learning','practising','offering'))
     group by cs.user_id
  ), tc as (  -- candidate SAYS they offer a skill the viewer is learning / wants to learn (a declaration, not a qualification)
    select cs.user_id as uid, count(distinct cs.skill_id)::int as n, array_agg(distinct k.label) as labels
      from public.user_skills cs
      join base b on b.uid = cs.user_id
      join public.opp_skills k on k.id = cs.skill_id and k.is_active and k.status in ('curated','custom')
     where cs.stance = 'offering'
       and (cs.visibility = 'public' or (cs.visibility = 'campus' and v_inst is not null and b.inst = v_inst))
       and exists (select 1 from my_sk m where m.skill_id = cs.skill_id and m.stance in ('learning','want_to_learn'))
     group by cs.user_id
  ), offs as (  -- candidate's declared offer kind lines up with a goal the viewer declared
    select o.user_id as uid, count(*)::int as n, array_agg(o.title order by o.id) as titles
      from public.user_offers o
      join base b on b.uid = o.user_id
     where o.is_active
       and (o.visibility = 'public' or (o.visibility = 'campus' and v_inst is not null and b.inst = v_inst))
       and ((o.kind = 'teach' and exists (select 1 from my_seek s where s.slug in ('mentorship','learning')))
         or (o.kind = 'collaborate' and exists (select 1 from my_seek s where s.slug = 'collaborators')))
     group by o.user_id
  )
  select x.uid, x.reasons, x.sd, x.sp, x.ni, x.ns, x.no, x.nt, x.detail
    from (
      select b.uid,
             array_remove(array[
               case when v_unit is not null and b.au = v_unit then 'same_department' end,
               case when v_prog is not null and b.ap = v_prog then 'same_programme' end,
               case when coalesce(ints.n, 0) > 0 then 'shares_interest' end,
               case when coalesce(sk.n, 0) > 0 then 'shares_skill' end,
               case when coalesce(offs.n, 0) > 0 then 'offers_what_you_seek' end,
               case when coalesce(tc.n, 0) > 0 then 'teaches_what_you_learn' end
             ], null) as reasons,
             (v_unit is not null and b.au = v_unit) as sd,
             (v_prog is not null and b.ap = v_prog) as sp,
             coalesce(ints.n, 0)::int as ni, coalesce(sk.n, 0)::int as ns,
             coalesce(offs.n, 0)::int as no, coalesce(tc.n, 0)::int as nt,
             jsonb_build_object(
               'interests', coalesce(to_jsonb(ints.labels), '[]'::jsonb),
               'skills',    coalesce(to_jsonb(sk.labels),   '[]'::jsonb),
               'teaches',   coalesce(to_jsonb(tc.labels),   '[]'::jsonb),
               'offers',    coalesce(to_jsonb(offs.titles), '[]'::jsonb)) as detail,
             (coalesce(tc.n,0)*4 + coalesce(offs.n,0)*3 + coalesce(sk.n,0)*2 + coalesce(ints.n,0)
               + case when v_prog is not null and b.ap = v_prog then 2 else 0 end
               + case when v_unit is not null and b.au = v_unit then 1 else 0 end) as pts
        from base b
        left join ints on ints.uid = b.uid
        left join sk   on sk.uid   = b.uid
        left join tc   on tc.uid   = b.uid
        left join offs on offs.uid = b.uid
    ) x
   where cardinality(x.reasons) > 0
   order by x.pts desc, x.uid
   limit p_limit;
end $$;

revoke all on function public.declared_people_candidates(bigint, int) from public, anon, authenticated;
grant execute on function public.declared_people_candidates(bigint, int) to service_role;
commit;

select
  to_regprocedure('public.declared_people_candidates(bigint,integer)') is not null as fn_exists,
  (select count(*) from public.declared_people_candidates(42, 5)) as rows_for_user_42,
  (select count(*) from public.feed_config where key = 'declared_people') as config_row;
