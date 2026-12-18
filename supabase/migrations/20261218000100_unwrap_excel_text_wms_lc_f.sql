-- Some uploaded CSV exports wrote text cells as Excel formulas, e.g. ="11784",
-- so item numbers and units were stored with the wrapper. Those rows didn't
-- group with the real item or match its Pyxis ID. The affected rows are copied
-- to the archive first, then every text column is unwrapped.

create table if not exists archive.wms_lc_f_wrapped_20261218 as
select * from public.wms_lc_f x where to_jsonb(x)::text ~ ':\s*"=\\"';
revoke all on archive.wms_lc_f_wrapped_20261218 from public, anon, authenticated;

do $$
declare
  c text;
begin
  for c in
    select column_name from information_schema.columns
    where table_schema = 'public' and table_name = 'wms_lc_f' and data_type = 'text'
  loop
    execute format(
      'update public.wms_lc_f set %1$I = substr(%1$I, 3, length(%1$I) - 3) where %1$I like %2$L',
      c, '="%"');
  end loop;
end $$;
