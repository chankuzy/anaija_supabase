-- Academic reference · migration 04 · controlled provisioning of official faculty/department communities
begin;

alter table public.communities
  add column if not exists academic_origin text check (academic_origin in ('faculty','department'));
create unique index if not exists communities_academic_origin_uniq
  on public.communities (academic_unit_id) where academic_origin is not null;

create or replace function public.academic_provision(p_institution bigint, p_account_key text, p_actor bigint)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  owner_id bigint; short text; u record; v_id bigint; slug text; base text;
  created jsonb := '[]'::jsonb; unlisted int := 0;
begin
  select pa.user_id into owner_id from platform_accounts pa where pa.account_key = p_account_key and pa.status = 'active';
  if owner_id is null then raise exception 'official_account_not_active'; end if;
  select coalesce(i.short_name, i.name) into short from institutions i where i.id = p_institution;
  if short is null then raise exception 'institution_not_found'; end if;

  for u in
    select a.id, a.kind, a.name
      from academic_units a left join academic_units par on par.id = a.parent_id
     where a.institution_id = p_institution and a.is_active and a.verification = 'verified' and a.kind in ('faculty','department')
       and (a.kind = 'faculty' or (par.is_active and par.verification = 'verified'))
       and not exists (select 1 from communities c where c.academic_unit_id = a.id and c.academic_origin is not null)
     order by (a.kind = 'department'), a.sort_order, a.id
  loop
    base := regexp_replace(left(trim(both '-' from regexp_replace(lower(short || ' ' || u.name), '[^a-z0-9]+', '-', 'g')), 40), '-+$', '');
    slug := base;
    if exists (select 1 from communities c where c.slug = slug) then slug := base || '-' || u.id; end if;

    v_id := community_create(owner_id, jsonb_build_object(
      'name', left(u.name || ' · ' || short, 60), 'slug', slug,
      'description', 'Official Anaija space for the ' || u.name || ' at ' || short || '.',
      'category', case u.kind when 'faculty' then 'faculty' else 'department' end,
      'institution_id', p_institution, 'discoverability', 'unlisted', 'join_policy', 'open', 'read_policy', 'public_preview'));

    -- The sync trigger writes the legacy faculty/department text from the unit.
    update communities set academic_unit_id = u.id, academic_origin = u.kind where id = v_id;
    created := created || jsonb_build_object('community_id', v_id, 'unit_id', u.id, 'kind', u.kind, 'slug', slug);
  end loop;

  -- Discontinued units: keep content and members, only take the space off discovery.
  update communities c set discoverability = 'unlisted'
    from academic_units a
   where c.academic_unit_id = a.id and c.academic_origin is not null and not a.is_active and c.discoverability = 'listed';
  get diagnostics unlisted = row_count;

  insert into platform_audit_log (actor_id, action, target_kind, target_id, detail)
  values (p_actor, 'academic.provision', 'institution', p_institution,
          jsonb_build_object('account_key', p_account_key, 'created', jsonb_array_length(created), 'unlisted_discontinued', unlisted));

  return jsonb_build_object('created', created, 'unlisted_discontinued', unlisted);
end $$;

revoke all on function public.academic_provision(bigint, text, bigint) from public, anon, authenticated;
grant execute on function public.academic_provision(bigint, text, bigint) to service_role;

commit;

select
  (select count(*) from public.platform_accounts where account_key = 'anaija' and status = 'active') as anaija_account_active,
  (select count(*) from public.academic_units a left join public.academic_units p on p.id = a.parent_id
    where a.institution_id = 1 and a.is_active and a.verification = 'verified' and a.kind in ('faculty','department')
      and (a.kind = 'faculty' or (p.is_active and p.verification = 'verified'))) as would_provision_for_inst_1;
