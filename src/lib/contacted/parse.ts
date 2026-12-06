/**
 * Reading "people I already emailed" out of whatever the user has: a messy paste, a CSV,
 * or an Excel file (including a tracker exported by this app).
 */
import Papa from "papaparse";
import { canonicalLinkedinUrl, normalizeEmail, titleCaseName } from "../normalize";

export type ContactedEntry = { email: string; name?: string | null; company?: string | null; linkedinUrl?: string | null };

const EMAIL_RE = /(?:mailto:)?[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
// "Jane Doe <jane@x.com>" or "\"Doe, Jane\" <jane@x.com>"
const NAMED_RE = /(?:"([^"\n]{1,80})"|([^<>,;\n"]{1,80}?))\s*<\s*(?:mailto:)?([A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+)\s*>/g;

function cleanName(raw: string | undefined): string | null {
  if (!raw) return null;
  let s = raw.replace(/^(to|cc|bcc|from)\s*:/i, "").trim().replace(/^['"]+|['"]+$/g, "").trim();
  if (!s || s.includes("@") || !/[A-Za-z]/.test(s) || s.length > 80) return null;
  const comma = s.match(/^([^,]+),\s*([^,]+)$/);
  if (comma) s = `${comma[2].trim()} ${comma[1].trim()}`;
  return titleCaseName(s);
}

/**
 * Pull every valid address out of pasted text: one per line, comma or semicolon lists,
 * or a block copied from Gmail. Everything else is ignored, and counted.
 */
export function parsePasted(text: string): { entries: ContactedEntry[]; invalidLines: number } {
  const byEmail = new Map<string, ContactedEntry>();

  for (const m of text.matchAll(NAMED_RE)) {
    const email = normalizeEmail(m[3]);
    if (!email) continue;
    const name = cleanName(m[1] ?? m[2]);
    const cur = byEmail.get(email);
    if (!cur) byEmail.set(email, { email, name });
    else if (!cur.name && name) cur.name = name;
  }
  for (const m of text.matchAll(EMAIL_RE)) {
    const email = normalizeEmail(m[0]);
    if (email && !byEmail.has(email)) byEmail.set(email, { email });
  }

  // Count what could not be used: lines with no valid address, and broken addresses inside lists.
  let invalidLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const valid = [...line.matchAll(EMAIL_RE)].filter((m) => normalizeEmail(m[0])).length;
    if (!valid) {
      invalidLines++;
      continue;
    }
    for (const chunk of line.split(/[,;]/)) {
      if (chunk.includes("@") && ![...chunk.matchAll(EMAIL_RE)].some((m) => normalizeEmail(m[0]))) invalidLines++;
    }
  }
  return { entries: [...byEmail.values()], invalidLines };
}

export type UploadOptions = {
  /** Zero-based column to read addresses from. Omit to auto-detect. */
  emailColumn?: number | null;
  /** Import every row even when an Outreach status column says "Not contacted". */
  includeNotContacted?: boolean;
};

export type UploadParse = {
  fileName: string;
  sheetName: string | null;
  headers: string[];
  emailColumn: number | null;
  nameColumn: number | null;
  companyColumn: number | null;
  linkedinColumn: number | null;
  statusColumn: number | null;
  totalRows: number;
  entries: ContactedEntry[];
  /** Rows left out because their status is "Not contacted" (or blank). */
  skippedByStatus: number;
  /** Rows with no valid address in the chosen column. */
  invalidRows: number;
  statusCounts: Record<string, number>;
};

type Grid = { name: string | null; rows: string[][]; links: Map<string, string> };

const isEmailish = (s: string) => Boolean(normalizeEmail(s));

function headerIndex(headers: string[], tests: RegExp[], reject?: RegExp): number | null {
  for (const re of tests) {
    const i = headers.findIndex((h) => re.test(h.trim()) && !(reject && reject.test(h.trim())));
    if (i >= 0) return i;
  }
  return null;
}

async function readXlsx(buf: Buffer): Promise<Grid[]> {
  const { default: ExcelJS } = await import("exceljs");
  const wb = new ExcelJS.Workbook();
  // exceljs' typings predate Node's generic Buffer type.
  await wb.xlsx.load(buf as unknown as Parameters<typeof wb.xlsx.load>[0]);
  const grids: Grid[] = [];
  wb.eachSheet((ws) => {
    const rows: string[][] = [];
    const links = new Map<string, string>();
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const out: string[] = [];
      row.eachCell({ includeEmpty: true }, (cell, col) => {
        let text = "";
        try {
          text = (cell.text ?? "").toString();
        } catch {
          text = "";
        }
        if (cell.value instanceof Date) text = cell.value.toISOString().slice(0, 10);
        out[col - 1] = text.trim();
        const link = cell.hyperlink;
        if (typeof link === "string" && link) links.set(`${rowNumber}:${col - 1}`, link);
      });
      for (let i = 0; i < out.length; i++) out[i] ??= "";
      (out as string[] & { __row?: number }).__row = rowNumber;
      rows.push(out);
    });
    grids.push({ name: ws.name, rows, links });
  });
  return grids;
}

function readCsv(text: string): Grid[] {
  const parsed = Papa.parse<string[]>(text.replace(/^﻿/, ""), { skipEmptyLines: "greedy" });
  const rows = (parsed.data as unknown[]).filter(Array.isArray).map((r) => (r as unknown[]).map((c) => String(c ?? "").trim()));
  return [{ name: null, rows, links: new Map() }];
}

function emailCount(grid: Grid): number {
  let n = 0;
  for (const row of grid.rows.slice(0, 400)) for (const cell of row) if (isEmailish(cell)) n++;
  return n;
}

/** Parse an uploaded CSV or Excel file and work out which columns hold what. */
export async function parseUpload(fileName: string, buf: Buffer, opts: UploadOptions = {}): Promise<UploadParse> {
  const isExcel = /\.xlsx$/i.test(fileName) || (buf[0] === 0x50 && buf[1] === 0x4b);
  if (/\.xls$/i.test(fileName) && !isExcel) throw new Error("Old .xls files are not supported. Save the file as .xlsx or .csv and upload it again.");
  const grids = isExcel ? await readXlsx(buf) : readCsv(buf.toString("utf8"));
  if (!grids.length) throw new Error("The file has no sheets.");

  // Our own tracker keeps addresses on "Recruiter Emails"; otherwise use the sheet with the most addresses.
  const grid = grids.find((g) => g.name === "Recruiter Emails") ?? [...grids].sort((a, b) => emailCount(b) - emailCount(a))[0];

  // The header row is the first of the top 20 rows that names an email column.
  // An exact "Email" heading wins over a row that merely mentions the word.
  let headerRow = -1;
  for (const test of [/^(work\s*)?e-?mail(\s*address)?$/i, /e-?mail/i]) {
    for (let i = 0; i < Math.min(20, grid.rows.length) && headerRow < 0; i++) {
      const row = grid.rows[i];
      if (row.some((c) => test.test(c)) && row.filter((c) => c).length >= 1 && !row.some(isEmailish)) headerRow = i;
    }
    if (headerRow >= 0) break;
  }
  const width = Math.max(0, ...grid.rows.map((r) => r.length));
  const headers = headerRow >= 0 ? Array.from({ length: width }, (_, i) => grid.rows[headerRow][i] ?? "") : Array.from({ length: width }, (_, i) => `Column ${i + 1}`);
  const body = grid.rows.slice(headerRow + 1);

  const validIn = (col: number) => body.reduce((n, r) => n + (isEmailish(r[col] ?? "") ? 1 : 0), 0);
  let emailColumn = opts.emailColumn ?? null;
  if (emailColumn === null || emailColumn < 0 || emailColumn >= width) {
    emailColumn = headerIndex(headers, [/^e-?mail(\s*address)?$/i, /^work e-?mail$/i]);
    if (emailColumn === null || validIn(emailColumn) === 0) {
      let bestCol = -1;
      let bestN = 0;
      for (let c = 0; c < width; c++) {
        const n = validIn(c);
        if (n > bestN) {
          bestN = n;
          bestCol = c;
        }
      }
      emailColumn = bestCol >= 0 ? bestCol : null;
    }
  }

  const hasHeaders = headerRow >= 0;
  const nameColumn = hasHeaders ? headerIndex(headers, [/^(full\s*)?name$/i, /^(recruiter|contact)(\s*name)?$/i, /name/i], /company|file|first|last|user/i) : null;
  const firstColumn = hasHeaders ? headerIndex(headers, [/^first\s*name$/i]) : null;
  const lastColumn = hasHeaders ? headerIndex(headers, [/^last\s*name$/i, /^surname$/i]) : null;
  const companyColumn = hasHeaders ? headerIndex(headers, [/^company(\s*name)?$/i, /^(organization|organisation|employer|account)$/i, /company/i], /type|domain|size|url/i) : null;
  const linkedinColumn = hasHeaders ? headerIndex(headers, [/linkedin/i]) : null;
  const statusColumn = hasHeaders ? headerIndex(headers, [/^outreach\s*status$/i, /^status$/i]) : null;

  const entries = new Map<string, ContactedEntry>();
  const statusCounts: Record<string, number> = {};
  let skippedByStatus = 0;
  let invalidRows = 0;
  let totalRows = 0;

  for (const row of body) {
    if (!row.some((c) => c)) continue;
    totalRows++;
    const rowNumber = (row as string[] & { __row?: number }).__row;
    let raw = emailColumn !== null ? (row[emailColumn] ?? "") : "";
    const link = emailColumn !== null && rowNumber ? grid.links.get(`${rowNumber}:${emailColumn}`) : undefined;
    if (!isEmailish(raw) && link) raw = link;
    const email = normalizeEmail(raw);
    if (!email) {
      invalidRows++;
      continue;
    }
    if (statusColumn !== null) {
      const status = (row[statusColumn] ?? "").trim() || "(blank)";
      statusCounts[status] = (statusCounts[status] ?? 0) + 1;
      const notContacted = /^(not contacted|\(blank\))$/i.test(status);
      if (notContacted && !opts.includeNotContacted) {
        skippedByStatus++;
        continue;
      }
    }
    const name =
      nameColumn !== null && row[nameColumn]
        ? row[nameColumn]
        : firstColumn !== null && lastColumn !== null
          ? `${row[firstColumn] ?? ""} ${row[lastColumn] ?? ""}`.trim()
          : "";
    const liLink = linkedinColumn !== null && rowNumber ? grid.links.get(`${rowNumber}:${linkedinColumn}`) : undefined;
    const linkedinUrl = linkedinColumn !== null ? canonicalLinkedinUrl(liLink ?? row[linkedinColumn] ?? "") : null;
    if (!entries.has(email)) {
      entries.set(email, {
        email,
        name: name && !name.includes("@") ? name : null,
        company: companyColumn !== null ? row[companyColumn] || null : null,
        linkedinUrl,
      });
    }
  }

  return {
    fileName,
    sheetName: grid.name,
    headers,
    emailColumn,
    nameColumn,
    companyColumn,
    linkedinColumn,
    statusColumn,
    totalRows,
    entries: [...entries.values()],
    skippedByStatus,
    invalidRows,
    statusCounts,
  };
}
