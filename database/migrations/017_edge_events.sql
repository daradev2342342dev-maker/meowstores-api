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
