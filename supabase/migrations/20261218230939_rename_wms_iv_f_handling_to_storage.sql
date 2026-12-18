-- Match wms_iv_f to the current WMS inventory export.
-- The export now calls the old "handling" column (values like 0|0|0) "storage",
-- and adds a separate "handling_risk" column (Hazardous, Reproductive Risk).
-- Nothing in the app, its views or its functions reads either column.

alter table public.wms_iv_f rename column handling to storage;
alter table public.wms_iv_f add column handling_risk text;
notify pgrst, 'reload schema';
