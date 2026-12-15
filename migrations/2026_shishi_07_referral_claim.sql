-- Anaija Shishi · migration 07 · manual invite-code claim for brand-new accounts (cross-device invites)
begin;

create or replace function public.referral_can_claim(p_user bigint) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from users u where u.id = p_user and u.is_active and u.deleted_at is null
                    and u.created_at > now() - interval '3 days')
     and not exists (select 1 from referrals where invitee_id = p_user)
$$;

create or replace function public.referral_claim(p_user bigint, p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r jsonb;
begin
  if not referral_can_claim(p_user) then
    return jsonb_build_object('claimed', false, 'reason',
      case when exists (select 1 from referrals where invitee_id = p_user) then 'already_referred' else 'not_eligible' end);
  end if;
  r := referral_attach(p_user, p_code);
  return jsonb_build_object('claimed', coalesce((r ->> 'attached')::boolean, false), 'reason', r ->> 'reason');
end $$;

do $$ declare f record; begin
  for f in select p.oid::regprocedure as sig from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.proname like 'referral\_%' loop
    execute format('revoke all on function %s from public, anon, authenticated', f.sig);
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

commit;
