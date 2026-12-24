export function findPair(updates, privateCommand, groupCommand) {
  const messages = updates
    .map((u) => u.message)
    .filter(
      (m) => m?.from && !m.from.is_bot && !m.forward_origin && !m.sender_chat,
    )
  const privateChat = messages.find(
    (m) =>
      m.chat.type === "private" &&
      m.from.id === m.chat.id &&
      m.text === privateCommand,
  )
  if (!privateChat) return null
  const group = messages.find(
    (m) =>
      ["group", "supergroup"].includes(m.chat.type) &&
      m.from.id === privateChat.from.id &&
      m.text === groupCommand,
  )
  if (!group) return null
  return { admin: String(privateChat.chat.id), group: String(group.chat.id) }
}
