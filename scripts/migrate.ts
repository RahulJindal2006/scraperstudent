/** Create or update the database tables. The app also does this by itself on first use. */
import { getDb } from "@/lib/db";

async function main() {
  const db = await getDb();
  const done = await db.query<{ id: string }>("select id from schema_migrations order by id");
  console.log(`Database is up to date (${done.rows.map((r) => r.id).join(", ")}).`);
  await db.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
