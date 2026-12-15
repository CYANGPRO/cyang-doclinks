import { expect, test } from "@playwright/test";
import { neonConfig } from "@neondatabase/serverless";
import { runRetention } from "../src/lib/retention";

test("retention binds each cutoff inside its deletion statement", async () => {
  const originalFetch = neonConfig.fetchFunction;
  const env = {
    DATABASE_URL: "postgresql://fixture:fixture@db.invalid/fixture",
    RETENTION_AUDIT_R2_ORPHANS: "false",
    RETENTION_DAYS: "71",
    RETENTION_DAYS_DAILY: "311",
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  const calls: { query: string; params: unknown[] }[] = [];
  try {
    Object.assign(process.env, env);
    neonConfig.fetchFunction = async (_url: unknown, init: RequestInit) => {
      const statement = JSON.parse(String(init.body));
      calls.push(statement);
      return Response.json({ fields: [], rows: [], rowCount: 0 });
    };
    const result = await runRetention();
    expect(result.source).toBe("db");
    expect(result.results.every((entry) => entry.ok)).toBe(true);
    expect(calls).toHaveLength(7);
    expect(calls[0].query).toContain("public.app_settings");
    for (const [i, statement] of calls.slice(1, 6).entries()) {
      expect(statement.query).toMatch(/delete from public\.doc_/);
      expect(statement.query).toContain("$1::int * interval '1 day'");
      expect(statement.params.map(String)).toEqual([i < 3 ? "71" : "311"]);
    }
    expect(calls[6].query).toContain("delete from public.share_tokens");
  } finally {
    neonConfig.fetchFunction = originalFetch;
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
