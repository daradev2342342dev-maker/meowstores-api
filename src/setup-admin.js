import "dotenv/config"
import { z } from "zod"
import { ask, terminal } from "./terminal.js"

async function setup() {
  if (!process.env.DATABASE_URL) {
    console.log("Local mode. Stop the API before running node src/local-admin.js your-email@example.com from backend, then restart it.")
    return
  }
  const { grantFirstAdmin } = await import("./first-admin.js")
  const { authClient, tx, close, ensure } = await import("./db.js")
  try {
    console.log("Use a confirmed owner account you created in Supabase Authentication.")
    const email = z.email().toLowerCase().parse(await ask("Owner email"))
    const password = await ask("Owner password", true)
    ensure(password.length >= 10 && Buffer.byteLength(password) <= 72,
      "Choose a password with at least 10 characters and at most 72 bytes in Supabase.")
    const client = authClient()
    const { data, error } = await client.auth.signInWithPassword({ email, password })
    ensure(!error && data.user, "Supabase login failed. Check the project, credentials and email confirmation.")
    await client.auth.signOut({ scope: "local" })
    await tx((t) => grantFirstAdmin(t, data.user.id, email))
    console.log("Admin ready. Sign in at /admin with your Supabase email and password.")
  } finally {
    await close()
  }
}
try {
  await setup()
} catch (error) {
  console.error(error.http ? error.message : "Setup failed. Check your email format, backend configuration and Supabase schema.")
  process.exitCode = 1
} finally {
  terminal.close()
}
