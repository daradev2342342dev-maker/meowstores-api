-- Existing profile and browser-owned receipts retain their original owners.
alter table orders add column access_code_hash text unique;
alter table orders drop constraint one_owner;
alter table orders add constraint one_owner check(
  num_nonnulls(user_id,guest_key,access_code_hash)=1
  and (access_code_hash is null or access_code_hash ~ '^order:[a-f0-9]{64}$')
);
alter table payments add column merchant_id text;
