-- Course Desks · migration 02 · restricted desks: an invite link opens a join request, never a direct join
begin;

create or replace function public.community_redeem_invite(p_token text, p_user bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
declare i record; c record; fresh boolean; v bigint;
begin
  select * into i from community_invites where token = p_token for update;
  if not found or i.revoked_at is not null then return jsonb_build_object('result', 'invalid'); end if;
  select id, slug, name, status, is_active, kind, join_policy into c from communities where id = i.community_id;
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

  -- Restricted Course Desk: the link identifies the desk, the lecturer still approves.
  if c.kind = 'course_desk' and c.join_policy = 'request' then
    insert into community_join_requests (community_id, user_id)
    values (c.id, p_user) on conflict do nothing returning id into v;
    return jsonb_build_object('result', case when v is null then 'already_requested' else 'requested' end,
                              'community_id', c.id, 'slug', c.slug);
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

revoke all on function public.community_redeem_invite(text, bigint) from public, anon, authenticated;
grant execute on function public.community_redeem_invite(text, bigint) to service_role;

commit;
