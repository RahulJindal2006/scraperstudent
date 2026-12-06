import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { getDb } from "@/lib/db";
import { MIGRATIONS } from "@/lib/db/schema";
import { freshWorld } from "./helpers";

test("the SQL files for Supabase match the schema the app applies", () => {
  for (const m of MIGRATIONS) {
    const file = path.resolve(__dirname, `../supabase/migrations/${m.id}.sql`);
    expect(fs.existsSync(file), `${m.id}.sql is missing: run "npm run db:sql"`).toBe(true);
    expect(fs.readFileSync(file, "utf8").endsWith(m.sql), `${m.id}.sql is out of date: run "npm run db:sql"`).toBe(true);
  }
});

test("every table has row level security switched on", async () => {
  await freshWorld({ h1b: false });
  const db = await getDb();
  const rows = (await db.query<{ relname: string; relrowsecurity: boolean }>(
    "select c.relname, c.relrowsecurity from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'r' order by 1",
  )).rows;
  expect(rows.length).toBe(14);
  expect(rows.filter((r) => !r.relrowsecurity).map((r) => r.relname)).toEqual([]);
});
