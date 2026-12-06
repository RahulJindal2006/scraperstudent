/**
 * Load public H-1B data into the database, for the "US visa sponsorship" labels.
 *
 *   npm run h1b:import -- path/to/h1b_datahubexport-2024.csv
 *   npm run h1b:import -- path/to/LCA_Disclosure_Data_FY2024_Q4.xlsx --year 2024
 *
 * Download the files yourself (they are free, from US government sites):
 *   USCIS H-1B Employer Data Hub files  https://www.uscis.gov/archive/h-1b-employer-data-hub-files
 *   DOL OFLC performance data (LCA)     https://www.dol.gov/agencies/eta/foreign-labor/performance
 *
 * Importing a file again replaces that file's earlier numbers; it never double-counts.
 */
import fs from "node:fs";
import { getDb } from "@/lib/db";
import { h1bDatasetSummary, upsertH1bRows } from "@/lib/h1b";
import { parseDolLcaXlsx, parseUscisCsv } from "@/lib/h1b-import";

async function main() {
  const args = process.argv.slice(2);
  const yearAt = args.indexOf("--year");
  const year = yearAt >= 0 ? Number(args[yearAt + 1]) : null;
  const yearValueAt = yearAt >= 0 ? yearAt + 1 : -1;
  const files = args.filter((a, i) => !a.startsWith("--") && i !== yearValueAt);
  if (!files.length) {
    console.error("Usage: npm run h1b:import -- <file.csv | file.xlsx> [more files] [--year 2024]");
    process.exit(1);
  }
  const db = await getDb();
  for (const file of files) {
    if (!fs.existsSync(file)) {
      console.error(`File not found: ${file}`);
      process.exit(1);
    }
    console.log(`Reading ${file} …`);
    const rows = /\.xlsx$/i.test(file) ? await parseDolLcaXlsx(file, { year }) : parseUscisCsv(fs.readFileSync(file), { fileName: file, year });
    const written = await upsertH1bRows(db, rows);
    console.log(`  ${rows.length.toLocaleString()} lines read, ${written.toLocaleString()} employers stored (${rows[0]?.source}).`);
  }
  console.log("\nLoaded data:");
  for (const s of await h1bDatasetSummary(db)) console.log(`  ${s.source} FY${s.fiscal_year}: ${s.employers.toLocaleString()} employers`);
  await db.close();
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
