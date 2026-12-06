/**
 * The Excel workbook (spec section 7) and the CSV export.
 *
 * Counts on the Summary sheet and on the Companies sheet are live formulas over the other
 * sheets, so they stay right when rows are deleted or edited in Excel. Each formula is
 * also given its computed value so previews that do not recalculate still show numbers.
 */
import ExcelJS from "exceljs";
import Papa from "papaparse";
import { getDb } from "./db";
import { SPONSORSHIP_LABELS } from "./h1b";
import { EMAIL_FLAG_LABELS, type EmailFlag } from "./normalize";
import { cleanPlanName } from "./plan/parse";
import { ADAPTERS, isSourceId } from "./providers";
import { OUTREACH_STATUSES, requireRun, runCompanies, runContacts, type CompanyView, type ContactView } from "./runs";

const FONT = "Arial";
const HEADER_FILL = "FF1F3A5F";
const INPUT_FILL = "FFFFF2CC"; // light yellow: the columns the user fills in
const LINK = "FF0563C1";
const BORDER = "FFD9D9D9";

export const EMAIL_COLUMNS = [
  "#", "Name", "Title", "Company", "Email", "Email check", "Email source", "Location", "Country", "Fit for target roles", "Fit reason",
  "US visa sponsorship", "Sponsorship evidence", "LinkedIn", "Outreach status", "Date emailed", "Notes",
] as const;
export const NO_EMAIL_COLUMNS = ["#", "Name", "Title", "Company", "Why no email", "Location", "Country", "Fit for target roles", "US visa sponsorship", "LinkedIn"] as const;
export const COMPANY_COLUMNS = ["Company", "Domain", "Company type", "US visa sponsorship", "Sponsorship evidence", "Contacts with email", "Contacts without email"] as const;

const sourceLabel = (id: string | null) => (id && isSourceId(id) ? ADAPTERS[id].meta.label : (id ?? ""));

export type ExportData = {
  planName: string;
  requestText: string;
  isDemo: boolean;
  emails: ContactView[];
  noEmail: ContactView[];
  companies: CompanyView[];
  hqByDomain: Map<string, string | null>;
  skippedAlreadyContacted: number;
  creditsByProvider: Array<{ provider: string; credits: number }>;
};

export async function loadExportData(userId: string, runId: string): Promise<ExportData> {
  const run = await requireRun(userId, runId);
  const db = await getDb();
  const contacts = await runContacts(userId, runId);
  const companies = (await runCompanies(userId, runId)).filter((c) => c.status === "active");
  const credits = (await db.query<{ provider: string; credits: number }>("select provider, sum(credits)::float8 as credits from credit_ledger where run_id = $1 group by provider order by provider", [runId])).rows;
  const skipped = contacts.filter((c) => c.status === "skipped" && c.skipType !== "found_before").length;
  return {
    planName: run.plan_name,
    requestText: run.request_text,
    isDemo: run.is_demo,
    emails: contacts.filter((c) => c.status === "found" && c.email),
    noEmail: contacts.filter((c) => c.status === "no_email"),
    companies,
    hqByDomain: new Map(companies.map((c) => [c.domain, c.hqCountry])),
    skippedAlreadyContacted: skipped,
    creditsByProvider: credits.filter((c) => c.credits > 0).map((c) => ({ provider: c.provider, credits: Math.round(c.credits * 100) / 100 })),
  };
}

/** The recruiter's country when the source gives it, otherwise the company's HQ country. */
function countryOf(c: ContactView, data: ExportData): string {
  return c.country ?? data.hqByDomain.get(c.companyDomain) ?? "";
}

export function exportFileName(planName: string, ext: "xlsx" | "csv", date = new Date()): string {
  return `Recruiter Emails - ${cleanPlanName(planName)} - ${date.toISOString().slice(0, 10)}.${ext}`;
}

function styleHeader(ws: ExcelJS.Worksheet, columns: readonly string[], widths: number[]): void {
  const row = ws.getRow(1);
  columns.forEach((name, i) => {
    const cell = row.getCell(i + 1);
    cell.value = name;
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: "FFFFFFFF" } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: HEADER_FILL } };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    cell.border = { bottom: { style: "thin", color: { argb: BORDER } } };
    ws.getColumn(i + 1).width = widths[i] ?? 16;
  });
  row.height = 30;
  ws.views = [{ state: "frozen", xSplit: 2, ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
}

function link(cell: ExcelJS.Cell, text: string, hyperlink: string): void {
  cell.value = { text, hyperlink };
  cell.font = { name: FONT, size: 10, color: { argb: LINK }, underline: true };
}

function sheetRef(name: string): string {
  return /[^A-Za-z0-9_]/.test(name) ? `'${name.replace(/'/g, "''")}'` : name;
}

export async function buildWorkbook(data: ExportData, now = new Date()): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "ScraperStudent";
  wb.created = now;

  // Sheets are created in the order they should appear; Summary is filled in last.
  const summary = wb.addWorksheet("Summary");
  const emails = wb.addWorksheet("Recruiter Emails");
  const noEmail = wb.addWorksheet("No Email Found");
  const companies = wb.addWorksheet("Companies");
  const base: Partial<ExcelJS.Font> = { name: FONT, size: 10 };

  // ---- Recruiter Emails -------------------------------------------------------------
  styleHeader(emails, EMAIL_COLUMNS, [5, 24, 30, 26, 34, 18, 14, 24, 15, 12, 46, 30, 50, 40, 16, 14, 32]);
  data.emails.forEach((c, i) => {
    const r = emails.getRow(i + 2);
    const flags = (c.emailFlags as EmailFlag[]).map((f) => EMAIL_FLAG_LABELS[f] ?? f);
    const values: Array<string | number | null> = [
      i + 1, c.name, c.title ?? "", c.company, null, c.emailCheck ?? "", sourceLabel(c.emailSource), c.location ?? "", countryOf(c, data),
      c.fit ?? "", c.fitReason ?? "", c.sponsorship ?? "", c.sponsorshipEvidence ?? "", null, c.outreachStatus || "Not contacted", null, c.notes ?? "",
    ];
    values.forEach((v, col) => {
      const cell = r.getCell(col + 1);
      if (v !== null) cell.value = v;
      cell.font = base;
      cell.alignment = { vertical: "top", wrapText: [2, 10, 12, 16].includes(col) };
    });
    link(r.getCell(5), c.email!, `mailto:${c.email}`);
    if (flags.length) r.getCell(6).note = `Double-check: ${flags.join("; ")}.`;
    if (c.linkedin) link(r.getCell(14), c.linkedin, c.linkedin);
    r.getCell(15).dataValidation = {
      type: "list",
      allowBlank: false,
      formulae: [`"${OUTREACH_STATUSES.join(",")}"`],
      showErrorMessage: true,
      errorTitle: "Outreach status",
      error: "Pick one of the listed statuses.",
    };
    const date = r.getCell(16);
    date.numFmt = "yyyy-mm-dd";
    if (c.dateEmailed && /^\d{4}-\d{2}-\d{2}$/.test(c.dateEmailed)) date.value = new Date(`${c.dateEmailed}T00:00:00Z`);
    for (const col of [15, 16, 17]) r.getCell(col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: INPUT_FILL } };
  });

  // ---- No Email Found ---------------------------------------------------------------
  styleHeader(noEmail, NO_EMAIL_COLUMNS, [5, 24, 30, 26, 56, 24, 15, 12, 30, 40]);
  data.noEmail.forEach((c, i) => {
    const r = noEmail.getRow(i + 2);
    const values: Array<string | number | null> = [i + 1, c.name, c.title ?? "", c.company, c.noEmailReason ?? "No source returned an email.", c.location ?? "", countryOf(c, data), c.fit ?? "", c.sponsorship ?? "", null];
    values.forEach((v, col) => {
      const cell = r.getCell(col + 1);
      if (v !== null) cell.value = v;
      cell.font = base;
      cell.alignment = { vertical: "top", wrapText: [2, 4].includes(col) };
    });
    if (c.linkedin) link(r.getCell(10), c.linkedin, c.linkedin);
  });

  // ---- Companies --------------------------------------------------------------------
  styleHeader(companies, COMPANY_COLUMNS, [30, 26, 16, 34, 60, 14, 14]);
  const nE = Math.max(1, data.emails.length) + 1;
  const nN = Math.max(1, data.noEmail.length) + 1;
  const nC = Math.max(1, data.companies.length) + 1;
  const E = sheetRef("Recruiter Emails");
  const N = sheetRef("No Email Found");
  data.companies.forEach((c, i) => {
    const rowNo = i + 2;
    const r = companies.getRow(rowNo);
    [c.name, c.domain, c.companyType ?? "", c.sponsorship ?? "", c.sponsorshipEvidence ?? ""].forEach((v, col) => {
      const cell = r.getCell(col + 1);
      cell.value = v;
      cell.font = base;
      cell.alignment = { vertical: "top", wrapText: col === 4 };
    });
    r.getCell(6).value = { formula: `COUNTIF(${E}!$D$2:$D$${nE},A${rowNo})`, result: data.emails.filter((x) => x.company === c.name).length };
    r.getCell(7).value = { formula: `COUNTIF(${N}!$D$2:$D$${nN},A${rowNo})`, result: data.noEmail.filter((x) => x.company === c.name).length };
    r.getCell(6).font = base;
    r.getCell(7).font = base;
  });

  // ---- Summary ----------------------------------------------------------------------
  summary.getColumn(1).width = 44;
  summary.getColumn(2).width = 80;
  summary.views = [{ showGridLines: false }];
  let row = 1;
  const put = (label: string | null, value: ExcelJS.CellValue, opts: { bold?: boolean; wrap?: boolean; size?: number; numFmt?: string } = {}) => {
    const r = summary.getRow(row++);
    if (label !== null) {
      r.getCell(1).value = label;
      r.getCell(1).font = { ...base, bold: opts.bold ?? false, size: opts.size ?? 10 };
      r.getCell(1).alignment = { vertical: "top", wrapText: true };
    }
    if (value !== null && value !== undefined) {
      const c = r.getCell(2);
      c.value = value;
      c.font = base;
      c.alignment = { vertical: "top", horizontal: "left", wrapText: opts.wrap ?? false };
      if (opts.numFmt) c.numFmt = opts.numFmt;
    }
    return r;
  };
  const heading = (text: string) => {
    row++;
    const r = summary.getRow(row++);
    r.getCell(1).value = text;
    r.getCell(1).font = { ...base, bold: true, size: 11 };
    r.getCell(1).border = { bottom: { style: "thin", color: { argb: BORDER } } };
    r.getCell(2).border = { bottom: { style: "thin", color: { argb: BORDER } } };
  };
  const count = (label: string, formula: string, result: number) => put(label, { formula, result });

  const banner = (text: string, size: number) => {
    const r = put(text, null, { bold: true, size });
    summary.mergeCells(r.number, 1, r.number, 2);
    r.getCell(1).alignment = { vertical: "middle", wrapText: true };
    r.height = size * 1.8;
  };
  banner(`Recruiter Emails: ${data.planName}`, 14);
  if (data.isDemo) banner("DEMO DATA. Every company and person in this file is invented (\".example\" domains). Do not email these addresses.", 10);
  put("Date", new Date(`${now.toISOString().slice(0, 10)}T00:00:00Z`), { numFmt: "yyyy-mm-dd" });
  put("Original request", data.requestText, { wrap: true });
  const usedSources = [...new Set(data.emails.map((c) => sourceLabel(c.emailSource)).filter(Boolean))];
  put("Sources used", usedSources.join(", ") || "None", { wrap: true });
  put(
    "Credits spent",
    data.creditsByProvider.length ? data.creditsByProvider.map((c) => `${sourceLabel(c.provider)}: ${c.credits}`).join(", ") : "None",
    { wrap: true },
  );

  heading("Counts");
  count("Total emails", `COUNTA(${E}!$E$2:$E$${nE})`, data.emails.length);
  count("Recruiters without email", `COUNTA(${N}!$B$2:$B$${nN})`, data.noEmail.length);
  count("Companies covered", `COUNTIF(Companies!$F$2:$F$${nC},">0")`, new Set(data.emails.map((c) => c.company)).size);
  const flagged = data.emails.filter((c) => c.emailCheck === "Risky" || (c.emailCheck ?? "").startsWith("Guessed")).length;
  count("Emails flagged to double-check", `COUNTIF(${E}!$F$2:$F$${nE},"Risky")+COUNTIF(${E}!$F$2:$F$${nE},"Guessed*")`, flagged);
  put("People skipped – already contacted", data.skippedAlreadyContacted);

  heading("Emails by country");
  const countries = [...new Set(data.emails.map((c) => countryOf(c, data)).filter(Boolean))].sort();
  if (!countries.length) put("(none)", null);
  for (const name of countries) {
    const at = row;
    count(name, `COUNTIF(${E}!$I$2:$I$${nE},A${at})`, data.emails.filter((c) => countryOf(c, data) === name).length);
  }

  heading("Emails by fit for target roles");
  for (const fit of ["High", "Medium", "Low"]) {
    const at = row;
    count(fit, `COUNTIF(${E}!$J$2:$J$${nE},A${at})`, data.emails.filter((c) => c.fit === fit).length);
  }

  heading("Emails by US visa sponsorship");
  for (const label of SPONSORSHIP_LABELS) {
    const at = row;
    count(label, `COUNTIF(${E}!$L$2:$L$${nE},A${at})`, data.emails.filter((c) => c.sponsorship === label).length);
  }

  heading("How to use this file");
  const notes = [
    "The Recruiter Emails sheet is sorted by fit, then company. Start with the High rows.",
    "Fill in Outreach status, then re-upload this file on the Already Contacted page. Rows you have marked as anything other than \"Not contacted\" are added to your list and never returned again.",
    "The three light-yellow columns (Outreach status, Date emailed, Notes) are yours to edit. Date emailed uses the form 2026-12-31.",
    "Email check: Verified = confirmed by the verification service. Likely = the source says it is good, not independently confirmed. Risky = look before you send (hover the cell for why). Guessed – unverified = worked out from a pattern, not observed.",
    "Email source names the service each address came from. Addresses are never invented by ScraperStudent.",
    "Country is the recruiter's own country when the source gives it, otherwise the company's headquarters country.",
    "US visa sponsorship: \"Yes – known H-1B sponsor\" means the employer has sponsored H-1B workers before, according to US government data (see Sponsorship evidence). It is not a promise for any role. Full-time H-1B sponsorship does not guarantee internships for international students, who usually work on CPT or OPT; ask each company about its intern policy.",
    "The counts on this sheet are formulas, so they update if you delete rows.",
  ];
  for (const n of notes) {
    const r = put(`•  ${n}`, null);
    summary.mergeCells(r.number, 1, r.number, 2);
    r.getCell(1).alignment = { vertical: "top", wrapText: true };
    r.height = Math.max(15, Math.ceil(n.length / 115) * 14);
  }

  // Printing: each sheet fits the page width, with the header row repeated.
  summary.pageSetup = { orientation: "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  for (const ws of [emails, noEmail, companies]) {
    ws.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: "1:1" };
  }

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out as ArrayBuffer);
}

/** Leading = + - @ would be run as a formula by some spreadsheet apps when a CSV is opened. */
function csvSafe(v: string | number | null | undefined): string | number {
  if (typeof v === "number") return v;
  const s = v ?? "";
  return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
}

export function buildCsv(data: ExportData): string {
  const rows = data.emails.map((c, i) => [
    i + 1, c.name, c.title ?? "", c.company, c.email ?? "", c.emailCheck ?? "", sourceLabel(c.emailSource), c.location ?? "", countryOf(c, data),
    c.fit ?? "", c.fitReason ?? "", c.sponsorship ?? "", c.sponsorshipEvidence ?? "", c.linkedin ?? "", c.outreachStatus || "Not contacted", c.dateEmailed ?? "", c.notes ?? "",
  ].map(csvSafe));
  return `﻿${Papa.unparse({ fields: [...EMAIL_COLUMNS], data: rows })}`;
}
