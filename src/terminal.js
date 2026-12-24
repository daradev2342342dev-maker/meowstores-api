import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
let muted = false
const output = new Writable({
  write(chunk, encoding, done) {
    if (!muted) process.stdout.write(chunk)
    done()
  },
})
export const terminal = createInterface({
  input: process.stdin,
  output,
  terminal: true,
  historySize: 0,
})
export async function ask(label, secret = false) {
  process.stdout.write(label + (secret ? " (hidden)" : "") + " > ")
  muted = secret
  try {
    return (await terminal.question("")).trim()
  } finally {
    if (muted) process.stdout.write("\n")
    muted = false
  }
}
