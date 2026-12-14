-- Academic reference · migration 02 · trigger hardening
-- 01 read OLD on INSERT and raised on a stale programme after an institution change. Both fixed; behaviour otherwise identical.
begin;

create or replace function public.trg_users_academic_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  u public.academic_units%rowtype; pr public.academic_programmes%rowtype; fname text;
  path_b boolean := false; fk_changed boolean; prog_changed boolean; txt_changed boolean;
begin
  if NEW.institution_id is null then
    NEW.academic_unit_id := null;
    NEW.academic_programme_id := null;
    return NEW;
  end if;

  if TG_OP = 'INSERT' then
    fk_changed := true; prog_changed := true; txt_changed := false;
  else
    fk_changed := NEW.academic_unit_id is distinct from OLD.academic_unit_id;
    prog_changed := NEW.academic_programme_id is distinct from OLD.academic_programme_id;
    txt_changed := NEW.faculty is distinct from OLD.faculty or NEW.department is distinct from OLD.department
                   or NEW.institution_id is distinct from OLD.institution_id;
  end if;

  if fk_changed then
    if NEW.academic_unit_id is not null then
      select * into u from academic_units where id = NEW.academic_unit_id;
      if not found or u.institution_id <> NEW.institution_id or u.kind = 'unit' then
        raise exception 'academic_unit_mismatch' using errcode = '23514';
      end if;
      if u.kind = 'department' then
        select name into fname from academic_units where id = u.parent_id;
        NEW.faculty := fname;
        NEW.department := u.name;
      else
        NEW.faculty := u.name;
        NEW.department := null;
      end if;
    else
      path_b := true;
    end if;
  elsif txt_changed then
    path_b := true;
  end if;

  if path_b then
    NEW.academic_unit_id := case when academic_norm(NEW.department) is not null
      then academic_unit_resolve(NEW.institution_id, 'department', NEW.department)
      else academic_unit_resolve(NEW.institution_id, 'faculty', NEW.faculty) end;
  end if;

  if NEW.academic_programme_id is not null then
    select * into pr from academic_programmes where id = NEW.academic_programme_id;
    if not found or pr.institution_id <> NEW.institution_id
       or (pr.unit_id is not null and pr.unit_id is distinct from NEW.academic_unit_id) then
      if prog_changed then
        raise exception 'academic_programme_mismatch' using errcode = '23514';
      else
        NEW.academic_programme_id := null;  -- stale after an institution/department change: drop it, never block the edit
      end if;
    end if;
  end if;
  return NEW;
end $$;

create or replace function public.trg_communities_academic_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  u public.academic_units%rowtype; fname text;
  path_b boolean := false; fk_changed boolean; txt_changed boolean;
begin
  if NEW.institution_id is null then
    NEW.academic_unit_id := null;
    return NEW;
  end if;

  if TG_OP = 'INSERT' then
    fk_changed := true; txt_changed := false;
  else
    fk_changed := NEW.academic_unit_id is distinct from OLD.academic_unit_id;
    txt_changed := NEW.faculty is distinct from OLD.faculty or NEW.department is distinct from OLD.department
                   or NEW.institution_id is distinct from OLD.institution_id;
  end if;

  if fk_changed then
    if NEW.academic_unit_id is not null then
      select * into u from academic_units where id = NEW.academic_unit_id;
      if not found or u.institution_id <> NEW.institution_id or u.kind = 'unit' then
        raise exception 'academic_unit_mismatch' using errcode = '23514';
      end if;
      if u.kind = 'department' then
        select name into fname from academic_units where id = u.parent_id;
        NEW.faculty := fname;
        NEW.department := u.name;
      else
        NEW.faculty := u.name;
        NEW.department := null;
      end if;
    else
      path_b := true;
    end if;
  elsif txt_changed then
    path_b := true;
  end if;

  if path_b then
    NEW.academic_unit_id := case when academic_norm(NEW.department) is not null
      then academic_unit_resolve(NEW.institution_id, 'department', NEW.department)
      else academic_unit_resolve(NEW.institution_id, 'faculty', NEW.faculty) end;
  end if;
  return NEW;
end $$;

commit;
