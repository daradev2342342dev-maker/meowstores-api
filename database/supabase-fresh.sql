-- Supabase SQL Editor, fresh project only. Existing installations should apply only missing migrations.
-- Run with psql from this directory against a fresh Supabase database

begin;

-- migrations/001_store.sql
create table profiles (
 id uuid primary key default gen_random_uuid(), email text unique not null, username text,
 role text not null default 'customer' check(role in ('customer','admin')),
 created_at timestamptz default now()
);
create table sessions(id uuid primary key, user_id uuid references profiles on delete cascade, expires_at timestamptz not null);
create table products (
 id uuid primary key default gen_random_uuid(), robux_amount integer unique not null check(robux_amount>0),
 name text generated always as (robux_amount::text || ' Robux') stored,
 price numeric(10,2) not null check(price>0), discount integer default 0 check(discount between 0 and 99),
 image_url text not null default '/coin.svg',is_active boolean default true, created_at timestamptz default now()
);
insert into products(robux_amount,price,discount) values (80,0.99,0),(160,1.99,5),(400,4.99,10),(800,9.99,15),(1700,19.99,15),(4500,49.99,18),(10000,99.99,20);
create sequence order_seq start 10001;
create table orders (
 id uuid primary key default gen_random_uuid(), order_number text unique not null default 'RBX'||nextval('order_seq'),
 user_id uuid not null references profiles, roblox_username text not null, roblox_id bigint not null,
 product_id uuid not null references products, robux_amount integer not null, total_price numeric(10,2) not null check(total_price>0),
 payment_status text default 'PENDING' not null check(payment_status in ('PENDING','PAID','FAILED','EXPIRED','REFUNDED')),
 order_status text default 'PENDING PAYMENT' not null check(order_status in ('PENDING PAYMENT','PAID','PROCESSING','COMPLETED','CANCELLED','REFUNDED')),
 delivery_notes text default '', internal_notes text default '', created_at timestamptz default now(), updated_at timestamptz default now(),
 check(order_status not in ('PAID','PROCESSING','COMPLETED') or payment_status='PAID')
);
create index orders_owner on orders(user_id,created_at desc);
create index orders_queue on orders(payment_status,order_status);
create table payments (
 id uuid primary key default gen_random_uuid(), order_id uuid unique not null references orders,
 provider text default 'ABA PAYWAY', transaction_id text unique not null, amount numeric(10,2) not null,
 status text default 'PENDING' check(status in ('PENDING','PAID','FAILED','EXPIRED','REFUNDED')),
 qr text, requested_at timestamptz, checked_at timestamptz, verified_at timestamptz, created_at timestamptz default now()
);
create table telegram_notifications(
 id uuid primary key default gen_random_uuid(),order_id uuid not null references orders,chat_id text not null,message_id text,
 notification_type text default 'PAID',status text default 'queued',retry_count integer default 0,
 next_try timestamptz default now(),sent_at timestamptz,unique(order_id,chat_id,notification_type)
);
create index notify_queue on telegram_notifications(status,next_try);
create table telegram_updates(id bigint primary key);
create table support_tickets(id uuid primary key default gen_random_uuid(),user_id uuid references profiles,subject text not null,message text not null,reply text,status text default 'OPEN',created_at timestamptz default now());
create table reviews(order_id uuid primary key references orders, rating int check(rating between 1 and 5), comment text not null,created_at timestamptz default now());
create table admin_logs(id uuid primary key default gen_random_uuid(), admin_id uuid references profiles,action text not null, details jsonb,created_at timestamptz default now());
create table website_settings(id uuid primary key default gen_random_uuid(),setting_key text unique not null,setting_value text not null,updated_at timestamptz default now());
insert into website_settings(setting_key,setting_value) values ('announcement',''),('banner',''),('support',''),('store','open');



-- migrations/002_guests.sql
alter table orders alter column user_id drop not null;
alter table orders add column guest_key text;
alter table orders add constraint one_owner check(num_nonnulls(user_id,guest_key)=1);
alter table support_tickets add column guest_key text;
create index guest_tickets on support_tickets(guest_key,created_at desc);



-- migrations/003_roblox.sql
-- Existing rows retain their original ID and are not retroactively verified.
alter table orders
  add column roblox_user_id bigint generated always as (roblox_id) stored,
  add column roblox_display_name text,
  add column roblox_avatar_url text,
  add column roblox_verified boolean not null default false,
  add column roblox_verified_at timestamptz,
  add constraint verified_profile_complete check (not roblox_verified or (
    roblox_id > 0 and roblox_display_name is not null and roblox_avatar_url is not null
    and roblox_verified_at is not null
  ));

create function protect_roblox_snapshot() returns trigger language plpgsql as $$
begin
  if row(new.roblox_id,new.roblox_username,new.roblox_display_name,new.roblox_avatar_url,new.roblox_verified,new.roblox_verified_at)
     is distinct from row(old.roblox_id,old.roblox_username,old.roblox_display_name,old.roblox_avatar_url,old.roblox_verified,old.roblox_verified_at)
  then raise exception 'Order recipient cannot be changed'; end if;
  return new;
end $$;
create trigger immutable_recipient before update on orders
for each row execute function protect_roblox_snapshot();



-- migrations/004_tracking.sql
-- Existing profile and browser-owned receipts retain their original owners.
alter table orders add column access_code_hash text unique;
alter table orders drop constraint one_owner;
alter table orders add constraint one_owner check(
  num_nonnulls(user_id,guest_key,access_code_hash)=1
  and (access_code_hash is null or access_code_hash ~ '^order:[a-f0-9]{64}$')
);
alter table payments add column merchant_id text;



-- migrations/005_payment_attempts.sql
-- Retain the original payments and their provider references.
alter table orders drop constraint orders_payment_status_check;
alter table orders add constraint orders_payment_status_check check
  (payment_status in ('PENDING','PAID','CANCELLED','EXPIRED','FAILED','REFUNDED'));
alter table payments drop constraint payments_status_check;
alter table payments add constraint payments_status_check check
  (status in ('PENDING','PAID','CANCELLED','EXPIRED','FAILED','REFUNDED'));
alter table payments drop constraint payments_order_id_key;
alter table payments
  add column current_attempt boolean not null default true,
  add column attempt integer not null default 1 check(attempt>0),
  add column cancel_requested_at timestamptz,
  add unique(order_id,attempt);
create unique index one_current_payment on payments(order_id) where current_attempt;



-- migrations/006_cutluy.sql
-- Existing PayWay attempts retain their provider and reference.
alter table payments
  add column external_id text,
  add column checkout_url text,
  add column expires_at timestamptz,
  add column scanned_at timestamptz,
  add constraint unique_provider_payment unique(provider,external_id);



-- migrations/007_cutluy_verification.sql
-- Retain the existing provider-neutral columns for historical attempts.
alter table payments
  add column currency text not null default 'USD' check (currency in ('USD','KHR')),
  add column approved_at timestamptz,
  add column completed_event_at timestamptz,
  add column updated_at timestamptz not null default now(),
  add column cutluy_payment_id text generated always as (case when provider='CUTLUY' then external_id end) stored,
  add column reference_id text generated always as (transaction_id) stored,
  add column payment_status text generated always as (
    case when status='PENDING' and scanned_at is not null then 'SCANNED' else status end
  ) stored;
create function public.touch_payment() returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
create trigger touch_payment before update on payments for each row execute function public.touch_payment();
alter table payments enable row level security;



-- migrations/008_robux_catalog.sql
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

-- policies.sql
-- Only guard new transitions. Existing receipts and payment attempts are preserved.
create or replace function public.require_payment_evidence() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_table_name = 'payments' then
    if new.provider='CUTLUY' and new.status='PAID' and
      (new.completed_event_at is null or new.approved_at is null or new.verified_at is null
       or new.external_id is null or new.currency <> 'USD' or not new.current_attempt) then
      raise exception 'Missing CutLuy verification evidence';
    end if;
  elsif new.payment_status='PAID' and not exists (
    select 1 from public.payments p where p.order_id=new.id and p.current_attempt
      and p.status='PAID' and p.verified_at is not null and p.amount=new.total_price
      and p.transaction_id=new.order_number || case when p.attempt=1 then '' else 'R' || p.attempt::text end
      and (p.provider='ABA PAYWAY' or (p.provider='CUTLUY' and p.currency='USD'
        and p.external_id is not null and p.approved_at is not null and p.completed_event_at is not null))
  ) then
    raise exception 'Missing verified payment for order';
  end if;
  return new;
end $$;
create trigger payment_evidence before insert or update of status on public.payments
  for each row execute function public.require_payment_evidence();
create trigger order_evidence before insert or update of payment_status on public.orders
  for each row execute function public.require_payment_evidence();
create index payments_awaiting_check on public.payments ((coalesce(checked_at,requested_at)))
  where current_attempt and status='PENDING' and requested_at is not null;

-- Supabase only. The Edge Function authenticates CutLuy before calling this RPC.
-- Record evidence and request reconciliation. Never mark an order paid here.
create or replace function public.receive_cutluy_event(
  event_type text, payment_id text, reference text, amount_usd numeric, currency_code text
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  matched public.payments%rowtype;
begin
  if event_type is null or event_type not in
    ('payment.completed','payment.scanned','payment.expired','payment.failed')
    or currency_code is distinct from 'USD' or amount_usd is null
    or amount_usd <= 0 or amount_usd <> round(amount_usd,2) then
    return false;
  end if;
  select p.* into matched from public.payments p
    join public.orders o on o.id=p.order_id
    where p.provider='CUTLUY' and p.external_id=payment_id
      and p.transaction_id=reference and p.currency=currency_code
      and p.transaction_id=o.order_number || case when p.attempt=1 then '' else 'R' || p.attempt::text end
      and p.amount=amount_usd and o.total_price=p.amount and p.requested_at is not null
    for update of p;
  if not found then return false; end if;
  if matched.status in ('PAID','REFUNDED') then return true; end if;
  if event_type='payment.completed' then
    update public.payments set completed_event_at=now(),qr=null,checked_at=null
      where id=matched.id and completed_event_at is null;
  elsif matched.current_attempt and matched.status='PENDING' then
    update public.payments set checked_at=null where id=matched.id;
  end if;
  return true;
end $$;
revoke all on function public.receive_cutluy_event(text,text,text,numeric,text) from public,anon,authenticated;
grant execute on function public.receive_cutluy_event(text,text,text,numeric,text) to service_role;
notify pgrst, 'reload schema';

-- Admin-only history. These rows do not participate in settlement or fulfillment.
create schema if not exists meow_private;
revoke all on schema meow_private from public, anon, authenticated, service_role;
create table if not exists meow_private.local_order_history (
  id uuid primary key,
  order_number text not null,
  roblox_username text not null,
  roblox_user_id bigint not null,
  roblox_verified boolean not null,
  robux_amount integer not null,
  total_price numeric(10,2) not null,
  payment_status text not null,
  order_status text not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  synced_at timestamptz not null default now()
);
alter table meow_private.local_order_history enable row level security;
revoke all on meow_private.local_order_history from public, anon, authenticated, service_role;
create index if not exists local_history_recent on meow_private.local_order_history(created_at desc);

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

alter table profiles add constraint auth_owner foreign key(id) references auth.users(id);
create function public.on_signup() returns trigger language plpgsql security definer set search_path='' as $$
begin insert into public.profiles(id,email) values(new.id,new.email); return new; end $$;
revoke execute on function public.on_signup() from public,anon,authenticated;
create trigger create_profile after insert on auth.users for each row execute function public.on_signup();
insert into profiles(id,email) select id,email from auth.users where email is not null on conflict do nothing;
do $$ declare t text; begin
foreach t in array array['profiles','sessions','products','orders','payments','telegram_notifications','telegram_updates','support_tickets','reviews','admin_logs','website_settings'] loop
execute format('alter table public.%I enable row level security',t);
execute format('revoke all on public.%I from public, anon, authenticated',t);
end loop; end $$;
grant select on products to anon,authenticated;
create policy catalog on products for select using (is_active);
grant select on profiles,support_tickets to authenticated;
create policy own_profile on profiles for select using(id=(select auth.uid()));
create policy own_ticket on support_tickets for select using(user_id=(select auth.uid()));
grant select(id,order_number,user_id,roblox_username,robux_amount,total_price,payment_status,order_status,delivery_notes,created_at,updated_at) on orders to authenticated;
create policy own_order on orders for select using(user_id=(select auth.uid()));
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values('catalog','catalog',true,2097152,array['image/png','image/jpeg','image/webp']) on conflict do nothing;


-- migrations/013_payment_attempts_view.sql
-- Read-only attempt history. The underlying payments rows retain all provider evidence.
create or replace view public.payment_attempts with (security_invoker = true) as
select id, order_id, attempt, current_attempt, provider, cutluy_payment_id,
       reference_id, amount, currency, payment_status, expires_at, scanned_at,
       approved_at, verified_at, created_at, updated_at
from public.payments;
revoke all on public.payment_attempts from public, anon, authenticated, service_role;
comment on view public.payment_attempts is 'Server-only payment history without QR payloads or checkout links.';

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

-- Compatibility names, without duplicating private codes, customer records or QR data.
create or replace view public.payment_attempts with (security_invoker=true) as
select id, order_id, attempt, current_attempt, provider, cutluy_payment_id,
  reference_id, amount, currency, payment_status, expires_at, scanned_at,
  approved_at, verified_at, created_at, updated_at, id as payment_id,
  attempt as attempt_number, payment_status as status, error_message
from public.payments;
create or replace view public.tickets with (security_invoker=true) as
select id,order_id,subject,message,status,created_at,updated_at from public.support_tickets;
revoke all on public.tickets,public.payment_attempts from public,anon,authenticated,service_role;

-- Only validated provider responses set these fields. checked_at is a retry throttle.
alter table public.payments add column if not exists provider_checked_at timestamptz;
alter table public.payments add column if not exists provider_status text
  check (provider_status in ('PENDING','SCANNED','PAID','EXPIRED','FAILED'));
create table if not exists public.cutluy_events (
  payment_id uuid not null references public.payments(id),
  event_type text not null check (event_type in ('payment.completed','payment.scanned','payment.failed','payment.expired')),
  received_at timestamptz not null default now(),
  primary key(payment_id,event_type)
);
alter table public.cutluy_events enable row level security;
revoke all on public.cutluy_events from public;
create index if not exists cutluy_events_received on public.cutluy_events(received_at desc);

revoke all on public.cutluy_events from anon,authenticated,service_role;
-- Supabase only. The Edge Function authenticates CutLuy before calling this RPC.
-- Record evidence and request reconciliation. Never mark an order paid here.
create or replace function public.receive_cutluy_event(
  event_type text, payment_id text, reference text, amount_usd numeric, currency_code text
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  matched public.payments%rowtype;
begin
  if event_type is null or event_type not in
    ('payment.completed','payment.scanned','payment.expired','payment.failed')
    or currency_code is distinct from 'USD' or amount_usd is null
    or amount_usd <= 0 or amount_usd <> round(amount_usd,2) then
    return false;
  end if;
  select p.* into matched from public.payments p
    join public.orders o on o.id=p.order_id
    where p.provider='CUTLUY' and p.external_id=payment_id
      and p.transaction_id=reference and p.currency=currency_code
      and p.transaction_id=o.order_number || case when p.attempt=1 then '' else 'R' || p.attempt::text end
      and p.amount=amount_usd and o.total_price=p.amount and p.requested_at is not null
    for update of p;
  if not found then return false; end if;
  insert into public.cutluy_events(payment_id,event_type) values(matched.id,event_type)
    on conflict do nothing;
  if matched.status in ('PAID','REFUNDED') then return true; end if;
  if event_type='payment.completed' then
    update public.payments set completed_event_at=now(),qr=null,checked_at=null
      where id=matched.id and completed_event_at is null;
  elsif matched.current_attempt and matched.status='PENDING' then
    update public.payments set checked_at=null where id=matched.id;
  end if;
  return true;
end $$;
revoke all on function public.receive_cutluy_event(text,text,text,numeric,text) from public,anon,authenticated;
grant execute on function public.receive_cutluy_event(text,text,text,numeric,text) to service_role;
notify pgrst, 'reload schema';

-- Preserve the existing store switch and any previously configured controls.
-- These switches only permit the existing server gates to run. They never authorize sales.
insert into public.website_settings(setting_key,setting_value)
values ('checkout_enabled','true'),('cutluy_enabled','true'),('payment_maintenance','false')
on conflict (setting_key) do nothing;
create index if not exists admin_payment_errors on public.admin_logs(created_at desc)
  where action='Payment error';

commit;
