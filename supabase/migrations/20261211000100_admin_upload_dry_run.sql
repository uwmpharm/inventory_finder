-- Adds a dry-run mode to admin_upsert_rows so the admin page can preview
-- how many rows would be updated vs. inserted before writing anything.

drop function if exists public.admin_upsert_rows(text, jsonb, text);

create or replace function public.admin_upsert_rows(
  p_table     text,
  p_rows      jsonb,
  p_file_name text    default null,
  p_dry_run   boolean default false)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_keys      text[];
  v_cols      text[];
  v_upd_cols  text[];
  v_total     int;
  v_valid     int;
  v_distinct  int;
  v_updated   int := 0;
  v_inserted  int := 0;
  v_key_expr  text;
  v_nonblank  text;
  v_match     text;
  v_email     text;
begin
  if not public.is_admin() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  select t.key_columns into v_keys from public.upload_targets t where t.table_name = p_table;
  if v_keys is null then
    raise exception 'Unknown upload target: %', p_table using errcode = '22023';
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'p_rows must be a JSON array' using errcode = '22023';
  end if;

  v_total := jsonb_array_length(p_rows);
  if v_total = 0 then
    return jsonb_build_object('received', 0, 'inserted', 0, 'updated', 0, 'skipped', 0,
                              'duplicates', 0, 'dry_run', p_dry_run);
  end if;

  -- Table columns that appear in at least one uploaded row.
  select array_agg(c.column_name::text order by c.ordinal_position) into v_cols
  from information_schema.columns c
  where c.table_schema = 'public' and c.table_name = p_table and c.column_name <> 'id'
    and c.column_name in (select distinct k from jsonb_array_elements(p_rows) e, jsonb_object_keys(e) k);

  if v_cols is null or not (v_keys <@ v_cols) then
    raise exception 'Upload is missing required column(s): %',
      array_to_string(array(select k from unnest(v_keys) k where k <> all (coalesce(v_cols, '{}'))), ', ')
      using errcode = '22023';
  end if;

  v_upd_cols := array(select c from unnest(v_cols) c where c <> all (v_keys));

  select string_agg(format('upper(btrim(r.%I))', k), ', '),
         string_agg(format('nullif(btrim(r.%I), %L) is not null', k, ''), ' and '),
         string_agg(format('upper(btrim(t.%1$I)) = upper(btrim(s.%1$I))', k), ' and ')
    into v_key_expr, v_nonblank, v_match
  from unnest(v_keys) k;

  drop table if exists pg_temp._upload_src;
  execute format($f$
    create temp table _upload_src on commit drop as
    select distinct on (%1$s) r.*
    from jsonb_array_elements($1) with ordinality as e(j, n)
    cross join lateral jsonb_populate_record(null::public.%2$I, e.j) as r
    where %3$s
    order by %1$s, e.n desc
  $f$, v_key_expr, p_table, v_nonblank) using p_rows;

  select count(*) into v_distinct from pg_temp._upload_src;
  execute format($f$
    select count(*) from jsonb_array_elements($1) e
    cross join lateral jsonb_populate_record(null::public.%I, e) as r
    where %s
  $f$, p_table, v_nonblank) into v_valid using p_rows;

  if p_dry_run then
    -- Count target rows that would be updated, and upload rows that would be inserted.
    execute format(
      'select count(*) from public.%1$I t where exists (select 1 from pg_temp._upload_src s where %2$s)',
      p_table, v_match) into v_updated;
    if cardinality(v_upd_cols) = 0 then v_updated := 0; end if;
    execute format(
      'select count(*) from pg_temp._upload_src s where not exists (select 1 from public.%1$I t where %2$s)',
      p_table, v_match) into v_inserted;
  else
    if cardinality(v_upd_cols) > 0 then
      execute format(
        'update public.%I t set %s from pg_temp._upload_src s where %s',
        p_table,
        (select string_agg(format('%1$I = s.%1$I', c), ', ') from unnest(v_upd_cols) c),
        v_match);
      get diagnostics v_updated = row_count;
    end if;

    execute format(
      'insert into public.%1$I (%2$s) select %3$s from pg_temp._upload_src s
         where not exists (select 1 from public.%1$I t where %4$s)',
      p_table,
      (select string_agg(format('%I', c), ', ') from unnest(v_cols) c),
      (select string_agg(case when c = any (v_keys) then format('btrim(s.%I)', c) else format('s.%I', c) end, ', ')
         from unnest(v_cols) c),
      v_match);
    get diagnostics v_inserted = row_count;

    select u.email into v_email from auth.users u where u.id = (select auth.uid());
    insert into public.upload_log (user_id, user_email, target_table, file_name, rows_received, inserted, updated, skipped)
    values ((select auth.uid()), v_email, p_table, p_file_name, v_total, v_inserted, v_updated, v_total - v_valid);
  end if;

  return jsonb_build_object(
    'received',   v_total,
    'inserted',   v_inserted,
    'updated',    v_updated,
    'skipped',    v_total - v_valid,
    'duplicates', v_valid - v_distinct,
    'columns',    to_jsonb(v_cols),
    'dry_run',    p_dry_run);
end;
$$;
revoke execute on function public.admin_upsert_rows(text, jsonb, text, boolean) from public, anon;
grant  execute on function public.admin_upsert_rows(text, jsonb, text, boolean) to authenticated;
