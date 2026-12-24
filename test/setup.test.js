import test from "node:test"
import assert from "node:assert/strict"
import { parse } from "dotenv"
import { databaseUri, setField } from "../src/setup-lib.js"
test("Setup encodes the password once and only updates the chosen field", () => {
  const original = "CUTLUY_API_KEY=unchanged\nDATABASE_URL=\n"
  const uri = databaseUri(
    "postgresql://postgres.example:[YOUR-PASSWORD]@aws-0-region.pooler.supabase.com:5432/postgres",
    "a#@%/$:?",
  )
  const updated = parse(setField(original, "DATABASE_URL", uri))
  assert.equal(updated.CUTLUY_API_KEY, "unchanged")
  assert.equal(
    decodeURIComponent(new URL(updated.DATABASE_URL).password),
    "a#@%/$:?",
  )
  assert.equal(databaseUri(updated.DATABASE_URL), uri)
  assert.throws(() =>
    databaseUri(
      "postgresql://postgres@db.example.supabase.co:6543/postgres",
      "pw",
    ),
  )
  assert.throws(() =>
    setField(original, "DATABASE_URL", "foo\nAUTHORIZED_SALES=true"),
  )
})
