-- Dashboard reporting only. Neither checkout nor delivery writes through this view.
create or replace view public.all_orders with (security_invoker = true) as
select order_number, roblox_username, robux_amount, total_price as price_usd,
       payment_status, order_status as delivery_status, created_at,
       'Supabase'::text as source, roblox_user_id, roblox_verified,
       updated_at, null::timestamptz as synced_at, id
from public.orders
union all
select h.order_number, h.roblox_username, h.robux_amount, h.total_price,
       h.payment_status, h.order_status, h.created_at,
       'Local history'::text, h.roblox_user_id, h.roblox_verified,
       h.updated_at, h.synced_at, h.id
from meow_private.local_order_history h
where not exists (select 1 from public.orders o where o.id=h.id)
order by created_at desc, id;
revoke all on public.all_orders from public, anon, authenticated, service_role;
comment on view public.all_orders is 'Read-only store orders. Manage local orders on the original storefront.';
