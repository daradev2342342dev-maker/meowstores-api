import "dotenv/config"
import postgres from "postgres"
import { readFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { createClient } from "@supabase/supabase-js"
export const env = process.env
if (!env.JWT_SECRET) env.JWT_SECRET = env.ADMIN_SESSION_SECRET || ""
// Never load the embedded WebAssembly database on a hosted instance.
if (env.RENDER === "true" || env.RENDER_SERVICE_ID) env.NODE_ENV = "production"
export const local = !env.DATABASE_URL?.trim()
if (env.NODE_ENV === "production") {
  if (local) throw Error("Set DATABASE_URL to the Supabase Postgres connection string")
}
if (!local && (!env.JWT_SECRET || env.JWT_SECRET.length < 32))
  throw Error("Set JWT_SECRET")
export const key = env.JWT_SECRET || randomBytes(48).toString("hex")
const options = {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  },
}
export const authClient = () =>
  createClient(env.SUPABASE_URL, env.SUPABASE_ANON_KEY, options)
export const storage = local
  ? null
  : createClient(
      env.SUPABASE_URL,
      env.SUPABASE_SERVICE_ROLE_KEY,
      options,
    ).storage.from("catalog")
export function ensure(ok, message = "Invalid request", status = 400) {
  if (!ok) throw Object.assign(Error(message), { http: status })
}
let db
const query =
  (conn) =>
  async (sql, ...params) =>
    local ? (await conn.query(sql, params)).rows : conn.unsafe(sql, params)
if (local) {
  const { PGlite } = await import("@electric-sql/pglite")
  db = new PGlite(env.NODE_ENV === "test" ? "memory://" : "./.local")
  if (
    !(await query(db)("select to_regclass('public.profiles') as ready"))[0]
      .ready
  ) {
    await db.exec(
      "begin;" +
        readFileSync(
          new URL("../database/migrations/001_store.sql", import.meta.url),
          "utf8",
        ) +
        "create table credentials(id uuid primary key references profiles,hash text not null);commit;",
    )
  }
  if (
    !(
      await query(db)(
        "select 1 from information_schema.columns where table_schema='public' and table_name='orders' and column_name='guest_key'",
      )
    ).length
  ) {
    await db.exec(
      "begin;" +
        readFileSync(
          new URL("../database/migrations/002_guests.sql", import.meta.url),
          "utf8",
        ) +
        "commit;",
    )
  }
  if (
    !(
      await query(db)(
        "select 1 from information_schema.columns where table_schema='public' and table_name='orders' and column_name='roblox_verified'",
      )
    ).length
  ) {
    await db.exec(
      "begin;" +
        readFileSync(
          new URL("../database/migrations/003_roblox.sql", import.meta.url),
          "utf8",
        ) +
        "commit;",
    )
  }
  if (
    !(
      await query(db)(
        "select 1 from information_schema.columns where table_schema='public' and table_name='orders' and column_name='access_code_hash'",
      )
    ).length
  ) {
    await db.exec(
      "begin;" +
        readFileSync(
          new URL(
            "../database/migrations/004_tracking.sql",
            import.meta.url,
          ),
          "utf8",
        ) +
        "commit;",
    )
  }
  if (
    !(
      await query(db)(
        "select 1 from information_schema.columns where table_schema='public' and table_name='payments' and column_name='current_attempt'",
      )
    ).length
  ) {
    await db.exec(
      "begin;" +
        readFileSync(
          new URL(
            "../database/migrations/005_payment_attempts.sql",
            import.meta.url,
          ),
          "utf8",
        ) +
        "commit;",
    )
  }
  if (
    !(
      await query(db)(
        "select 1 from information_schema.columns where table_schema='public' and table_name='payments' and column_name='external_id'",
      )
    ).length
  ) {
    await db.exec(
      "begin;" +
        readFileSync(
          new URL("../database/migrations/006_cutluy.sql", import.meta.url),
          "utf8",
        ) +
        "commit;",
    )
  }
  if (
    !(
      await query(db)(
        "select 1 from information_schema.columns where table_schema='public' and table_name='payments' and column_name='completed_event_at'",
      )
    ).length
  ) {
    await db.exec(
      "begin;" +
        readFileSync(
          new URL(
            "../database/migrations/007_cutluy_verification.sql",
            import.meta.url,
          ),
          "utf8",
        ) +
        "commit;",
    )
  }
  // Apply catalog changes once so later admin edits survive restarts.
  await db.exec(
    "create table if not exists local_migrations (name text primary key)",
  )
  for (const file of ["008_robux_catalog.sql", "009_payment_verification.sql", "014_store_fields.sql", "016_provider_checks.sql", "018_checkout_controls.sql"]) {
    await db.transaction(async (t) => {
      const added = await t.query(
        "insert into local_migrations(name) values ($1) on conflict do nothing returning name",
        [file],
      )
      if (added.rows.length)
        await t.exec(
          readFileSync(
            new URL("../database/migrations/" + file, import.meta.url),
            "utf8",
          ),
        )
    })
  }
  await db.exec(readFileSync(new URL("./local-cutluy.sql", import.meta.url), "utf8"))
} else
  db = postgres(env.DATABASE_URL, {
    max: 4,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,
    ssl: {
      rejectUnauthorized: true,
      ...(env.DATABASE_CA
        ? { ca: env.DATABASE_CA.replaceAll("\\n", "\n") }
        : {}),
    },
  })
export const q = query(db),
  tx = (fn) =>
    local ? db.transaction((t) => fn(query(t))) : db.begin((t) => fn(query(t)))
export async function khqrSchemaReady(read = q) {
  const [ledger] =
    await read(`select count(*)=3 and bool_and(relrowsecurity) as protected
    from pg_class where oid in (to_regclass('public.payments'),to_regclass('public.orders'),to_regclass('public.cutluy_events'))`)
  const [columns] =
    await read(`select count(*)=11 as ready from information_schema.columns
    where table_schema='public' and table_name='payments' and column_name in
    ('provider_status','provider_checked_at','current_attempt','external_id','cutluy_payment_id','currency','checkout_url','scanned_at','expires_at','approved_at','completed_event_at')`)
  return ledger.protected && columns.ready
}
export const close = () => (local ? db.close() : db.end())
export async function log(t, id, action, details) {
  await t(
    "insert into admin_logs(admin_id,action,details) values($1,$2,$3::text::jsonb)",
    id,
    action,
    JSON.stringify(details),
  )
}
export const publicOrder =
  "o.id,o.order_number,o.roblox_username,o.roblox_id,o.roblox_user_id,o.roblox_display_name,o.roblox_avatar_url,o.roblox_verified,o.roblox_verified_at,o.robux_amount,o.total_price,o.payment_status,o.order_status,o.created_at,o.updated_at,o.delivery_notes,p.provider,p.currency,p.external_id,p.expires_at,p.scanned_at,(p.approved_at is not null and p.completed_event_at is null and p.status='PENDING') as awaiting_webhook,(p.completed_event_at is not null or p.approved_at is not null) as confirming,p.transaction_id,p.verified_at,p.requested_at,p.cancel_requested_at,o.product_id"
export const join =
  " from orders o join payments p on p.order_id=o.id and p.current_attempt "
export const metrics =
  "select count(*) as orders,(select count(*) from profiles) customers,count(*) filter(where payment_status='PENDING') pending,count(*) filter(where payment_status='PAID') paid,count(*) filter(where order_status='PROCESSING') processing,count(*) filter(where order_status='COMPLETED') completed,coalesce(sum(total_price) filter(where payment_status='PAID'),0) revenue,coalesce(sum(robux_amount) filter(where payment_status='PAID'),0) robux from orders"
export function canDeliver(payment, from, to) {
  return (
    payment === "PAID" &&
    (
      {
        PAID: ["PROCESSING", "CANCELLED"],
        PROCESSING: ["COMPLETED", "CANCELLED"],
      }[from] || []
    ).includes(to)
  )
}
export async function deliver(t, number, input, actor) {
  const [o] = await t(
    "select * from orders where order_number=$1 for update",
    number,
  )
  ensure(o, "Unknown order", 404)
  const status = input.status || o.order_status
  if (input.status)
    ensure(
      canDeliver(o.payment_status, o.order_status, status),
      "Invalid delivery transition",
      409,
    )
  await t(
    "update orders set order_status=$1,delivery_notes=$2,internal_notes=$3,updated_at=now() where id=$4",
    status,
    input.delivery_notes ?? o.delivery_notes,
    input.internal_notes ?? o.internal_notes,
    o.id,
  )
  await log(t, actor.id || null, "Order " + number, { ...input, ...actor })
}
