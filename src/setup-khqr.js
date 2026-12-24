import { readFileSync, existsSync, writeFileSync, renameSync } from "node:fs"
import { terminal, ask } from "./terminal.js"
import { randomBytes } from "node:crypto"
import { parse } from "dotenv"
import postgres from "postgres"
import {
  databaseState,
  databaseUri,
  installFresh,
  setField,
} from "./setup-lib.js"
import { fileURLToPath } from "node:url"

const file = fileURLToPath(new URL("../.env", import.meta.url))
let source = readFileSync(
  existsSync(file) ? file : file + ".example",
  "utf8",
).replaceAll("\r\n", "\n")
function save(key, value) {
  const updated = setField(source, key, value)
  const temp = file + "." + randomBytes(8).toString("hex")
  writeFileSync(temp, updated, { mode: 0o600, flag: "wx" })
  renameSync(temp, file)
  source = updated
}
async function field(key, label, secret = true, valid = () => true) {
  for (;;) {
    const value = await ask(
      label + (parse(source)[key] ? " [set]" : ""),
      secret,
    )
    if (!value) return
    if (valid(value)) {
      save(key, value)
      return
    }
    console.log("Invalid value. Try again or press Enter to skip.")
  }
}
async function database() {
  console.log(
    "\n1. Open https://supabase.com/dashboard and choose your store project.",
  )
  console.log(
    "In Connect, copy the session pooler URI on port 5432 with the password placeholder intact.",
  )
  const raw = await ask("Postgres connection URI", true)
  if (raw) {
    const password = await ask(
      "Database password, plain text. Skip only if already encoded in URI",
      true,
    )
    try {
      save("DATABASE_URL", databaseUri(raw, password))
    } catch {
      console.log(
        "Could not validate the Supabase URI. Existing database settings retained.",
      )
      return
    }
  }
  await field(
    "SUPABASE_URL",
    "Project URL, https://PROJECT.supabase.co",
    false,
    (x) => /^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(x),
  )
  await field("SUPABASE_ANON_KEY", "Publishable key or legacy anon key")
  await field(
    "SUPABASE_SERVICE_ROLE_KEY",
    "Secret key or legacy service_role key",
  )
  const env = parse(source)
  if (!env.DATABASE_URL) return
  const db = postgres(databaseUri(env.DATABASE_URL), {
    max: 1,
    prepare: false,
    connect_timeout: 10,
    ssl: {
      rejectUnauthorized: true,
      ...(env.DATABASE_CA
        ? { ca: env.DATABASE_CA.replaceAll("\\n", "\n") }
        : {}),
    },
  })
  try {
    const read = (sql) => db.unsafe(sql)
    const state = await databaseState(read)
    if (state === "existing") {
      console.log(
        "Existing public database objects detected. Skipping installation. Apply only missing migrations.",
      )
      return
    }
    if (state !== "fresh") {
      console.log("Supabase schemas missing. Skipping installation.")
      return
    }
    console.log(
      "Fresh database detected. This installs store tables, RLS, sample prices, an Auth trigger and catalog bucket.",
    )
    if ((await ask("Type INSTALL to initialize this project")) !== "INSTALL")
      return
    await installFresh(read, (sql) => db.unsafe(sql))
    console.log("Store schema installed.")
  } catch (e) {
    console.log(
      "Database check or install failed. Check role, TLS certificate and connection details.",
      /^[A-Z0-9_]+$/.test(e.code || "") ? e.code : "",
    )
  } finally {
    await db.end({ timeout: 2 })
  }
}
async function setup() {
  if (!process.stdin.isTTY) {
    console.log("Run npm run setup:khqr in an interactive terminal.")
    return
  }
  console.log(
    "Meow Store | Enter keeps the current value or skips a blank field. Changes save to .env.",
  )
  console.log(
    "Live sales stay disabled until you explicitly configure AUTHORIZED_SALES.",
  )
  for (const key of ["JWT_SECRET", "TELEGRAM_WEBHOOK_SECRET"])
    if (!parse(source)[key]) save(key, randomBytes(40).toString("hex"))
  await database()
  console.log(
    "\n2. Deploy the Express API. Use the HTTPS backend origin, without /api or a trailing slash.",
  )
  await field("PUBLIC_API_URL", "Public API origin", false, (x) =>
    /^https:\/\/[a-z0-9.-]+\.[a-z]+$/i.test(x),
  )
  const origin = parse(source).PUBLIC_API_URL
  console.log("CutLuy dashboard > Webhooks > Add endpoint")
  console.log((origin || "https://YOUR-BACKEND") + "/api/webhooks/cutluy")
  console.log(
    "Enable payment.completed, payment.scanned, payment.expired and payment.failed. Set your payment link to USD.",
  )
  await field("CUTLUY_WEBHOOK_SECRET", "Signing secret for this endpoint")
  await field(
    "CUTLUY_API_KEY",
    "New CutLuy API key after rotating the exposed key",
  )
  console.log("\n3. Configure the private Telegram notifications.")
  await field("TELEGRAM_BOT_TOKEN", "Telegram bot token")
  await field("TELEGRAM_GROUP_ID", "Negative numeric group ID", false, (x) =>
    /^-\d+$/.test(x),
  )
  await field(
    "TELEGRAM_ADMIN_IDS",
    "Optional private admin IDs separated by commas",
    false,
    (x) => /^\d+(\s*,\s*\d+)*$/.test(x),
  )
  console.log(
    "Copy settings to the deployed backend environment too. Restart the API, then run npm run check:khqr.",
  )
}
try {
  await setup()
} catch {
  console.error(
    "Setup stopped. Check file permissions and values. Secrets are hidden.",
  )
  process.exitCode = 1
} finally {
  terminal.close()
}
