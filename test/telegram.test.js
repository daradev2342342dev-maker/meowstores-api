import test from "node:test"
import assert from "node:assert/strict"
import { findPair } from "../src/telegram/pairing.js"
test("Pair Telegram only when the same person supplies both challenges", () => {
  const privateMessage = {
    message: {
      text: "/start private",
      from: { id: 123 },
      chat: { id: 123, type: "private" },
    },
  }
  const group = {
    message: {
      text: "/link@bot group",
      from: { id: 123 },
      chat: { id: -987, type: "supergroup" },
    },
  }
  const pair = (a, b) => findPair([a, b], "/start private", "/link@bot group")
  assert.deepEqual(pair(privateMessage, group), { admin: "123", group: "-987" })
  for (const fields of [
    { from: { id: 321 } },
    { forward_origin: {} },
    { text: "other" },
    { sender_chat: {} },
  ])
    assert.equal(
      pair(privateMessage, { message: { ...group.message, ...fields } }),
      null,
    )
  assert.equal(pair(group, group), null)
})
