-- Preserve the existing store switch and any previously configured controls.
-- These switches only permit the existing server gates to run. They never authorize sales.
insert into public.website_settings(setting_key,setting_value)
values ('checkout_enabled','true'),('cutluy_enabled','true'),('payment_maintenance','false')
on conflict (setting_key) do nothing;
create index if not exists admin_payment_errors on public.admin_logs(created_at desc)
  where action='Payment error';
