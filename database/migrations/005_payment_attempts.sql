-- Retain the original payments and their provider references.
alter table orders drop constraint orders_payment_status_check;
alter table orders add constraint orders_payment_status_check check
  (payment_status in ('PENDING','PAID','CANCELLED','EXPIRED','FAILED','REFUNDED'));
alter table payments drop constraint payments_status_check;
alter table payments add constraint payments_status_check check
  (status in ('PENDING','PAID','CANCELLED','EXPIRED','FAILED','REFUNDED'));
alter table payments drop constraint payments_order_id_key;
alter table payments
  add column current_attempt boolean not null default true,
  add column attempt integer not null default 1 check(attempt>0),
  add column cancel_requested_at timestamptz,
  add unique(order_id,attempt);
create unique index one_current_payment on payments(order_id) where current_attempt;
