-- Existing orders retain their original product IDs, quantities and total prices.
with catalog(robux_amount, price) as (
  values (10, 0.15), (25, 0.28), (50, 0.48), (80, 0.75),
         (100, 0.90), (200, 1.70), (300, 2.55), (500, 4.15),
         (800, 6.55), (1000, 8.20), (10000, 82.25)
), retired as (
  update products set is_active=false
  where is_active and robux_amount not in (select robux_amount from catalog)
)
insert into products (robux_amount, price, discount, is_active)
select robux_amount, price, 0, true from catalog
on conflict (robux_amount) do update
set price=excluded.price, discount=0, is_active=true;
