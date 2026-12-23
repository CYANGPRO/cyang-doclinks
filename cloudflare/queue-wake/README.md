# DocLinks queue wake-ups

This Worker adds a wake-up when the site queues work. The existing cron schedules remain in place for retries, missed events and backlogs. DocLinks retains the job records, file locations, webhook targets and all provider credentials. File scanning stays on the dedicated scanner.

## Local verification

Run from the repository root with Node 24. The Worker uses built-in Cloudflare APIs only. Install test tools locally without changing project dependencies.

```sh
npm install --prefix cloudflare/queue-wake --no-save --package-lock=false miniflare@4.20260302.0 wrangler@4.68.1
cd cloudflare/queue-wake
node --test worker.test.mjs
npx wrangler deploy --dry-run --config wrangler.jsonc
```

The suite uses the actual site helper in `src/lib/queueDispatch.ts` with a random secret. Miniflare runs the Worker, queue and KV locally. All callbacks are intercepted. The tests cover both signature directions, disabled and probe modes, batch deduplication, invalid messages, retry isolation and receipt expiration. Failure tests deliberately log callback warnings. No account login, live queue or database is needed.

## Provision and verify

1. Use the production account and the `doclinks-queue-wake` Worker. Ensure the dedicated queue `doclinks-job-wakeups` exists. For Workers Builds set the root to `cloudflare/queue-wake` and the deploy command to `npx wrangler@4.68.1 deploy`. Confirm the queue consumer and [automatically provisioned KV namespace](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning) are bound. This Worker has no scheduled triggers.
2. Initially leave both switches unset. Generate a separate 32-byte random secret for this integration. Store the exact same 64 hexadecimal characters as Worker runtime secret `DISPATCH_SECRET` and Vercel production secret `DOCLINKS_DISPATCH_SECRET`. Set `DOCLINKS_DISPATCH_URL` to `https://doclinks-queue-wake.yangx541.workers.dev` on Vercel production. Keep secrets out of the repository, builds and previews.
3. Set Worker variable `DISPATCH_ENABLED` and Vercel production variable `DOCLINKS_DISPATCH_ENABLED` to `probe` and deploy both. The next eligible scan cron sends an authenticated probe. It passes through the queue and calls the site's no-op dispatch route. Check [status](https://doclinks-queue-wake.yangx541.workers.dev/status) for `enabled: false` and `queue`, `kv`, `probeOK` all true. Allow time for queue delivery and KV propagation. The receipt expires 20 minutes after a successful callback. A probe never starts a scan or webhook delivery.
4. After local tests and the live probe pass, activate the site with `DOCLINKS_DISPATCH_ENABLED=1` and the Worker with `DISPATCH_ENABLED=true` as text. Deploy both settings, then check `enabled: true`. Existing Worker variables are retained across releases. Inspect queue age, failed callbacks, retries and the site's pending work after cutover. The probe indicator normally expires when the site leaves probe mode.

## Delivery and rollback

The Worker accepts signed POST requests to `/signal` with only the job name `scan` or `webhooks`. It returns success once the wake-up has been queued. One consumer processes batches of up to 25 signals gathered over two seconds. It issues at most one signed POST per job class in a batch to `https://www.cyang.io/api/dispatch`. Scan callbacks have 130 seconds, webhook callbacks 70 seconds and probes eight seconds. A failure retries just the affected messages, up to three times with a 30-second delay. Because delivery can repeat, the site must continue to claim rows atomically.

To roll back, turn off the Worker with `DISPATCH_ENABLED=false` and the site with `DOCLINKS_DISPATCH_ENABLED=0`, then redeploy the settings. Confirm the independent scheduled sweeps still drain the database queues. The Worker discards obsolete signals while disabled. It never deletes or modifies the site's job records.
