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
