# meowstores-api

Meow Store's Node.js API handles guest orders, Roblox recipient verification, CutLuy KHQR and ABA PayWay payments, staff access, manual delivery and Telegram notifications.

## Run locally

Use Node.js 24 and npm. From the repository root run the following commands.

```sh
npm ci
npm test
npm start
```

Check [API health](http://127.0.0.1:5051/api/health) and [active packages](http://127.0.0.1:5051/api/products). Local development uses embedded PostgreSQL in `.local/` when DATABASE_URL is empty. The API has no storefront. Run the frontend separately and proxy /api to the API server.

Copy [.env.example](.env.example) to .env to customize the configuration. Keep database credentials, API keys, JWT secrets, order data and bot tokens private. The development payment switches are off by default. Live QR codes can receive money.

## Supabase

For a fresh project use [supabase-fresh.sql](database/supabase-fresh.sql) once. For existing installations apply only missing [migrations](database/migrations) in order. Configure the verified TLS database connection, project URL, publishable key and server secret. Disable public registration, create a confirmed owner in Supabase Authentication and run `npm run setup:admin` against that database.

To use a separate development profile on port 5052, put the database settings and a dedicated JWT_SECRET in .env.supabase.local and run `npm run dev:supabase`. Run `npm run admin:supabase` to set up the first admin in that profile. Migration 012 adds a private reporting view named public.all_orders. The optional local order history sync is disabled by default.

## Deployment

Use [render.yaml](render.yaml) or run `npm ci --omit=dev` and `npm start` at the repository root with NODE_ENV=production, a Supabase connection and an HTTPS FRONTEND_URL. Configure secrets in your hosting environment. The health endpoint is /api/health.

### Render with 512 MiB

Use the start command `node --max-old-space-size=192 src/server.js` to run one API process. This limits V8 old space only. Check total memory in Render metrics. Run the storefront separately and keep tests and the embedded database off the web service.

Set DATABASE_URL to the Supabase Postgres connection string, DATABASE_CA to its trusted CA certificate when needed, and FRONTEND_URL to the actual HTTPS storefront origin. Supply SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY and JWT_SECRET through Render. Leave PORT to Render. An empty or invalid FRONTEND_URL disables cross-origin browser access while keeping the API available for same-origin proxies and server requests. For a separate frontend, set FRONTEND_URL to its HTTPS origin and build the storefront with VITE_API_URL set to the API origin plus /api. The API refuses to load the embedded database on Render and uses up to four database connections per process.

Use `GET /api/admin/orders?page=1` with admin authentication for 25 orders per page. The response includes items, hasMore and history. Optional filters are search, source, payment and status. Legacy requests without a page return an array limited to the latest 100 matching orders.

- For CutLuy, configure the signed endpoint at /api/webhooks/cutluy or follow the [Supabase Edge Function guide](supabase/DEPLOY.md). Use `npm run check:khqr` to check readiness.
- Use `npm run setup:telegram` to configure staff notifications. Production must have its own environment settings.
- Keep AUTHORIZED_SALES=false until authorized for live sales and ready to accept verified payments. In production, CutLuy requires a signed completion event and an authenticated provider lookup. Robux fulfillment remains manual.

## Enable CutLuy checkout on Render

Run `npm run setup:render` locally only when authorized to enable live sales on meowstores-api.onrender.com. Register `https://meowstores-api.onrender.com/api/webhooks/cutluy` in CutLuy first. The command prompts privately for the Render API key and endpoint signing secret. It can also read RENDER_API_KEY from .env.render.local and CUTLUY_WEBHOOK_SECRET from .env.render in this directory. Keep both files private.

The helper checks the service, repository, branch and Supabase connection. When setup is incomplete it pauses sales and builds the latest main branch. Send a CutLuy webhook test when prompted. Activation requires a valid signature, a verified delivery in Render logs and checkout readiness. The helper enables sales and checks the deployed API again. A push alone does not run this command.
