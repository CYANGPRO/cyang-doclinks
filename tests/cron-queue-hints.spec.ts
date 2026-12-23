import { test } from "@playwright/test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { runQueueCron, signalQueueWork } from "../src/lib/cronQueueHints";

type Store = NonNullable<Parameters<typeof runQueueCron>[3]>;
const keys = ["VERCEL_ENV", "VERCEL_DEPLOYMENT_ID", "CRON_SECRET"] as const;
const original = { ...process.env };

test.beforeEach(() => {
  process.env.VERCEL_ENV = "production";
  process.env.VERCEL_DEPLOYMENT_ID = "deployment-1";
  process.env.CRON_SECRET = "fixture-only";
});
test.afterEach(() => {
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

function fixture() {
  type Marker = Awaited<ReturnType<Store["read"]>>;
  const markers = new Map<string, Marker>();
  let revision = 0;
  const store: Store = {
    read: async (q) => markers.get(q) ?? null,
    empty: async () => true,
    async write(q, idle) {
      if (idle && idle.previous?.etag !== markers.get(q)?.etag) throw new Error("PreconditionFailed");
      markers.set(q, { etag: String(++revision), slot: idle?.slot, deployment: idle?.deployment });
    },
  };
  const req = new Request("https://example.test", {
    headers: { "user-agent": "cloudflare-cron/cyang-doclinks", authorization: "Bearer fixture-only" },
  }) as NextRequest;
  const tick = (minute: number, queue: "scan" | "webhooks" = "scan", status = 200) =>
    runQueueCron(req, queue, async () => new Response("processed", { status }), store, Date.UTC(2026, 1, 1, 0, minute));
  return { store, req, tick };
}

test("empty ticks coalesce with key rotation and each queue wakes independently", async () => {
  const { tick, store } = fixture();
  assert.equal(await (await tick(0)).text(), "processed");
  assert.equal(await (await tick(0, "webhooks")).text(), "processed");
  assert.equal((await (await tick(10)).json()).skipped, "idle_queue");
  await signalQueueWork("scan", store);
  assert.equal(await (await tick(20)).text(), "processed");
  assert.equal((await (await tick(20, "webhooks")).json()).skipped, "idle_queue");
  assert.equal(await (await tick(30, "webhooks")).text(), "processed");
  await signalQueueWork("webhooks", store);
  assert.equal(await (await tick(40, "webhooks")).text(), "processed");
});

test("missing, unreadable, stale and previous-deployment markers run normally", async () => {
  const { tick, store } = fixture();
  assert.equal(await (await tick(10)).text(), "processed");
  await tick(30);
  assert.equal(await (await tick(70)).text(), "processed");
  process.env.VERCEL_DEPLOYMENT_ID = "deployment-2";
  assert.equal(await (await tick(40)).text(), "processed");
  store.read = async () => { throw new Error("unavailable"); };
  assert.equal(await (await tick(50)).text(), "processed");
});

test("a concurrent insert prevents publication of an obsolete idle marker", async () => {
  const { tick, store } = fixture();
  store.empty = async (q) => {
    await signalQueueWork(q, store);
    return true;
  };
  await tick(0);
  assert.equal(await (await tick(10)).text(), "processed");
  await tick(30);
  assert.equal(await (await tick(40)).text(), "processed");
});

test("pending retries, failed jobs and storage errors preserve normal sweeps", async () => {
  const { tick, store } = fixture();
  store.empty = async () => false;
  await tick(0);
  assert.equal(await (await tick(10)).text(), "processed");
  store.empty = async () => true;
  assert.equal((await tick(30, "scan", 500)).status, 500);
  assert.equal(await (await tick(40)).text(), "processed");
  await tick(60);
  store.write = async () => { throw new Error("unavailable"); };
  await signalQueueWork("scan", store);
  assert.equal(await (await tick(90)).text(), "processed");
  assert.equal(await (await tick(100)).text(), "processed");
});

test("unauthorized, manual and preview requests keep original route behavior", async () => {
  const { tick, req } = fixture();
  await tick(0);
  req.headers.delete("authorization");
  assert.equal((await tick(10, "scan", 404)).status, 404);
  req.headers.set("authorization", "Bearer fixture-only");
  req.headers.set("user-agent", "manual");
  assert.equal((await tick(10, "scan", 429)).status, 429);
  req.headers.set("user-agent", "cloudflare-cron/cyang-doclinks");
  process.env.VERCEL_ENV = "preview";
  assert.equal(await (await tick(20)).text(), "processed");
});
