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
