-- Read-only attempt history. The underlying payments rows retain all provider evidence.
create or replace view public.payment_attempts with (security_invoker = true) as
select id, order_id, attempt, current_attempt, provider, cutluy_payment_id,
       reference_id, amount, currency, payment_status, expires_at, scanned_at,
       approved_at, verified_at, created_at, updated_at
from public.payments;
revoke all on public.payment_attempts from public, anon, authenticated, service_role;
comment on view public.payment_attempts is 'Server-only payment history without QR payloads or checkout links.';
