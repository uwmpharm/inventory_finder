-- Search results grouped by item, with Forward Pick locations first.
--
-- 1. The view used to drop an item's Forward Pick locations whenever the item
--    also had inventory rows. Every Forward Pick location is now included.
-- 2. The search used to return the first 50 *rows*, which could cut an item's
--    locations off partway. It now picks the 50 best-matching *items* and
--    returns every location for each, ordered: item by match quality, then
--    Forward Pick before Inventory, then location.

create or replace view public.downtime_inventory_finder
with (security_invoker = on) as
with combined_locations as (
  select iv.pharmacy,
         iv.item,
         iv.item_description,
         iv.actual_location as location,
         iv.quantity,
         iv.uom,
         'Inventory'::text as location_type
  from public.wms_iv_f iv
  union all
  select lc.pharmacy,
         lc.forward_pick_item as item,
         lc.description_1 as item_description,
         lc.location,
         0 as quantity,
         lc.replenishment_uom as uom,
         'Forward Pick'::text as location_type
  from public.wms_lc_f lc
)
select cl.pharmacy,
       cl.item,
       cl.item_description,
       cl.location,
       cl.quantity,
       cl.uom,
       cl.location_type,
       ext.external_item as pyxis_id,
       ext.external_system_name
from combined_locations cl
left join public.dms_extsys_item_valid ext on cl.item = ext.item and ext.active = 1;

create or replace function public.fuzzy_search_inventory(search_text text, site_filter text)
returns setof public.downtime_inventory_finder
language plpgsql
security definer
set search_path = public, extensions
as $function$
begin
  return query
  with hits as (
    select d.item,
           row_number() over (
             order by
               bool_or(d.item = search_text or d.pyxis_id = upper(search_text)) desc,
               bool_or(d.item_description ilike search_text || '%') desc,
               bool_or(d.item_description ilike '%' || search_text || '%') desc,
               max(similarity(d.item_description, search_text)) desc,
               d.item
           ) as rank
    from public.downtime_inventory_finder d
    where d.pharmacy = site_filter
      and (
        d.item = search_text
        or d.pyxis_id = upper(search_text)
        or d.item_description ilike search_text || '%'
        or d.item_description ilike '%' || search_text || '%'
        or similarity(d.item_description, search_text) > 0.15
      )
    group by d.item
    order by rank
    limit 50
  )
  select d.*
  from public.downtime_inventory_finder d
  join hits h on h.item = d.item
  where d.pharmacy = site_filter
  order by h.rank,
           (d.location_type = 'Forward Pick') desc,
           d.location;
end;
$function$;
