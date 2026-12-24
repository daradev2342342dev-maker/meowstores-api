// Explicitly select Supabase before dotenv loads shared backend settings.
import { readFileSync } from "node:fs"
import { parse } from "dotenv"
import { databaseUri } from "./setup-lib.js"

const actions = {
  server: "./server.js",
  admin: "./setup-admin.js",
  check: "./check-khqr.js",
}
const action = process.argv[2]
try {
  if (!Object.hasOwn(actions, action)) throw Error()
  const profile = parse(readFileSync(new URL("../.env.supabase.local", import.meta.url)))
  if (!profile.JWT_SECRET) profile.JWT_SECRET = profile.ADMIN_SESSION_SECRET || ""
  const project = new URL(profile.SUPABASE_URL)
  const db = new URL(databaseUri(profile.DATABASE_URL))
  const ref = project.hostname.split(".")[0]
  if (project.origin !== "https://" + ref + ".supabase.co" ||
      !(db.hostname === "db." + project.hostname ||
        (db.hostname.endsWith(".pooler.supabase.com") && db.username === "postgres." + ref)) ||
      !profile.SUPABASE_ANON_KEY || !profile.SUPABASE_SERVICE_ROLE_KEY ||
      !(profile.JWT_SECRET?.length >= 32)) throw Error()
  Object.assign(process.env, profile, {
    NODE_ENV: "development", PORT: "5052", FRONTEND_URL: "http://127.0.0.1:5174",
    CUTLUY_LOCAL_QR: "false", CUTLUY_LOCAL_LOOKUP: "false",
  })
} catch {
  console.error("Check .env.supabase.local for the project URL, matching database URI, API keys and JWT secret.")
  process.exit(1)
}
await import(actions[action])
