/**
 * "Cache everything": answers to provider questions are kept per user, so asking the same
 * thing again (the same company search, the same domain search) costs nothing.
 */
import { createHash } from "node:crypto";
import { j, type Queryable } from "./db";
import { env } from "./env";

/**
 * Demo answers are invented. They are kept under their own name so that a database used
 * first in demo mode and then for real can never replay an invented answer in a real run
 * (or a real one in a demo).
 */
const shelf = (provider: string) => (env.demoMode ? `demo:${provider}` : provider);

export function cacheKey(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 40);
}

export async function cacheGet<T>(q: Queryable, userId: string, provider: string, kind: string, key: string, maxAgeDays: number): Promise<T | null> {
  const r = await q.query<{ result: T; created_at: Date }>(
    "select result, created_at from search_cache where user_id = $1 and provider = $2 and kind = $3 and cache_key = $4",
    [userId, shelf(provider), kind, key],
  );
  const row = r.rows[0];
  if (!row) return null;
  if (Date.now() - new Date(row.created_at).getTime() > maxAgeDays * 86_400_000) return null;
  return row.result;
}

export async function cachePut(q: Queryable, userId: string, provider: string, kind: string, key: string, result: unknown): Promise<void> {
  await q.query(
    `insert into search_cache (user_id, provider, kind, cache_key, result, created_at) values ($1, $2, $3, $4, $5::jsonb, now())
     on conflict (user_id, provider, kind, cache_key) do update set result = excluded.result, created_at = now()`,
    [userId, shelf(provider), kind, key, j(result)],
  );
}
