-- Course Desks · migration 06 · a verification names the lecturer's account, not just the desk owner.
-- A course rep can own the desk, the lecturer joins it, and the admin approves the lecturer's account.
-- The audit row keeps the owner's request text, which the decision note otherwise overwrites.
begin;

do $$ begin
  if to_regclass('public.course_desks') is null or to_regclass('public.platform_audit_log') is null then
    raise exception 'Course Desks 06 preflight failed: run Course Desks 01 and the platform migrations first';
  end if;
end $$;

drop function if exists public.desk_set_verification(bigint, bigint, text, text);
drop function if exists public.desk_set_verification(bigint, bigint, text, text, bigint, text);

create function public.desk_set_verification(
  p_community bigint, p_staff bigint, p_status text, p_note text,
  p_lecturer bigint default null, p_lecturer_name text default null
) returns text
language plpgsql security definer set search_path = public as $$
declare d record; v_owner bigint; v_lect bigint; v_prev bigint;
begin
  if p_status not in ('verified', 'rejected', 'unverified') then raise exception 'bad status'; end if;
  select * into d from course_desks where community_id = p_community for update;
  if not found then return 'not_a_desk'; end if;
  select user_id into v_owner from community_members where community_id = p_community and role = 'owner';

  if p_status = 'verified' then
    v_lect := coalesce(p_lecturer, v_owner);
    if v_lect is null or not exists (
      select 1 from community_members where community_id = p_community and user_id = v_lect
    ) then
      return 'lecturer_not_member';
    end if;
  end if;

  select user_id into v_prev from community_designations
   where community_id = p_community and kind = 'lecturer' and revoked_at is null limit 1;

  update course_desks
     set verification_status = p_status,
         verification_note = nullif(left(coalesce(p_note, ''), 500), ''),
         lecturer_name = case when p_status = 'verified' and nullif(btrim(coalesce(p_lecturer_name, '')), '') is not null
                              then left(btrim(p_lecturer_name), 80) else lecturer_name end,
         verified_by = case when p_status = 'verified' then p_staff else null end,
         verified_at = case when p_status = 'verified' then now() else null end
   where community_id = p_community;

  -- one lecturer per desk: everyone else loses the designation
  update community_designations set revoked_at = now(), revoked_by = p_staff
   where community_id = p_community and kind = 'lecturer' and revoked_at is null
     and (p_status <> 'verified' or user_id <> v_lect);

  if p_status = 'verified' and not exists (
    select 1 from community_designations
     where community_id = p_community and user_id = v_lect and kind = 'lecturer' and revoked_at is null
  ) then
    insert into community_designations (community_id, user_id, kind, can_announce, granted_by)
    values (p_community, v_lect, 'lecturer', true, p_staff);
  end if;

  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_staff, 'desk.' || p_status, 'community', p_community, jsonb_build_object(
    'from', d.verification_status, 'owner', v_owner, 'lecturer', v_lect, 'previous_lecturer', v_prev,
    'request', left(coalesce(d.verification_note, ''), 300), 'note', left(coalesce(p_note, ''), 300)));
  return p_status;
end $$;

revoke all on function public.desk_set_verification(bigint, bigint, text, text, bigint, text) from public, anon, authenticated;
grant execute on function public.desk_set_verification(bigint, bigint, text, text, bigint, text) to service_role;

commit;
