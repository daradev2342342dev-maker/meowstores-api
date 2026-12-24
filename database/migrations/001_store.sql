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
