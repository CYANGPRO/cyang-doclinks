import { NextRequest } from "next/server";
import { GET as scan } from "@/app/api/cron/scan/route";
import { GET as webhooks } from "@/app/api/cron/webhooks/route";
import { verifyDispatch } from "@/lib/queueDispatch";
import { rememberIdleQueue } from "@/lib/cronQueueHints";

export const runtime = "nodejs";

function reply(status: number) {
  return Response.json({ ok: status === 200 }, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: NextRequest) {
  const job = await verifyDispatch(req);
  if (!job) return reply(404);
  if (job === "probe") return reply(200);
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return reply(503);
  try {
    // In-process only. Never send CRON_SECRET over the network or forward
    // caller-controlled headers, paths, arguments or queue results. The distinct
    // user agent forces a real check, even if R2 still says the queue is idle.
    const local = new NextRequest("https://www.cyang.io/api/cron/" + job, {
      headers: { authorization: "Bearer " + secret, "user-agent": "doclinks-internal-wake" },
    });
    const response = await (job === "scan" ? scan(local) : webhooks(local));
    if (response.status !== 200) return reply(503);
    await rememberIdleQueue(job);
    return reply(200);
  } catch {
    return reply(503);
  }
}
