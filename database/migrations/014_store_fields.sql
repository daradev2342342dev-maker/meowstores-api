-- Existing ledgers remain authoritative. No checkout or payment rows are copied.
alter table public.products
  add column if not exists currency text not null default 'USD' check (currency='USD'),
  add column if not exists updated_at timestamptz;
alter table public.orders
  add column if not exists currency text not null default 'USD' check (currency='USD'),
  add column if not exists customer_type text generated always as
    (case when user_id is null then 'guest' else 'account' end) stored;
alter table public.support_tickets
  add column if not exists order_id uuid references public.orders(id),
  add column if not exists updated_at timestamptz;
alter table public.reviews add column if not exists is_visible boolean not null default true;
alter table public.telegram_notifications add column if not exists created_at timestamptz;
alter table public.telegram_notifications alter column created_at set default now();
alter table public.payments add column if not exists error_message text;
update public.products set updated_at=created_at where updated_at is null;
update public.support_tickets set updated_at=created_at where updated_at is null;
alter table public.products alter column updated_at set default now();
alter table public.support_tickets alter column updated_at set default now();
create or replace function public.meow_touch_updated_at() returns trigger
language plpgsql set search_path='' as $$
begin
  new.updated_at=now();
  return new;
end $$;
create or replace trigger meow_touch_product before update on public.products
for each row execute function public.meow_touch_updated_at();
create or replace trigger meow_touch_ticket before update on public.support_tickets
for each row execute function public.meow_touch_updated_at();
create index if not exists meow_tickets_order on public.support_tickets(order_id) where order_id is not null;
create index if not exists meow_visible_reviews on public.reviews(created_at desc) where is_visible;
