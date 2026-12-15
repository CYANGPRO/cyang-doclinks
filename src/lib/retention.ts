// src/lib/retention.ts
// Best-effort retention cleanup for high-volume tables.
//
// Defaults:
// - RAW logs: 90 days
// - Daily aggregates: 365 days
// - Expired share tokens: delete immediately (optional)
//
// Configure via env:
// - RETENTION_DAYS
// - RETENTION_DAYS_DAILY
// - RETENTION_ENABLED (true/false) [fallback only; DB toggle preferred]
// - RETENTION_DELETE_EXPIRED_SHARES (true/false) [fallback only; DB toggle preferred]
// - RETENTION_SHARE_GRACE_DAYS (int >= 0) [fallback only; DB toggle preferred]
// - RETENTION_AUDIT_R2_ORPHANS (true/false; default true)
// - RETENTION_DELETE_R2_ORPHANS (true/false; default false)
// - RETENTION_R2_AUDIT_MAX_OBJECTS (int; default 5000)

import { sql } from "@/lib/db";
import { readEnvBoolean, readEnvInt } from "@/lib/envConfig";
import { getRetentionSettings } from "@/lib/settings";
import { getR2Bucket, getR2Prefix, r2Client } from "@/lib/r2";
import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";

export type RetentionResult = {
  table: string;
  ok: boolean;
  deleted?: number;
  scanned?: number;
  note?: string;
  error?: string;
};

export type RetentionRun = {
  enabled: boolean;
  rawDays: number;
  dailyDays: number;
  deleteExpiredShares: boolean;
  shareGraceDays: number;
  results: RetentionResult[];
  source: "db" | "env";
};

function safeRetentionError(prefix: string): string {
  return `${prefix}_failed`;
}

async function deleteOlderThan(args: {
  table:
    | "public.doc_views"
    | "public.doc_audit"
    | "public.doc_access_log"
    | "public.doc_daily_analytics"
    | "public.doc_view_daily";
  columnCandidates: Array<"created_at" | "accessed_at" | "day" | "date">;
  days: number;
}): Promise<RetentionResult> {
  const { table, columnCandidates, days } = args;
  // The async sql wrapper executes each template. Bind days in the DELETE itself.

  for (const col of columnCandidates) {
    try {
      // We can't parameterize identifiers safely with this client, so we hardcode per-column.
      if (table === "public.doc_views" && col === "created_at") {
        const res = (await sql`
          with d as (
            delete from public.doc_views
            where created_at < (now() - (${days}::int * interval '1 day'))
            returning 1
          )
          select count(*)::int as deleted from d
        `) as unknown as Array<{ deleted: number }>;
        return { table, ok: true, deleted: res?.[0]?.deleted ?? 0 };
      }

      if (table === "public.doc_audit" && col === "created_at") {
        const res = (await sql`
          with d as (
            delete from public.doc_audit
            where created_at < (now() - (${days}::int * interval '1 day'))
            returning 1
          )
          select count(*)::int as deleted from d
        `) as unknown as Array<{ deleted: number }>;
        return { table, ok: true, deleted: res?.[0]?.deleted ?? 0 };
      }

      if (table === "public.doc_access_log" && col === "accessed_at") {
        const res = (await sql`
          with d as (
            delete from public.doc_access_log
            where accessed_at < (now() - (${days}::int * interval '1 day'))
            returning 1
          )
          select count(*)::int as deleted from d
        `) as unknown as Array<{ deleted: number }>;
        return { table, ok: true, deleted: res?.[0]?.deleted ?? 0 };
      }

      if (table === "public.doc_access_log" && col === "created_at") {
        const res = (await sql`
          with d as (
            delete from public.doc_access_log
            where created_at < (now() - (${days}::int * interval '1 day'))
            returning 1
          )
          select count(*)::int as deleted from d
        `) as unknown as Array<{ deleted: number }>;
        return { table, ok: true, deleted: res?.[0]?.deleted ?? 0 };
      }

      if (table === "public.doc_daily_analytics" && col === "day") {
        const res = (await sql`
          with d as (
            delete from public.doc_daily_analytics
            where day < (current_date - (${days}::int * interval '1 day'))
            returning 1
          )
          select count(*)::int as deleted from d
        `) as unknown as Array<{ deleted: number }>;
        return { table, ok: true, deleted: res?.[0]?.deleted ?? 0 };
      }

      if (table === "public.doc_view_daily" && col === "date") {
        const res = (await sql`
          with d as (
            delete from public.doc_view_daily
            where date < (current_date - (${days}::int * interval '1 day'))
            returning 1
          )
          select count(*)::int as deleted from d
        `) as unknown as Array<{ deleted: number }>;
        return { table, ok: true, deleted: res?.[0]?.deleted ?? 0 };
      }
    } catch (e) {
      // Try the next column candidate.
      // If table doesn't exist, surface it immediately.
      if (isPgErrCode(e, "42P01")) {
        return { table, ok: false, error: "Table not found (SQLSTATE 42P01)." };
      }
      // Continue to next column candidate.
      if (col === columnCandidates[columnCandidates.length - 1]) {
        return { table, ok: false, error: safeRetentionError("delete_older_than") };
      }
    }
  }

  return { table, ok: false, error: "No matching timestamp column found." };
}

async function deleteExpiredShareTokens(args: { graceDays: number }): Promise<RetentionResult> {
  const graceDays = Math.max(0, Math.floor(args.graceDays));
  try {
    if (graceDays === 0) {
      const res = (await sql`
        with d as (
          delete from public.share_tokens
          where expires_at is not null
            and expires_at <= now()
          returning 1
        )
        select count(*)::int as deleted from d
      `) as unknown as Array<{ deleted: number }>;
      return { table: "public.share_tokens", ok: true, deleted: res?.[0]?.deleted ?? 0 };
    }

    const res = (await sql`
      with d as (
        delete from public.share_tokens
        where expires_at is not null
          and expires_at <= (now() - (${graceDays}::int * interval '1 day'))
        returning 1
      )
      select count(*)::int as deleted from d
    `) as unknown as Array<{ deleted: number }>;
    return { table: "public.share_tokens", ok: true, deleted: res?.[0]?.deleted ?? 0 };
  } catch (e) {
    if (isPgErrCode(e, "42P01")) {
      return { table: "public.share_tokens", ok: false, error: "Table not found (SQLSTATE 42P01)." };
    }
    return { table: "public.share_tokens", ok: false, error: safeRetentionError("delete_expired_share_tokens") };
  }
}

async function auditR2OrphanedObjects(args: {
  maxObjects: number;
  deleteOrphans: boolean;
}): Promise<RetentionResult> {
  const maxObjects = Math.max(1, Math.min(50_000, Math.floor(args.maxObjects)));
  const deleteOrphans = Boolean(args.deleteOrphans);

  try {
    const bucket = getR2Bucket();
    const prefix = getR2Prefix();

    const listed: string[] = [];
    let continuationToken: string | undefined = undefined;
    let truncated = false;

    while (listed.length < maxObjects) {
      const listRes = (await r2Client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
          MaxKeys: Math.min(1000, maxObjects - listed.length),
        })
      )) as {
        Contents?: Array<{ Key?: string }>;
        IsTruncated?: boolean;
        NextContinuationToken?: string;
      };
      const keys = (listRes.Contents || [])
        .map((o) => String(o.Key || "").trim())
        .filter(Boolean);
      listed.push(...keys);
      if (!listRes.IsTruncated || !listRes.NextContinuationToken) {
        truncated = Boolean(listRes.IsTruncated);
        break;
      }
      continuationToken = listRes.NextContinuationToken;
      truncated = true;
    }

    if (!listed.length) {
      return {
        table: "r2.orphaned_objects",
        ok: true,
        scanned: 0,
        deleted: 0,
        note: "No objects found under configured prefix.",
      };
    }

    const rows = (await sql`
      select d.r2_key::text as r2_key
      from public.docs d
      where d.r2_bucket = ${bucket}
        and d.r2_key = any(${listed}::text[])
        and coalesce(d.status, 'ready') <> 'deleted'
    `) as unknown as Array<{ r2_key: string }>;
    const live = new Set(rows.map((r) => String(r.r2_key || "").trim()).filter(Boolean));
    const orphans = listed.filter((k) => !live.has(k));

    let removed = 0;
    if (deleteOrphans && orphans.length) {
      const chunkSize = 1000;
      for (let i = 0; i < orphans.length; i += chunkSize) {
        const chunk = orphans.slice(i, i + chunkSize);
        const del = (await r2Client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: {
              Objects: chunk.map((k) => ({ Key: k })),
              Quiet: true,
            },
          })
        )) as { Deleted?: Array<unknown> };
        removed += (del.Deleted || []).length;
      }
    }

    const noteParts: string[] = [];
    if (truncated) noteParts.push(`scan capped at ${maxObjects} objects`);
    if (!deleteOrphans) noteParts.push("audit-only mode (no deletes)");

    return {
      table: "r2.orphaned_objects",
      ok: true,
      scanned: listed.length,
      deleted: deleteOrphans ? removed : orphans.length,
      note: noteParts.join("; ") || undefined,
    };
  } catch (e) {
    return { table: "r2.orphaned_objects", ok: false, error: safeRetentionError("r2_orphan_sweep") };
  }
}

function isPgErrCode(err: unknown, code: string): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    String((err as { code?: unknown }).code || "") === code
  );
}

export async function runR2OrphanSweep(args?: {
  maxObjects?: number;
  deleteOrphans?: boolean;
}): Promise<RetentionResult> {
  const rawMaxObjects = Number(args?.maxObjects ?? readEnvInt("RETENTION_R2_AUDIT_MAX_OBJECTS", 5000, { min: 1 }));
  const maxObjects = Number.isFinite(rawMaxObjects)
    ? Math.max(1, Math.min(50_000, Math.floor(rawMaxObjects)))
    : 5000;
  const deleteOrphans =
    typeof args?.deleteOrphans === "boolean"
      ? args.deleteOrphans
      : readEnvBoolean("RETENTION_DELETE_R2_ORPHANS", false);
  return auditR2OrphanedObjects({ maxObjects, deleteOrphans });
}

export async function runRetention(): Promise<RetentionRun> {
  const rawDays = readEnvInt("RETENTION_DAYS", 90, { min: 1 });
  const dailyDays = readEnvInt("RETENTION_DAYS_DAILY", 365, { min: 1 });

  // Prefer DB settings when available (admin toggle). Fall back to env.
  const dbSettings = await getRetentionSettings();
  const source = dbSettings.ok ? ("db" as const) : ("env" as const);

  const enabled = dbSettings.ok ? dbSettings.settings.enabled : readEnvBoolean("RETENTION_ENABLED", true);
  const deleteExpiredShares = dbSettings.ok
    ? dbSettings.settings.deleteExpiredShares
    : readEnvBoolean("RETENTION_DELETE_EXPIRED_SHARES", true);
  const shareGraceDays = dbSettings.ok
    ? dbSettings.settings.shareGraceDays
    : readEnvInt("RETENTION_SHARE_GRACE_DAYS", 0, { min: 0, allowZero: true });
  const auditR2Orphans = readEnvBoolean("RETENTION_AUDIT_R2_ORPHANS", true);
  const deleteR2Orphans = readEnvBoolean("RETENTION_DELETE_R2_ORPHANS", false);
  const r2AuditMaxObjects = readEnvInt("RETENTION_R2_AUDIT_MAX_OBJECTS", 5000, { min: 1 });

  const results: RetentionResult[] = [];

  if (!enabled) {
    return {
      enabled,
      rawDays,
      dailyDays,
      deleteExpiredShares,
      shareGraceDays,
      results,
      source,
    };
  }

  results.push(
    await deleteOlderThan({
      table: "public.doc_views",
      columnCandidates: ["created_at"],
      days: rawDays,
    })
  );
  results.push(
    await deleteOlderThan({
      table: "public.doc_audit",
      columnCandidates: ["created_at"],
      days: rawDays,
    })
  );
  results.push(
    await deleteOlderThan({
      table: "public.doc_access_log",
      columnCandidates: ["accessed_at", "created_at"],
      days: rawDays,
    })
  );
  results.push(
    await deleteOlderThan({
      table: "public.doc_daily_analytics",
      columnCandidates: ["day"],
      days: dailyDays,
    })
  );

  results.push(
    await deleteOlderThan({
      table: "public.doc_view_daily",
      columnCandidates: ["date"],
      days: dailyDays,
    })
  );

  if (deleteExpiredShares) {
    results.push(await deleteExpiredShareTokens({ graceDays: shareGraceDays }));
  }
  if (auditR2Orphans) {
    results.push(
      await auditR2OrphanedObjects({
        maxObjects: r2AuditMaxObjects,
        deleteOrphans: deleteR2Orphans,
      })
    );
  }

  return {
    enabled,
    rawDays,
    dailyDays,
    deleteExpiredShares,
    shareGraceDays,
    results,
    source,
  };
}
