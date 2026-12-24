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
