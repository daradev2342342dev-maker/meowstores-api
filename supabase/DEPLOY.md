# CutLuy webhook deployment

1. In Supabase Dashboard open Edge Functions and create a function in the editor named `cutluy-webhook`. Replace index.ts with the entire [function file](functions/cutluy-webhook/index.ts). Disable gateway JWT verification for this function only. CutLuy authenticates each request with a signed body. Deploy it.
2. In CutLuy Dashboard add the endpoint `https://YOUR_PROJECT_REF.supabase.co/functions/v1/cutluy-webhook`. Subscribe to payment.completed, payment.scanned, payment.expired and payment.failed. Keep the payment link currency in USD.
3. Save the signing secret issued for this endpoint as `CUTLUY_WEBHOOK_SECRET` under Supabase Edge Function Secrets. Keep the project URL and service role key supplied by the Edge runtime. Do not paste any keys into index.ts.
4. Run npm run setup:edge on the store computer. Paste that same signing secret at the hidden prompt. It checks a signed nonce without creating an order. It only updates .env.supabase.local after the endpoint answers correctly.
5. Keep the Express backend running. It checks the transaction independently against CutLuy, updates the order and queues the Telegram alerts. For deployment set CUTLUY_WEBHOOK_MODE=supabase and configure the same backend credentials. Run npm run check:supabase in the repository root. Only set AUTHORIZED_SALES=true when authorized and ready for sales. Restart the API after any changes.

The SQL function in migration 010 is installed once on an existing project through 009. It is included in supabase-fresh.sql for new projects. Never rerun the fresh installer on an existing store. A signed webhook alone cannot mark an order paid.
