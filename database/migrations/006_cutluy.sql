-- Existing PayWay attempts retain their provider and reference.
alter table payments
  add column external_id text,
  add column checkout_url text,
  add column expires_at timestamptz,
  add column scanned_at timestamptz,
  add constraint unique_provider_payment unique(provider,external_id);
