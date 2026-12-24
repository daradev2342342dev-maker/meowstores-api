-- Existing rows retain their original ID and are not retroactively verified.
alter table orders
  add column roblox_user_id bigint generated always as (roblox_id) stored,
  add column roblox_display_name text,
  add column roblox_avatar_url text,
  add column roblox_verified boolean not null default false,
  add column roblox_verified_at timestamptz,
  add constraint verified_profile_complete check (not roblox_verified or (
    roblox_id > 0 and roblox_display_name is not null and roblox_avatar_url is not null
    and roblox_verified_at is not null
  ));

create function protect_roblox_snapshot() returns trigger language plpgsql as $$
begin
  if row(new.roblox_id,new.roblox_username,new.roblox_display_name,new.roblox_avatar_url,new.roblox_verified,new.roblox_verified_at)
     is distinct from row(old.roblox_id,old.roblox_username,old.roblox_display_name,old.roblox_avatar_url,old.roblox_verified,old.roblox_verified_at)
  then raise exception 'Order recipient cannot be changed'; end if;
  return new;
end $$;
create trigger immutable_recipient before update on orders
for each row execute function protect_roblox_snapshot();
