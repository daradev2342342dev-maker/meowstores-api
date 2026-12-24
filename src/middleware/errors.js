import {paymentFailure} from "../payments/availability.js"
import { z } from "zod"

export function handleApiError(err, req, res, next) {
  if (res.headersSent) return next(err)
  const status =
    err.http ||
    (err instanceof z.ZodError
      ? 400
      : err.code === "23505"
        ? 409
        : err.status || 500)
  if (status >= 500) console.error("[API]", req.method, req.route?.path || "request", status, err.code || err.name)
  if (!err.http && req.method === "POST" && req.route?.path === "/orders" && status >= 500) {
    void paymentFailure(err,"orders")
    const reason = {
      "42501": "Order storage denied the write. Contact support.",
      "23503": "The selected package is no longer available.",
      "42703": "The order database needs an update. Contact support.",
      "42P01": "The order database needs an update. Contact support.",
    }[err.code]
    return res.status(status).json({code:"ORDER_WRITE_FAILED", error: reason ||
      "Could not confirm the order. Retry this checkout to recover it."})
  }
  res.status(status).json({
    error: err.http
      ? err.message
      : status === 409
        ? "Record already exists"
        : status === 400
          ? "Check the submitted fields"
          : "Request failed. Please try again.",
  })
}
