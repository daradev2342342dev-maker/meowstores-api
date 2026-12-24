-- Run with psql from this directory against a fresh Supabase database
\set ON_ERROR_STOP on
begin;
\ir migrations/001_store.sql
\ir migrations/002_guests.sql
\ir migrations/003_roblox.sql
\ir migrations/004_tracking.sql
\ir migrations/005_payment_attempts.sql
\ir migrations/006_cutluy.sql
\ir migrations/007_cutluy_verification.sql
\ir migrations/008_robux_catalog.sql
\ir migrations/009_payment_verification.sql
\ir migrations/010_cutluy_edge.sql
\ir migrations/011_local_order_history.sql
\ir migrations/012_all_orders.sql
\ir migrations/013_payment_attempts_view.sql
\ir migrations/014_store_fields.sql
\ir migrations/015_staff_views.sql
\ir migrations/016_provider_checks.sql
\ir migrations/017_edge_events.sql
\ir migrations/018_checkout_controls.sql
\ir policies.sql
commit;
