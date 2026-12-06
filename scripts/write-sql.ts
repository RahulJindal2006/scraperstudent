/** Write the schema as plain SQL files, for pasting into the Supabase SQL editor or `supabase db push`. */
import fs from "node:fs";
import path from "node:path";
import { MIGRATIONS } from "@/lib/db/schema";

const dir = path.resolve(process.cwd(), "supabase/migrations");
fs.mkdirSync(dir, { recursive: true });
for (const m of MIGRATIONS) {
  const file = path.join(dir, `${m.id}.sql`);
  const header = [
    '-- Generated from src/lib/db/schema.ts by "npm run db:sql". Edit that file, not this one.',
    "-- If you paste this into the Supabase SQL editor yourself, the two statements below record",
    "-- that it has been applied, so the app does not try to apply it again.",
    "create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now());",
    "alter table schema_migrations enable row level security;",
    `insert into schema_migrations (id) values ('${m.id}') on conflict do nothing;`,
    "",
  ].join("\n");
  fs.writeFileSync(file, `${header}${m.sql}`);
  console.log(`Wrote ${path.relative(process.cwd(), file)}`);
}
