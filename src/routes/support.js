import { rateLimit } from "express-rate-limit"
import { listTickets, openTicket, reviewOrder } from "../controllers/support.js"

// Register after the guest key and order credential middleware.
export function supportRoutes(router) {
  router.get("/tickets", listTickets)
  router.post("/tickets", rateLimit({ windowMs:60000, limit:10 }), openTicket)
  router.post("/reviews", rateLimit({ windowMs:60000, limit:10 }), reviewOrder)
}
