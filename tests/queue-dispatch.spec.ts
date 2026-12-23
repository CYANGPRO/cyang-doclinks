import { test } from "@playwright/test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NextRequest } from "next/server";
import { verifyDispatch, sendDispatch } from "../src/lib/queueDispatch";
import { runQueueCron, signalQueueWork } from "../src/lib/cronQueueHints";

const keys = ["VERCEL_ENV", "VERCEL_DEPLOYMENT_ID", "CRON_SECRET", "DOCLINKS_DISPATCH_ENABLED",
  "DOCLINKS_DISPATCH_URL", "DOCLINKS_DISPATCH_SECRET"] as const;
const original = { ...process.env };
const originalFetch = globalThis.fetch;
const secret = randomBytes(32).toString("hex");
const worker = "https://doclinks-queue-wake.yangx541.workers.dev";
const callback = "https://www.cyang.io/api/dispatch";
const storage = {
  read: async () => ({ etag: "1", slot: "0", deployment: "fixture" }),
  empty: async () => true,
  write: async () => {},
};

test.beforeEach(() => {
  Object.assign(process.env, {
    VERCEL_ENV: "production", VERCEL_DEPLOYMENT_ID: "fixture", CRON_SECRET: "fixture-cron",
    DOCLINKS_DISPATCH_ENABLED: "1", DOCLINKS_DISPATCH_URL: worker, DOCLINKS_DISPATCH_SECRET: secret,
  });
  globalThis.fetch = async () => { throw Error("Networking disabled"); };
});
test.afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of keys) {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  }
});

function sign(direction: string, path: string, time: string, body: string) {
  return createHmac("sha256", secret).update(["doclinks-v1", direction, path, time, body].join("\n")).digest("hex");
}

function incoming(body: string, options: { url?: string; direction?: string; time?: number; signed?: string } = {}) {
  const time = String(options.time ?? Date.now());
  return new Request(options.url || callback, {
    method: "POST", body, headers: {
      "Content-Type": "application/json",
      "X-Dispatch-Time": time,
      "X-Dispatch-Signature": sign(options.direction || "to-site", "/api/dispatch", time, options.signed ?? body),
    },
  });
}

test("only exact signed, fresh queue jobs can run on the production callback", async () => {
  const body = '{"job":"scan"}';
  for (const job of ["scan", "webhooks", "probe"]) {
    assert.equal(await verifyDispatch(incoming(JSON.stringify({ job }))), job);
  }
  for (const req of [
    incoming(body, { signed: '{"job":"webhooks"}' }),
    incoming(body, { direction: "to-worker" }),
    incoming(body, { time: Date.now() - 121000 }),
    incoming(body, { time: Date.now() + 121000 }),
    incoming(body, { url: callback + "?job=scan" }),
    incoming('{"job":"nightly"}'),
    incoming('{"job":"scan","doc":"private"}'),
    incoming("x".repeat(250)),
    new Request(callback),
  ]) assert.equal(await verifyDispatch(req), null);
  process.env.VERCEL_ENV = "preview";
  assert.equal(await verifyDispatch(incoming(body)), null);
  process.env.VERCEL_ENV = "production";
  process.env.DOCLINKS_DISPATCH_ENABLED = "0";
  assert.equal(await verifyDispatch(incoming(body)), null);
  assert.equal(await verifyDispatch(incoming('{"job":"probe"}')), null);
});

test("a signed scheduled scan probes even when idle, without enabling business work", async () => {
  process.env.DOCLINKS_DISPATCH_ENABLED = "probe";
  const sent: string[] = [];
  globalThis.fetch = async (url, init) => {
    sent.push(String(url) + " " + init?.body);
    return Response.json({ ok: true });
  };
  const req = new Request("https://example.test", {
    headers: { "user-agent": "cloudflare-cron/cyang-doclinks", authorization: "Bearer fixture-cron" },
  }) as NextRequest;
  const execute = async () => new Response("processed");
  const tick = () => runQueueCron(req, "scan", execute, storage, 600000);
  assert.equal((await (await tick()).json()).skipped, "idle_queue");
  req.headers.delete("authorization");
  assert.equal(await (await tick()).text(), "processed");
  await signalQueueWork("webhooks", storage);
  assert.equal(await verifyDispatch(incoming('{"job":"probe"}')), "probe");
  assert.equal(await verifyDispatch(incoming('{"job":"scan"}')), null);
  assert.deepEqual(sent, [worker + "/probe {}"]);
});

test("writes invalidate first and send only a signed job class, even if R2 is down", async () => {
  const calls: string[] = [];
  globalThis.fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const time = headers.get("X-Dispatch-Time") || "";
    const body = String(init?.body);
    const expected = sign("to-worker", "/signal", time, body);
    calls.push([String(url), init?.redirect, init?.method, headers.get("X-Dispatch-Signature") === expected, body].join(" "));
    return Response.json({ ok: true });
  };
  await signalQueueWork("scan", { ...storage, write: async () => { calls.push("invalidate"); } });
  await signalQueueWork("webhooks", { ...storage, write: async () => { throw Error("unavailable"); } });
  assert.deepEqual(calls, [
    "invalidate", worker + '/signal error POST true {"job":"scan"}',
    worker + '/signal error POST true {"job":"webhooks"}',
  ]);
  process.env.DOCLINKS_DISPATCH_URL = "https://example.test";
  assert.equal(await sendDispatch("scan"), false);
  assert.equal(calls.length, 3);
});

test("timeouts, wrong responses and rejected signals do not roll back durable jobs", async () => {
  let writes = 0;
  for (const response of [null, () => Response.json({ ok: true }, { status: 503 }), () => Response.json({ ok: false }),
    () => new Response("unexpected"), () => Response.json({ ok: true, other: "x".repeat(100) })]) {
    globalThis.fetch = async () => {
      if (!response) throw Error("timeout");
      return response();
    };
    assert.equal(await sendDispatch("webhooks"), false);
    await signalQueueWork("webhooks", { ...storage, write: async () => { writes += 1; } });
  }
  assert.equal(writes, 5);
});

test("scheduled and event consumers claim each delivery before calling the provider", () => {
  const code = readFileSync("src/lib/webhooks.ts", "utf8");
  const claim = code.indexOf("returning next_attempt_at::text as lease");
  const send = code.indexOf("await deliverOnce(", claim);
  assert.ok(claim > 0 && send > claim);
  assert.ok(code.slice(claim, send).includes("if (!claim) continue;"));
  assert.equal(code.match(/next_attempt_at = \$\{claim\.lease\}::timestamptz/g)?.length, 3);
});
