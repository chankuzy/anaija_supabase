-- Discoveries session scope + config. Additive. Patches any check constraint on feed_sessions that enumerates scopes.
begin;

do $$ declare c record; begin
  for c in select conname, pg_get_constraintdef(oid) as def from pg_constraint
            where conrelid = 'public.feed_sessions'::regclass and contype = 'c'
              and pg_get_constraintdef(oid) like '%discover_market%'
              and pg_get_constraintdef(oid) not like '%discoveries%'
  loop
    execute format('alter table public.feed_sessions drop constraint %I', c.conname);
    execute format('alter table public.feed_sessions add constraint %I %s', c.conname,
      replace(c.def, '''discover_market''::text', '''discover_market''::text, ''discoveries''::text'));
  end loop;
end $$;

insert into public.feed_config (key, value) values
('discoveries', $j${"page_size":10,"session_items":60,"pattern":["opp","opp","person","opp","community"],"people":12,"communities":6}$j$::jsonb)
on conflict (key) do nothing;

commit;

select
  (select count(*) from pg_constraint where conrelid = 'public.feed_sessions'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%scope%') as scope_checks,
  (select count(*) from pg_constraint where conrelid = 'public.feed_sessions'::regclass and contype = 'c'
     and pg_get_constraintdef(oid) like '%discoveries%') as checks_allowing_discoveries,
  (select count(*) from public.feed_config where key = 'discoveries') as config_row;
