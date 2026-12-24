import { z } from "zod"
import { q, ensure } from "../db.js"

export async function listTickets(req,res) {
  res.json(await q(
    "select id,subject,message,reply,status,created_at,updated_at from support_tickets where guest_key=$1 order by created_at desc",
    req.guest,
  ))
}

export async function openTicket(req,res) {
  const p = z
    .object({
      subject: z.string().trim().min(1).max(120),
      message: z.string().trim().min(1).max(2000),
    })
    .parse(req.body)
  await q(
    "insert into support_tickets(guest_key,subject,message) values($1,$2,$3)",
    req.guest,
    p.subject,
    p.message,
  )
  res.status(201).json({created:true})
}

export async function reviewOrder(req,res) {
  const p = z
    .object({
      order_id: z.uuid(),
      rating: z.int().min(1).max(5),
      comment: z.string().trim().min(1).max(400),
    })
    .parse(req.body)
  ensure(
    (
      await q(
        "insert into reviews(order_id,rating,comment,created_at) select id,$1,$2,now() from orders where id=$3 and coalesce(access_code_hash,guest_key)=$4 and order_status='COMPLETED' returning order_id",
        p.rating,
        p.comment,
        p.order_id,
        req.guest,
      )
    ).length,
    "Only completed orders can be reviewed.",
  )
  res.status(201).json({created:true})
}
