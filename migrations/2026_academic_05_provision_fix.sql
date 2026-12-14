-- Fix: variable "slug" clashed with communities.slug (42702). Same behaviour, variables renamed.
create or replace function public.academic_provision(p_institution bigint, p_account_key text, p_actor bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_owner bigint; v_short text; u record; v_id bigint; v_slug text; v_base text;
  v_created jsonb := '[]'::jsonb; v_unlisted int := 0;
begin
  select pa.user_id into v_owner from platform_accounts pa where pa.account_key = p_account_key and pa.status = 'active';
  if v_owner is null then raise exception 'official_account_not_active'; end if;
  select coalesce(i.short_name, i.name) into v_short from institutions i where i.id = p_institution;
  if v_short is null then raise exception 'institution_not_found'; end if;

  for u in
    select a.id, a.kind, a.name
      from academic_units a left join academic_units par on par.id = a.parent_id
     where a.institution_id = p_institution and a.is_active and a.verification = 'verified' and a.kind in ('faculty','department')
       and (a.kind = 'faculty' or (par.is_active and par.verification = 'verified'))
       and not exists (select 1 from communities c where c.academic_unit_id = a.id and c.academic_origin is not null)
     order by (a.kind = 'department'), a.sort_order, a.id
  loop
    v_base := regexp_replace(left(trim(both '-' from regexp_replace(lower(v_short || ' ' || u.name), '[^a-z0-9]+', '-', 'g')), 40), '-+$', '');
    v_slug := v_base;
    if exists (select 1 from communities c where c.slug = v_slug) then v_slug := v_base || '-' || u.id; end if;

    v_id := community_create(v_owner, jsonb_build_object(
      'name', left(u.name || ' · ' || v_short, 60), 'slug', v_slug,
      'description', 'Official Anaija space for the ' || u.name || ' at ' || v_short || '.',
      'category', case u.kind when 'faculty' then 'faculty' else 'department' end,
      'institution_id', p_institution, 'discoverability', 'unlisted', 'join_policy', 'open', 'read_policy', 'public_preview'));

    update communities set academic_unit_id = u.id, academic_origin = u.kind where id = v_id;
    v_created := v_created || jsonb_build_object('community_id', v_id, 'unit_id', u.id, 'kind', u.kind, 'slug', v_slug);
  end loop;

  update communities c set discoverability = 'unlisted'
    from academic_units a
   where c.academic_unit_id = a.id and c.academic_origin is not null and not a.is_active and c.discoverability = 'listed';
  get diagnostics v_unlisted = row_count;

  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'academic.provision', 'institution', p_institution,
          jsonb_build_object('account_key', p_account_key, 'created', jsonb_array_length(v_created), 'unlisted_discontinued', v_unlisted));

  return jsonb_build_object('created', v_created, 'unlisted_discontinued', v_unlisted);
end $$;

revoke all on function public.academic_provision(bigint, text, bigint) from public, anon, authenticated;
grant execute on function public.academic_provision(bigint, text, bigint) to service_role;

select
  position('v_slug' in pg_get_functiondef('public.academic_provision(bigint,text,bigint)'::regprocedure)) > 0 as fixed_version_installed,
  (select count(*) from public.communities where academic_origin is not null) as official_communities_now;
