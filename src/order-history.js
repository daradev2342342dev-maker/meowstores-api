import { readFileSync } from "node:fs"
import { parse } from "dotenv"
import postgres from "postgres"
import { databaseUri } from "./setup-lib.js"

// Use exact timestamps, including PostgreSQL microseconds, for the local checkpoint.
// A change made while the upload is in flight remains eligible for the next batch.
export async function syncBatch(read, write, project) {
  const batch = await read(
    `select o.id,o.order_number,o.roblox_username,o.roblox_user_id::text,
      o.roblox_verified,o.robux_amount,o.total_price::text,o.payment_status,o.order_status,
      o.created_at::text,o.updated_at::text
     from orders o left join history_checkpoints c on c.id=o.id and c.project=$1
     where c.updated_at is distinct from o.updated_at
     order by o.updated_at,o.id limit 100`, project)
  if (!batch.length) return 0
  const payload = JSON.stringify(batch)
  await write(
    `insert into meow_private.local_order_history as h
       (id,order_number,roblox_username,roblox_user_id,roblox_verified,robux_amount,
        total_price,payment_status,order_status,created_at,updated_at)
     select id,order_number,roblox_username,roblox_user_id,roblox_verified,robux_amount,
        total_price,payment_status,order_status,created_at,updated_at
     from jsonb_to_recordset($1::text::jsonb) as r(
       id uuid,order_number text,roblox_username text,roblox_user_id bigint,
       roblox_verified boolean,robux_amount int,total_price numeric,
       payment_status text,order_status text,created_at timestamptz,updated_at timestamptz)
     on conflict(id) do update set payment_status=excluded.payment_status,
       order_status=excluded.order_status,updated_at=excluded.updated_at,synced_at=now()
     where h.updated_at < excluded.updated_at`, payload)
  await read(
    `insert into history_checkpoints(project,id,updated_at)
     select $1,id,updated_at from jsonb_to_recordset($2::text::jsonb)
       as version(id uuid,updated_at timestamptz)
     on conflict(project,id) do update set updated_at=excluded.updated_at`,
    project, payload)
  return batch.length
}

export function startHistorySync(read, project) {
  let remote
  let ready = false
  async function tick() {
    let delay = 10000
    try {
      if (!remote) {
        const config = parse(readFileSync(new URL("../.env.supabase.local", import.meta.url)))
        const url = new URL(databaseUri(config.DATABASE_URL))
        if (!/^[a-z0-9]+$/.test(project) ||
            config.SUPABASE_URL !== "https://" + project + ".supabase.co" ||
            !(url.hostname === "db." + project + ".supabase.co" ||
              (url.hostname.endsWith(".pooler.supabase.com") && url.username === "postgres." + project)))
          throw Error("Project mismatch")
        remote = postgres(url.href, { max: 1, prepare: false, connect_timeout: 10, idle_timeout: 30,
          ssl: { rejectUnauthorized: true, ...(config.DATABASE_CA
            ? { ca: config.DATABASE_CA.replaceAll("\\n", "\n") } : {}) } })
      }
      if (!ready) {
        await read(`create table if not exists history_checkpoints(
          project text not null,id uuid not null, updated_at timestamptz not null,primary key(project,id))`)
        ready = true
      }
      const count = await syncBatch(read, (sql, data) => remote.unsafe(sql, [data]), project)
      if (count === 100) delay = 100
    } catch (error) {
      console.warn("Order history sync deferred", error.code || error.name)
      delay = 30000
    }
    setTimeout(tick, delay).unref()
  }
  void tick()
}
