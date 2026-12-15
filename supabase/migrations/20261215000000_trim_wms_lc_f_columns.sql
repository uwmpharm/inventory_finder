-- Remove unused columns from wms_lc_f.
-- A full copy of the table is kept in the archive schema first. The archive
-- schema isn't exposed through the API, so the copy isn't publicly readable.
-- Uploads keep working with full WMS exports: the admin upload ignores
-- spreadsheet columns that the table doesn't have.

create schema if not exists archive;
revoke all on schema archive from public, anon, authenticated;

create table if not exists archive.wms_lc_f_20261215 as table public.wms_lc_f;
revoke all on archive.wms_lc_f_20261215 from public, anon, authenticated;

alter table public.wms_lc_f
  drop column if exists forward_pick_lot,
  drop column if exists tag_tracking,
  drop column if exists tag_tracking_description,
  drop column if exists record_id,
  drop column if exists modified_by;
