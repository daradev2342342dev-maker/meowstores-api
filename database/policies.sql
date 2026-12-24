alter table profiles add constraint auth_owner foreign key(id) references auth.users(id);
create function public.on_signup() returns trigger language plpgsql security definer set search_path='' as $$
begin insert into public.profiles(id,email) values(new.id,new.email); return new; end $$;
revoke execute on function public.on_signup() from public,anon,authenticated;
create trigger create_profile after insert on auth.users for each row execute function public.on_signup();
insert into profiles(id,email) select id,email from auth.users where email is not null on conflict do nothing;
do $$ declare t text; begin
foreach t in array array['profiles','sessions','products','orders','payments','telegram_notifications','telegram_updates','support_tickets','reviews','admin_logs','website_settings'] loop
execute format('alter table public.%I enable row level security',t);
execute format('revoke all on public.%I from public, anon, authenticated',t);
end loop; end $$;
grant select on products to anon,authenticated;
create policy catalog on products for select using (is_active);
grant select on profiles,support_tickets to authenticated;
create policy own_profile on profiles for select using(id=(select auth.uid()));
create policy own_ticket on support_tickets for select using(user_id=(select auth.uid()));
grant select(id,order_number,user_id,roblox_username,robux_amount,total_price,payment_status,order_status,delivery_notes,created_at,updated_at) on orders to authenticated;
create policy own_order on orders for select using(user_id=(select auth.uid()));
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values('catalog','catalog',true,2097152,array['image/png','image/jpeg','image/webp']) on conflict do nothing;
