// Missing or malformed settings must never grant cross-origin access.
export function storefrontOrigin(value) {
  const raw = value?.trim()
  if (!raw || !/^https:\/\/[^/?#@\\\s*]+\/?$/i.test(raw)) return null
  try {
    return new URL(raw).origin
  } catch {
    return null
  }
}
