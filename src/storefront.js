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

export function rootHandler(home) {
  const target = home && new URL(home)
  return (req, res) => {
    res.set("Cache-Control", "no-store")
    if (target && target.host !== req.get("host")?.toLowerCase())
      return res.redirect(302, target.href)
    res.json({ service: "Meow Store API", health: "/api/health", products: "/api/products" })
  }
}
