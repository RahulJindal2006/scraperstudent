/**
 * Demo mode support: load invented H-1B rows for the invented demo companies, so the
 * sponsorship step has something to match. Rows are marked with the source "DEMO".
 */
import type { Queryable } from "./db";
import { upsertH1bRows } from "./h1b";
import { demoH1bRows } from "./sandbox/data";

export async function ensureDemoData(q: Queryable): Promise<void> {
  // Only the demo rows matter here: real data loaded beside them does not cover the invented companies.
  const any = await q.query("select 1 from h1b_employers where source = 'DEMO' limit 1");
  if (any.rows.length) return;
  await upsertH1bRows(q, demoH1bRows().map((r) => ({ ...r, source: "DEMO" as const })));
}
