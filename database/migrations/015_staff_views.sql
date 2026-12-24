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
