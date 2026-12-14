-- Academic reference · migration 03
-- A. users.academic_programme_id where the department has exactly one active programme (unambiguous only). Levels: bare "300" -> "300L".
-- B. Retire public.institution_units (superseded by academic_units; nothing references or reads it).
begin;

update public.users u
   set academic_programme_id = p.id
  from (select unit_id, min(id) as id
          from public.academic_programmes
         where is_active and unit_id is not null
         group by unit_id
        having count(*) = 1) p
 where u.academic_unit_id = p.unit_id
   and u.academic_programme_id is null
   and u.institution_id is not null;

update public.users set level = level || 'L' where level ~ '^\d{3}$';

do $$
begin
  update public.institution_units set is_active = false where is_active;

  update public.reference_discrepancies
     set status = 'resolved', resolved_at = now(),
         resolution = 'Retired in migration 2026_academic_03: rows deactivated, superseded by academic_units. Table kept as history.'
   where entity_kind = 'institution_units' and status = 'open';
  if not found then
    insert into public.reference_discrepancies (entity_kind, kind, summary, status, resolution, resolved_at)
    values ('institution_units', 'not_in_current_sources',
            'Draft rows in institution_units matched no official source. Superseded by academic_units.',
            'resolved', 'Retired in migration 2026_academic_03: rows deactivated. Table kept as history.', now());

  end if;
end $$;

comment on table public.institution_units is 'RETIRED (2026_academic_03). Superseded by academic_units. Do not read or write.';

commit;

select
  (select count(*) from public.institution_units where is_active) as institution_units_active,
  (select count(*) from public.reference_discrepancies where entity_kind = 'institution_units' and status = 'open') as open_institution_units_discrepancies,
  (select count(*) from public.users where academic_programme_id is not null) as users_with_programme,
  (select count(*) from public.users where level ~ '^\d{3}$') as bare_levels_left;
