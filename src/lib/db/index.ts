/**
 * Thin database layer.
 *
 * Production: Postgres (Supabase) through `pg`, using DATABASE_URL.
 * Local / tests: PGlite, a real Postgres compiled to WebAssembly, so the same SQL runs
 * with nothing to install. Choose it with DATABASE_URL=pglite://<folder> or pglite://memory.
 */
import { env } from "../env";
import { HttpError } from "../errors";
import { MIGRATIONS } from "./schema";

export type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export interface Queryable {
  query<T = Row>(text: string, params?: unknown[]): Promise<{ rows: T[]; rowCount: number }>;
}

export interface Db extends Queryable {
  kind: "pg" | "pglite";
  exec(sql: string): Promise<void>;
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

async function openPg(url: string): Promise<Db> {
  const { Pool, types } = await import("pg");
  // int8 (count, bigserial) and numeric as JS numbers; our values are far below 2^53.
  types.setTypeParser(20, (v: string) => parseInt(v, 10));
  types.setTypeParser(1700, (v: string) => parseFloat(v));

  const u = new URL(url);
  const local = ["localhost", "127.0.0.1", "::1"].includes(u.hostname);
  u.searchParams.delete("sslmode");
  const ca = env.databaseCaCert;
  const pool = new Pool({
    connectionString: u.toString(),
    max: Number(process.env.DATABASE_POOL_MAX ?? 4),
    idleTimeoutMillis: 10_000,
    // Supabase signs its certificates with its own CA. Set DATABASE_CA_CERT to verify it;
    // without it the connection is still encrypted, just not CA-verified.
    ssl: local ? undefined : ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false },
  });
  pool.on("error", (e) => console.error("[db] idle client error:", e.message));

  const wrap = (c: { query: (t: string, p?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }> }): Queryable => ({
    async query<T = Row>(text: string, params?: unknown[]) {
      const r = await c.query(text, params);
      return { rows: r.rows as T[], rowCount: r.rowCount ?? 0 };
    },
  });

  return {
    kind: "pg",
    ...wrap(pool as never),
    async exec(sql) {
      await pool.query(sql);
    },
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query("begin");
        const out = await fn(wrap(client as never));
        await client.query("commit");
        return out;
      } catch (e) {
        await client.query("rollback").catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

async function openPglite(url: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  const { pg_trgm } = await import("@electric-sql/pglite/contrib/pg_trgm");
  const target = url.replace(/^pglite:\/\//, "");
  let dataDir: string | undefined;
  if (target && target !== "memory") {
    const path = await import("node:path");
    const fs = await import("node:fs");
    dataDir = path.resolve(process.cwd(), target);
    fs.mkdirSync(path.dirname(dataDir), { recursive: true });
  }
  // With no folder PGlite keeps everything in memory (tests, throwaway demos).
  const db = dataDir ? new PGlite(dataDir, { extensions: { pg_trgm } }) : new PGlite({ extensions: { pg_trgm } });
  await db.waitReady;

  // PGlite is single-connection. Serialise transactions so two requests cannot interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const wrap = (c: { query: (t: string, p?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> }): Queryable => ({
    async query<T = Row>(text: string, params?: unknown[]) {
      const r = await c.query(text, params as never);
      return { rows: r.rows as T[], rowCount: r.affectedRows ?? r.rows.length };
    },
  });

  return {
    kind: "pglite",
    ...wrap(db as never),
    async exec(sql) {
      await db.exec(sql);
    },
    tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const run = chain.then(() => db.transaction((t) => fn(wrap(t as never))) as Promise<T>);
      chain = run.catch(() => {});
      return run;
    },
    async close() {
      await db.close();
    },
  };
}

async function migrate(db: Db): Promise<void> {
  await db.exec(
    "create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now()); alter table schema_migrations enable row level security;",
  );
  const done = new Set((await db.query<{ id: string }>("select id from schema_migrations")).rows.map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    if (db.kind === "pg") {
      // One transaction per migration, with a lock so two cold starts cannot both apply it.
      await db.tx(async (q) => {
        await q.query("select pg_advisory_xact_lock(727274)");
        const again = await q.query("select 1 from schema_migrations where id = $1", [m.id]);
        if (again.rows.length) return;
        await q.query(m.sql);
        await q.query("insert into schema_migrations (id) values ($1)", [m.id]);
      });
    } else {
      await db.exec(m.sql);
      await db.query("insert into schema_migrations (id) values ($1) on conflict do nothing", [m.id]);
    }
  }
}

/**
 * A database that will not open is almost always a setup mistake (wrong password, wrong
 * connection string), so report it as one. Driver messages never contain the password.
 */
function setupError(local: boolean, e: unknown): HttpError {
  const why = (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 200);
  console.error("[db] could not open the database:", e);
  const hint = local
    ? ""
    : ' Check DATABASE_URL: it should be the Supabase "Transaction pooler" connection string (port 6543) with your database password in place of [YOUR-PASSWORD]. A password with symbols such as @ # / : must be URL-encoded.';
  return new HttpError(503, `The database could not be opened: ${why}.${hint}`);
}

type Holder = { db?: Promise<Db>; url?: string };
const holder: Holder = ((globalThis as unknown as { __scraperstudentDb?: Holder }).__scraperstudentDb ??= {});

/** The shared connection. Opens (and migrates) on first use. */
export function getDb(): Promise<Db> {
  const url = env.databaseUrl;
  if (!holder.db || holder.url !== url) {
    holder.url = url;
    holder.db = (async () => {
      const local = url.startsWith("pglite://");
      if (local && env.onVercel) {
        // The local file database cannot work on a serverless host (no disk to keep it on).
        throw new HttpError(
          503,
          'DATABASE_URL is not set. Add your Supabase connection string (Connect > "Transaction pooler") to this project\'s environment variables, then redeploy.',
        );
      }
      let db: Db;
      try {
        db = local ? await openPglite(url) : await openPg(url);
        // The first statements below are also the first time the connection is really used.
        if (process.env.AUTO_MIGRATE !== "0") await migrate(db);
        else await db.query("select 1");
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw setupError(local, e);
      }
      if (env.demoMode && !process.env.VITEST) {
        const { ensureDemoData } = await import("../demo");
        await ensureDemoData(db);
      }
      return db;
    })();
    holder.db.catch(() => {
      holder.db = undefined;
    });
  }
  return holder.db;
}

/** Tests: start again with an empty database. */
export async function resetDbForTests(): Promise<void> {
  if (holder.db) {
    const db = await holder.db.catch(() => null);
    await db?.close().catch(() => {});
  }
  holder.db = undefined;
  holder.url = undefined;
}

/** JSON parameters are always passed as text and cast with ::jsonb in the SQL. */
export function j(value: unknown): string {
  return JSON.stringify(value ?? null);
}
