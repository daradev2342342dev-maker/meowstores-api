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
