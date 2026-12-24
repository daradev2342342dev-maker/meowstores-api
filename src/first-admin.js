import { ensure, log } from "./db.js"

export async function grantFirstAdmin(t, id, email) {
  await t("lock table public.profiles in share row exclusive mode")
  const [owner] = await t(
    `select p.id, p.role from public.profiles p join auth.users u on u.id=p.id
     where p.id=$1 and lower(p.email)=$2 and lower(u.email)=$2 and u.email_confirmed_at is not null`,
    id, email,
  )
  ensure(owner, "No matching confirmed profile. Check the project and database migrations.")
  if (owner.role === "admin") return
  ensure(!(await t("select id from public.profiles where role='admin' limit 1")).length,
    "An admin already exists. Use Admin Management for additional staff.")
  await t("delete from public.sessions where user_id=$1", owner.id)
  await t("update public.profiles set role='admin' where id=$1", owner.id)
  await log(t, owner.id, "Supabase admin bootstrap", {})
}
