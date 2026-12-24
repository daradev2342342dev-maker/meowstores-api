alter table orders alter column user_id drop not null;
alter table orders add column guest_key text;
alter table orders add constraint one_owner check(num_nonnulls(user_id,guest_key)=1);
alter table support_tickets add column guest_key text;
create index guest_tickets on support_tickets(guest_key,created_at desc);
