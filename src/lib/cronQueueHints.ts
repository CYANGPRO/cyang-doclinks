import { randomUUID } from "node:crypto";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import type { NextRequest } from "next/server";
import { isCronAuthorized } from "@/lib/cronAuth";
import { sendDispatch } from "@/lib/queueDispatch";
import { sql } from "@/lib/db";
import { getR2Bucket, getR2Prefix, r2Client } from "@/lib/r2";

type Queue = "scan" | "webhooks";
type Marker = { etag: string; slot?: string; deployment?: string };
type Store = {
  read: (queue: Queue) => Promise<Marker | null>;
  empty: (queue: Queue) => Promise<boolean>;
  write: (queue: Queue, idle?: { slot: string; deployment: string; previous: Marker | null }) => Promise<void>;
};

// A random version and two operational fields only. Never place hints under the document prefix.
function location(queue: Queue) {
  const Key = `.doclinks-internal/cron-v1/${queue}`;
  if (Key.startsWith(getR2Prefix())) throw new Error("Queue marker conflicts with uploads");
  return { Bucket: getR2Bucket(), Key };
}

const store: Store = {
  async read(queue) {
    try {
      const head = await r2Client.send(new HeadObjectCommand(location(queue)), { abortSignal: AbortSignal.timeout(1500) });
      if (!head.ETag) throw new Error("Missing marker version");
      return { etag: head.ETag, slot: head.Metadata?.slot, deployment: head.Metadata?.deployment };
    } catch (error) {
      if (error instanceof Error && error.name === "NotFound") return null;
      throw error;
    }
  },
  async empty(queue) {
    // Include delayed retries and in-flight jobs, even when the current batch was empty.
    const rows = queue === "scan"
      ? await sql<{ idle: boolean }>`select not exists (
          select 1 from public.malware_scan_jobs where status in ('queued','running','error')
        ) as idle`
      : await sql<{ idle: boolean }>`select not exists (
          select 1 from public.webhook_deliveries where status in ('pending','delivering')
        ) as idle`;
    return rows[0]?.idle === true;
  },
  async write(queue, idle) {
    await r2Client.send(new PutObjectCommand({
      ...location(queue),
      Body: randomUUID(), // Rotate the ETag on every enqueue, even within one second.
      CacheControl: "no-store",
      ...(idle && {
        Metadata: { slot: idle.slot, deployment: idle.deployment },
        ...(idle.previous ? { IfMatch: idle.previous.etag } : { IfNoneMatch: "*" }),
      }),
    }), { abortSignal: AbortSignal.timeout(1500) });
  },
};

// The database is authoritative. Failure here must never undo a committed job or send a webhook twice.
export async function signalQueueWork(queue: Queue, storage = store) {
  if (process.env.VERCEL_ENV !== "production") return;
  // Invalidate before signalling so an immediate consumer can safely mark
  // the queue idle again. Both paths are independent of storage failures.
  try {
    await storage.write(queue);
  } catch {
    console.warn("Queue activity hint failed. Full sweep remains scheduled.", queue);
  }
  if (process.env.DOCLINKS_DISPATCH_ENABLED === "1" && !(await sendDispatch(queue))) {
    console.warn("Queue wake unavailable. Using the scheduled sweep.", queue);
  }
}

export async function runQueueCron(
  req: NextRequest,
  queue: Queue,
  run: () => Promise<Response>,
  storage = store,
  now = Date.now(),
): Promise<Response> {
  const deployment = process.env.VERCEL_DEPLOYMENT_ID;
  // Only the authenticated scheduled caller can take a no-op path. All other requests
  // and all real work retain the route's existing DB rate limit and authorization.
  if (process.env.VERCEL_ENV !== "production" || !deployment ||
      req.headers.get("user-agent") !== "cloudflare-cron/cyang-doclinks" || !isCronAuthorized(req)) {
    return run();
  }

  if (queue === "scan" && process.env.DOCLINKS_DISPATCH_ENABLED === "probe") {
    if (!(await sendDispatch("probe"))) console.warn("Dispatch probe not acknowledged.");
  }
  const slot = String(Math.floor(now / 1_800_000));
  // Always sweep at :00 and :30 alongside key rotation. Allow for slight scheduler drift.
  if (new Date(now).getUTCMinutes() % 30 >= 5) {
    try {
      const marker = await storage.read(queue);
      if (marker?.slot === slot && marker.deployment === deployment) {
        return Response.json({ ok: true, skipped: "idle_queue" }, { headers: { "Cache-Control": "no-store" } });
      }
    } catch {
      console.warn("Queue hint unavailable. Running the normal sweep.", queue);
    }
    return run();
  }

  const response = await run();
  if (response.ok) await rememberIdleQueue(queue, storage, now);
  return response;
}

export async function rememberIdleQueue(queue: Queue, storage = store, now = Date.now()) {
  const deployment = process.env.VERCEL_DEPLOYMENT_ID;
  if (process.env.VERCEL_ENV !== "production" || !deployment) return;
  const slot = String(Math.floor(now / 1_800_000));
  try {
    // Read the version BEFORE querying. A concurrent enqueue either appears in
    // Postgres, makes the conditional write fail, or replaces the idle marker.
    const previous = await storage.read(queue);
    if (await storage.empty(queue)) await storage.write(queue, { slot, deployment, previous });
  } catch {
    console.warn("Queue idle hint not saved. Continuing normal polling.", queue);
  }
}
