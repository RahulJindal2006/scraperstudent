/**
 * Readers for the two public H-1B datasets. Used by `npm run h1b:import`.
 *
 *  USCIS H-1B Employer Data Hub: one CSV per fiscal year. Older files are comma-separated
 *  UTF-8 ("Fiscal Year, Employer, Initial Approval, ..."); newer exports are tab-separated
 *  UTF-16 ("Employer (Petitioner) Name", "New Employment Approval", ...). Both are handled
 *  by looking at the header names rather than their positions.
 *
 *  DOL OFLC LCA disclosure data: one large .xlsx per fiscal year (or quarter), one row per
 *  application. Certified H-1B rows are counted per employer.
 */
import fs from "node:fs";
import Papa from "papaparse";
import type { H1bRow } from "./h1b";

function decode(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString("utf16le");
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.subarray(3).toString("utf8");
  // UTF-16 without a byte-order mark shows up as a zero byte after every ASCII character.
  if (buf.length > 4 && buf[1] === 0 && buf[3] === 0) return buf.toString("utf16le");
  return buf.toString("utf8");
}

const num = (v: unknown): number => {
  const n = Number(String(v ?? "").replace(/[, ]/g, ""));
  return Number.isFinite(n) ? n : 0;
};

export function yearFromName(name: string): number | null {
  const m = name.match(/(?:FY|fy)[ _-]?(\d{4}|\d{2})\b/) ?? name.match(/(20\d{2})/);
  if (!m) return null;
  const y = Number(m[1]);
  return y < 100 ? 2000 + y : y;
}

/** USCIS Employer Data Hub CSV (either format). */
export function parseUscisCsv(buf: Buffer, opts: { fileName?: string; year?: number | null } = {}): H1bRow[] {
  const text = decode(buf);
  const firstLine = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
  const delimiter = (firstLine.match(/\t/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? "\t" : ",";
  const parsed = Papa.parse<Record<string, string>>(text, { header: true, skipEmptyLines: "greedy", delimiter, transformHeader: (h) => h.trim() });
  const headers = parsed.meta.fields ?? [];
  const find = (re: RegExp) => headers.find((h) => re.test(h));
  const employer = find(/employer.*name/i) ?? find(/^employer$/i) ?? find(/petitioner.*name/i);
  const year = find(/fiscal\s*year/i);
  const state = find(/^(petitioner\s*)?state$/i);
  const approvals = headers.filter((h) => /approval/i.test(h));
  const denials = headers.filter((h) => /denial/i.test(h));
  if (!employer || !approvals.length) {
    throw new Error(`This does not look like a USCIS H-1B Employer Data Hub file. Columns found: ${headers.slice(0, 12).join(", ")}`);
  }
  const fallbackYear = opts.year ?? (opts.fileName ? yearFromName(opts.fileName) : null);
  const rows: H1bRow[] = [];
  for (const r of parsed.data) {
    const name = String(r[employer] ?? "").trim();
    if (!name) continue;
    const fy = year ? num(r[year]) : 0;
    const fiscalYear = fy || fallbackYear;
    if (!fiscalYear) throw new Error("The file has no Fiscal Year column. Pass the year with --year 2024.");
    rows.push({
      name,
      state: state ? String(r[state] ?? "").trim() || null : null,
      fiscalYear,
      approvals: approvals.reduce((s, h) => s + num(r[h]), 0),
      denials: denials.reduce((s, h) => s + num(r[h]), 0),
      source: "USCIS",
    });
  }
  return rows;
}

/** DOL LCA disclosure workbook, read as a stream because these files run to 100 MB and more. */
export async function parseDolLcaXlsx(path: string, opts: { year?: number | null } = {}): Promise<H1bRow[]> {
  const { default: ExcelJS } = await import("exceljs");
  const fiscalYear = opts.year ?? yearFromName(path.split(/[\\/]/).pop() ?? "");
  if (!fiscalYear) throw new Error("Could not tell the fiscal year from the file name. Pass it with --year 2024.");
  const counts = new Map<string, { name: string; state: string | null; n: number }>();
  const reader = new ExcelJS.stream.xlsx.WorkbookReader(fs.createReadStream(path), { sharedStrings: "cache", worksheets: "emit", hyperlinks: "ignore", styles: "ignore" });
  for await (const ws of reader) {
    let col: { employer: number; status: number; visa: number; state: number } | null = null;
    for await (const row of ws) {
      const values = row.values as unknown[];
      if (!col) {
        const idx = (re: RegExp) => values.findIndex((v) => typeof v === "string" && re.test(v.trim()));
        const employer = idx(/^EMPLOYER_NAME$/i);
        const status = idx(/^CASE_STATUS$/i);
        if (employer < 0 || status < 0) continue; // not the header row yet
        col = { employer, status, visa: idx(/^VISA_CLASS$/i), state: idx(/^EMPLOYER_STATE$/i) };
        continue;
      }
      const status = String(values[col.status] ?? "");
      if (!/^certified/i.test(status)) continue;
      if (col.visa >= 0 && !/^h-?1b$/i.test(String(values[col.visa] ?? "").trim())) continue;
      const name = String(values[col.employer] ?? "").trim();
      if (!name) continue;
      const key = name.toUpperCase();
      const cur = counts.get(key);
      if (cur) cur.n++;
      else counts.set(key, { name, state: col.state >= 0 ? String(values[col.state] ?? "").trim() || null : null, n: 1 });
    }
    if (col) break; // the data is on the first sheet that has the expected header
  }
  if (!counts.size) throw new Error("No certified H-1B rows found. Is this a DOL LCA disclosure file (columns EMPLOYER_NAME, CASE_STATUS, VISA_CLASS)?");
  return [...counts.values()].map((c) => ({ name: c.name, state: c.state, fiscalYear, approvals: c.n, denials: 0, source: "DOL LCA" as const }));
}
