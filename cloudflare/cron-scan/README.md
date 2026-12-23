# Cloudflare Cron Triggers for cyang-doclinks background jobs

This Worker runs on Cloudflare Cron Triggers and calls your Next.js cron endpoints on `cyang.io`.

Current schedules:
- `*/10 * * * *`
  - every 10 minutes -> `/api/cron/scan`
  - every 10 minutes -> `/api/cron/webhooks`
  - every 30 minutes -> `/api/cron/key-rotation`
- `5 6 * * *`
  - daily at 06:05 UTC -> `/api/cron/nightly`
- `17 2 * * *`
  - daily at 02:17 UTC -> `/api/cron/retention`

Notes:
- `/api/cron/nightly` already runs the aggregate and billing-maintenance work, so those jobs are no longer scheduled separately from Cloudflare.
- Keep the ten-minute trigger. In Vercel production, authenticated calls from this Worker check both queues in Postgres at :00 and :30 UTC alongside key rotation. The intermediate ticks can skip a verified empty queue. Manual calls continue to process normally.

### Queue activity hints

DocLinks reserves the private R2 keys `.doclinks-internal/cron-v1/scan` and `.doclinks-internal/cron-v1/webhooks`, outside the upload prefix. Each holds a random version and, only after a successful empty-queue check, the deployment and half-hour slot. No document data or credentials belong there. No additional Worker configuration or bucket is required.

Each application enqueue (including administrative retries and test deliveries) replaces its marker. New queue writers must call `signalQueueWork` after committing. Running jobs and delayed retries keep normal polling. A missing, stale or unreadable marker triggers the regular database check. If a signal fails or a row is inserted outside the application, the next half-hour sweep picks up the work when the scheduler and database are available. Pending documents stay blocked until verified clean. The normal cron endpoints return `skipped: "idle_queue"` for a skipped tick. Those ticks do not create a database heartbeat.

To verify, look for successful full runs twice an hour, intermediate idle responses on empty queues, and normal processing after a new enqueue. Monitor the Vercel logs for queue hint warnings. Reverting the app change restores full ten-minute checks without a database migration.

## What you need to do in the app (cyang-doclinks)

1) **Remove Vercel cron** from `vercel.json` (Vercel Hobby plan deploys fail if crons run more than daily).
   - Delete the `crons` block.

2) Make sure your scan endpoint requires a secret, e.g. in your Next.js route:

```ts
const auth = req.headers.get("authorization") || "";
if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
  return new Response("Unauthorized", { status: 401 });
}
```

3) Set `CRON_SECRET` in **Vercel** Environment Variables.

## Deploy the Cloudflare Worker

From this folder (`cloudflare/cron-scan`):

```bash
npm i
npx wrangler login
npx wrangler secret put CRON_SECRET
npx wrangler deploy
```

### Optional settings
- Update `TARGET_WEBHOOKS_URL`, `TARGET_SCAN_URL`, `TARGET_KEY_ROTATION_URL`, `TARGET_NIGHTLY_URL`, and `TARGET_RETENTION_URL` in `wrangler.toml` if route paths differ.

## Logs
View logs in Cloudflare dashboard, or run:

```bash
npx wrangler tail
```
