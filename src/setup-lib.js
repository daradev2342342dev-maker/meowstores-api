import { parse } from "dotenv"
import { readFileSync } from "node:fs"
export function databaseUri(input, password) {
  const url = new URL(input)
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !url.username ||
    url.search ||
    url.hash ||
    !/^(db\.[a-z0-9-]+\.supabase\.co|[a-z0-9-]+\.pooler\.supabase\.com)$/.test(
      url.hostname,
    ) ||
    (url.port && url.port !== "5432")
  )
    throw Error("Use the direct or session pooler URI on port 5432.")
  if (password) url.password = encodeURIComponent(password)
  if (
    !url.password ||
    decodeURIComponent(url.password).includes("YOUR-") ||
    decodeURIComponent(url.password).includes("[PASSWORD]")
  )
    throw Error("Database password required.")
  return url.href
}
export function setField(text, key, value) {
  if (!/^[A-Z_]+$/.test(key) || /[\r\n\0]/.test(value))
    throw Error("Invalid field")
  const line = key + "=" + value
  if (parse(line)[key] !== value)
    throw Error("Use a URL-encoded database password and single-line keys.")
  const pattern = new RegExp("^" + key + "=.*$", "gm")
  if ((text.match(pattern) || []).length > 1) throw Error("Duplicate field")
  return pattern.test(text)
    ? text.replace(pattern, () => line)
    : text.trimEnd() + "\n" + line + "\n"
}
export async function databaseState(read) {
  const [row] = await read(
    "select to_regclass('auth.users') is not null and to_regclass('storage.buckets') is not null as supabase, exists(select 1 from pg_class c join pg_namespace n on c.relnamespace=n.oid where n.nspname='public' and c.relkind in ('r','p','v','m','S','f')) as populated",
  )
  return !row.supabase ? "unsupported" : row.populated ? "existing" : "fresh"
}
export async function installFresh(read, execute) {
  if ((await databaseState(read)) !== "fresh")
    throw Error("Existing or unsupported database. No changes made.")
  await execute(
    readFileSync(
      new URL("../database/supabase-fresh.sql", import.meta.url),
      "utf8",
    ),
  )
}
