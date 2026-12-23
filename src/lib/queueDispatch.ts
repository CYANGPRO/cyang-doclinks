import { createHmac, timingSafeEqual } from "node:crypto";

export type QueueJob = "scan" | "webhooks";
type DispatchJob = QueueJob | "probe";
const worker = "https://doclinks-queue-wake.yangx541.workers.dev";
const callback = "https://www.cyang.io/api/dispatch";

function keyFor(probe: boolean): string | null {
  const mode = process.env.DOCLINKS_DISPATCH_ENABLED;
  const key = process.env.DOCLINKS_DISPATCH_SECRET;
  if (process.env.VERCEL_ENV !== "production" || process.env.DOCLINKS_DISPATCH_URL !== worker ||
      !(mode === "1" || (probe && mode === "probe")) || !key || !/^[a-f0-9]{64}$/i.test(key)) return null;
  return key;
}

function sign(key: string, direction: "to-worker" | "to-site", path: string, timestamp: string, body: string) {
  return createHmac("sha256", key).update(["doclinks-v1", direction, path, timestamp, body].join("\n")).digest();
}

// Only tiny protocol messages are permitted, including on chunked requests.
async function readSmall(input: Request | Response) {
  if (!input.body || Number(input.headers.get("content-length")) > 64 ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(input.headers.get("content-type") || "")) return null;
  const reader = input.body.getReader();
  const bytes = Buffer.alloc(64);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return bytes.toString("utf8", 0, size);
    if (size + value.length > bytes.length) {
      void reader.cancel().catch(() => {});
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
}

export async function verifyDispatch(req: Request): Promise<DispatchJob | null> {
  const key = keyFor(true);
  const time = req.headers.get("X-Dispatch-Time") || "";
  const signature = req.headers.get("X-Dispatch-Signature") || "";
  if (!key || req.method !== "POST" || req.url !== callback || !/^\d{13}$/.test(time) ||
      Math.abs(Date.now() - Number(time)) >= 120_000 || !/^[a-f0-9]{64}$/.test(signature)) return null;
  try {
    const body = await readSmall(req);
    if (!body || !/^{"job":"(probe|webhooks|scan)"}$/.test(body)) return null;
    if (!timingSafeEqual(sign(key, "to-site", "/api/dispatch", time, body), Buffer.from(signature, "hex"))) return null;
    const { job } = JSON.parse(body) as { job: DispatchJob };
    return keyFor(job === "probe") ? job : null;
  } catch {
    return null;
  }
}

// The authoritative queue and all private payloads stay in DocLinks. A signal
// can be lost or repeated without cancelling a commit or changing its payload.
export async function sendDispatch(job: DispatchJob): Promise<boolean> {
  const probe = job === "probe";
  const key = keyFor(probe);
  if (!key || !(probe || job === "webhooks" || job === "scan")) return false;
  const path = probe ? "/probe" : "/signal";
  const body = probe ? "{}" : JSON.stringify({ job });
  const time = String(Date.now());
  try {
    const response = await fetch(worker + path, {
      method: "POST", redirect: "error", cache: "no-store", body,
      signal: AbortSignal.timeout(probe ? 10000 : 1800),
      headers: {
        "Content-Type": "application/json",
        "X-Dispatch-Time": time,
        "X-Dispatch-Signature": sign(key, "to-worker", path, time, body).toString("hex"),
      },
    });
    if (response.status !== 200) return false;
    const ack = await readSmall(response);
    return !!ack && JSON.parse(ack)?.ok === true;
  } catch {
    return false;
  }
}
