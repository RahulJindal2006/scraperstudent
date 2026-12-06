import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { expect, test } from "vitest";
import { getDb } from "@/lib/db";
import { lookupSponsor, upsertH1bRows } from "@/lib/h1b";
import { parseDolLcaXlsx, parseUscisCsv, yearFromName } from "@/lib/h1b-import";
import { freshWorld } from "./helpers";

test("USCIS Employer Data Hub: the older comma-separated layout", () => {
  const csv = [
    "Fiscal Year,Employer,Initial Approval,Initial Denial,Continuing Approval,Continuing Denial,NAICS,Tax ID,State,City,ZIP",
    '2022,"GOOGLE LLC","1,200",3,"4,100",10,54,1234,CA,MOUNTAIN VIEW,94043',
    "2022,GOOGLE LLC,5,0,7,0,51,1234,NY,NEW YORK,10011",
    "2022,TINY CO,0,1,0,0,54,9999,TX,AUSTIN,73301",
  ].join("\n");
  const rows = parseUscisCsv(Buffer.from(csv));
  expect(rows).toHaveLength(3);
  expect(rows[0]).toEqual({ name: "GOOGLE LLC", state: "CA", fiscalYear: 2022, approvals: 5300, denials: 13, source: "USCIS" });
  expect(rows[2]).toMatchObject({ name: "TINY CO", approvals: 0, denials: 1 });
});

test("USCIS Employer Data Hub: the newer tab-separated UTF-16 layout", () => {
  const header = ["Line by line", "Fiscal Year   ", "Employer (Petitioner) Name", "Tax ID", "Industry (NAICS) Code", "Petitioner City", "Petitioner State", "Petitioner Zip Code", "New Employment Approval", "New Employment Denial", "Continuation Approval", "Continuation Denial", "Change of Employer Approval", "Change of Employer Denial"];
  const line = ["1", "2024", "DATABRICKS INC", "5678", "54", "SAN FRANCISCO", "CA", "94105", "120", "1", "300", "2", "80", "0"];
  const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from([header.join("\t"), line.join("\t")].join("\r\n"), "utf16le")]);
  const rows = parseUscisCsv(buf);
  expect(rows).toEqual([{ name: "DATABRICKS INC", state: "CA", fiscalYear: 2024, approvals: 500, denials: 3, source: "USCIS" }]);
});

test("a file that is something else is refused with a clear message", () => {
  expect(() => parseUscisCsv(Buffer.from("Name,Email\nJane,jane@acme.com\n"))).toThrow(/does not look like a USCIS H-1B Employer Data Hub file/);
  expect(yearFromName("LCA_Disclosure_Data_FY2024_Q4.xlsx")).toBe(2024);
  expect(yearFromName("h1b_datahubexport-2023.csv")).toBe(2023);
  expect(yearFromName("LCA_FY24.xlsx")).toBe(2024);
});

test("DOL LCA disclosure workbook: certified H-1B applications counted per employer, then matched", async () => {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("LCA");
  ws.addRow(["CASE_NUMBER", "CASE_STATUS", "RECEIVED_DATE", "VISA_CLASS", "JOB_TITLE", "EMPLOYER_NAME", "EMPLOYER_STATE"]);
  const add = (status: string, visa: string, employer: string) => ws.addRow([`I-200-${ws.rowCount}`, status, "2024-01-01", visa, "Engineer", employer, "CA"]);
  add("Certified", "H-1B", "Stripe, Inc.");
  add("Certified - Withdrawn", "H-1B", "Stripe, Inc.");
  add("Denied", "H-1B", "Stripe, Inc.");
  add("Certified", "E-3 Australian", "Stripe, Inc.");
  add("Certified", "H-1B", "Figma Inc");
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lca-")), "LCA_Disclosure_Data_FY2024_Q4.xlsx");
  await wb.xlsx.writeFile(file);

  const rows = await parseDolLcaXlsx(file);
  expect(rows.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
    { name: "Figma Inc", state: "CA", fiscalYear: 2024, approvals: 1, denials: 0, source: "DOL LCA" },
    { name: "Stripe, Inc.", state: "CA", fiscalYear: 2024, approvals: 2, denials: 0, source: "DOL LCA" },
  ]);

  await freshWorld({ h1b: false });
  const db = await getDb();
  expect(await upsertH1bRows(db, rows)).toBe(2);
  // Importing the same file again replaces the numbers rather than adding to them.
  await upsertH1bRows(db, rows);
  const m = await lookupSponsor(db, "Stripe");
  expect(m).toMatchObject({ kind: "yes", source: "DOL LCA", approvals: 2, fiscalYear: 2024 });
  expect(m.evidence).toBe('DOL LCA disclosure data FY2024: 2 certified H-1B applications (as "Stripe, Inc.")');
});
