/**
 * End-to-end tests of the whole flow against the local Apollo and Hunter stand-ins.
 * The first three tests are the spec's "definition of done".
 */
import ExcelJS from "exceljs";
import { beforeAll, describe, expect, test } from "vitest";
import type { User } from "@/lib/auth";
import { parsePasted, parseUpload } from "@/lib/contacted/parse";
import { addEntries, listEntries, previewEntries } from "@/lib/contacted/store";
import { getDb } from "@/lib/db";
import { HttpError } from "@/lib/errors";
import { buildCsv, buildWorkbook, COMPANY_COLUMNS, EMAIL_COLUMNS, exportFileName, loadExportData, NO_EMAIL_COLUMNS } from "@/lib/export";
import { advanceRun, runInline } from "@/lib/pipeline/runner";
import { cancelRun, confirmRun, createDraftRun, estimateDraft, findMore, includeAnyway, includeAnywayCost, markEmailed, removeContacts, requireRun, runCompanies, runContacts, runLogs, toSummary, updatePlan, type ContactView } from "@/lib/runs";
import { resetSandbox, sandboxCalls, sandboxCreditsUsed } from "@/lib/sandbox";
import { connect, EXAMPLE, freshWorld, OTHER_USER, runSearch } from "./helpers";

const found = (list: ContactView[]) => list.filter((c) => c.status === "found");
const paidCalls = () => sandboxCalls().filter((c) => /people\/match|mixed_companies|domain-search|email-finder|email-verifier/.test(c.path));

async function apolloIds(userId: string, emails: string[]): Promise<string[]> {
  const db = await getDb();
  const rows = (await db.query<{ id: string }>("select provider_ids ->> 'apollo' as id from people where user_id = $1 and email = any($2::text[])", [userId, emails])).rows;
  return rows.map((r) => r.id).filter(Boolean);
}

async function ledger(runId: string): Promise<Record<string, number>> {
  const db = await getDb();
  const rows = (await db.query<{ provider: string; total: number }>("select provider, sum(credits)::float8 as total from credit_ledger where run_id = $1 group by provider", [runId])).rows;
  return Object.fromEntries(rows.map((r) => [r.provider, r.total]));
}

describe("definition of done", () => {
  let user: User;
  let first: Awaited<ReturnType<typeof runSearch>>;
  let contacts: ContactView[];
  let workbook: Buffer;

  beforeAll(async () => {
    user = await freshWorld();
    first = await runSearch(user, EXAMPLE);
    contacts = await runContacts(user.id, first.run.id);
    workbook = await buildWorkbook(await loadExportData(user.id, first.run.id));
  });

  test("1. the example request produces a workbook that matches the spec", async () => {
    expect(first.run.status).toBe("completed");
    const emails = found(contacts);
    expect(emails.length).toBeGreaterThan(150);
    expect(emails.length).toBeLessThanOrEqual(200);

    // No duplicate people.
    expect(new Set(emails.map((c) => c.email)).size).toBe(emails.length);
    expect(new Set(emails.map((c) => c.linkedin)).size).toBe(emails.length);
    expect(new Set(emails.map((c) => `${c.name}|${c.companyDomain}`)).size).toBe(emails.length);

    // Max 4 per company, and only the kinds of recruiter that were asked for.
    const perCompany = new Map<string, number>();
    for (const c of emails) perCompany.set(c.companyDomain, (perCompany.get(c.companyDomain) ?? 0) + 1);
    expect(Math.max(...perCompany.values())).toBeLessThanOrEqual(4);
    for (const c of emails) expect(c.title).toMatch(/University|Campus|Early/);
    expect(emails.some((c) => /Finance|Sales|Intern$/.test(c.title ?? ""))).toBe(false);

    // A source on every email, and a check label on every email.
    for (const c of emails) {
      expect(["apollo", "hunter"]).toContain(c.emailSource);
      expect(["Verified", "Likely", "Risky", "Guessed – unverified"]).toContain(c.emailCheck);
    }
    // Suspect addresses are flagged.
    const short = emails.filter((c) => c.email!.split("@")[0].length <= 2);
    expect(short.length).toBeGreaterThan(0);
    for (const c of short) expect(c.emailCheck).toBe("Risky");
    expect(emails.some((c) => c.emailCheck === "Guessed – unverified")).toBe(true);
    // Addresses that failed verification are not presented as emails.
    expect(contacts.some((c) => c.status === "no_email" && /failed verification/.test(c.noEmailReason ?? ""))).toBe(true);

    // Sponsorship: every kept US employer is a known sponsor; Canadian employers are labelled, not dropped.
    const companies = await runCompanies(user.id, first.run.id);
    for (const c of companies.filter((x) => x.status === "active")) {
      if (c.hqCountry === "United States") expect(c.sponsorship).toBe("Yes – known H-1B sponsor");
      if (c.hqCountry === "Canada") expect(c.sponsorship).toBe("N/A – Canadian employer, Canada role");
    }
    expect(companies.some((c) => c.status === "excluded" && /No H-1B sponsorship record/.test(c.excludeReason ?? ""))).toBe(true);

    // Credits at or under the cap, per source, and the ledger agrees with the stand-in's own meter.
    const spent = await ledger(first.run.id);
    for (const [provider, cap] of Object.entries(first.caps)) expect(spent[provider] ?? 0).toBeLessThanOrEqual(cap);
    expect(spent.apollo).toBe(sandboxCreditsUsed("demo-apollo"));
    expect(spent.hunter).toBe(sandboxCreditsUsed("demo-hunter"));

    // ---- The workbook itself ----
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(workbook as never);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["Summary", "Recruiter Emails", "No Email Found", "Companies"]);
    const header = (ws: ExcelJS.Worksheet) => (ws.getRow(1).values as unknown[]).slice(1);
    const sheet = wb.getWorksheet("Recruiter Emails")!;
    expect(header(sheet)).toEqual([...EMAIL_COLUMNS]);
    expect(header(wb.getWorksheet("No Email Found")!)).toEqual([...NO_EMAIL_COLUMNS]);
    expect(header(wb.getWorksheet("Companies")!)).toEqual([...COMPANY_COLUMNS]);
    expect(sheet.rowCount).toBe(emails.length + 1);
    expect(sheet.views[0]).toMatchObject({ state: "frozen", xSplit: 2, ySplit: 1 });
    expect(sheet.autoFilter).toBeTruthy();
    expect(sheet.getRow(1).getCell(1).font?.bold).toBe(true);

    const row2 = sheet.getRow(2);
    const emailCell = row2.getCell(5).value as { text: string; hyperlink: string };
    expect(emailCell.hyperlink).toBe(`mailto:${emailCell.text}`);
    const li = row2.getCell(14).value as { text: string; hyperlink: string };
    expect(li.hyperlink).toMatch(/^https:\/\/www\.linkedin\.com\/in\//);
    expect(row2.getCell(15).value).toBe("Not contacted");
    expect(row2.getCell(15).dataValidation).toMatchObject({ type: "list", formulae: ['"Not contacted,Emailed,Follow-up sent,Replied,Interview,Not interested,Bounced"'] });
    for (const col of [15, 16, 17]) expect((row2.getCell(col).fill as ExcelJS.FillPattern).fgColor?.argb).toBe("FFFFF2CC");
    expect(row2.getCell(16).numFmt).toBe("yyyy-mm-dd");
    expect(row2.getCell(7).value).toMatch(/Apollo\.io|Hunter\.io/);

    // Sorted by fit, then company.
    const order = { High: 0, Medium: 1, Low: 2 } as Record<string, number>;
    const rows: Array<[number, string]> = [];
    sheet.eachRow((r, n) => n > 1 && rows.push([order[String(r.getCell(10).value)], String(r.getCell(4).value)]));
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i][0] > rows[i - 1][0] || (rows[i][0] === rows[i - 1][0] && rows[i][1].localeCompare(rows[i - 1][1]) >= 0)).toBe(true);
    }

    // Summary counts are formulas whose stored values agree with the data.
    const summary = wb.getWorksheet("Summary")!;
    const cells = new Map<string, ExcelJS.CellValue>();
    summary.eachRow((r) => cells.set(String(r.getCell(1).value), r.getCell(2).value));
    const total = cells.get("Total emails") as { formula: string; result: number };
    expect(total.formula).toBe(`COUNTA('Recruiter Emails'!$E$2:$E$${emails.length + 1})`);
    expect(total.result).toBe(emails.length);
    expect((cells.get("Recruiters without email") as { formula: string }).formula).toContain("COUNTA('No Email Found'!");
    expect((cells.get("Companies covered") as { formula: string; result: number }).result).toBe(perCompany.size);
    expect((cells.get("Emails flagged to double-check") as { formula: string; result: number }).result).toBe(emails.filter((c) => c.emailCheck !== "Verified" && c.emailCheck !== "Likely").length);
    expect((cells.get("High") as { formula: string }).formula).toMatch(/^COUNTIF\('Recruiter Emails'!\$J\$2:\$J\$\d+,A\d+\)$/);
    expect((cells.get("Yes – known H-1B sponsor") as { result: number }).result).toBe(emails.filter((c) => c.sponsorship === "Yes – known H-1B sponsor").length);
    expect((cells.get("United States") as { result: number }).result + (cells.get("Canada") as { result: number }).result).toBe(emails.length);
    expect(cells.get("People skipped – already contacted")).toBe(0);
    expect(cells.get("Original request")).toBe(EXAMPLE);
    expect(String(cells.get("Credits spent"))).toMatch(/Apollo\.io: [\d.]+, Hunter\.io: [\d.]+/);
    expect([...cells.keys()].some((k) => k.includes("re-upload this file on the Already Contacted page"))).toBe(true);
    expect([...cells.keys()].some((k) => k.includes("does not guarantee internships"))).toBe(true);

    const co = wb.getWorksheet("Companies")!.getRow(2);
    expect((co.getCell(6).value as { formula: string }).formula).toMatch(/^COUNTIF\('Recruiter Emails'!\$D\$2:\$D\$\d+,A2\)$/);
    expect((co.getCell(7).value as { formula: string }).formula).toMatch(/^COUNTIF\('No Email Found'!\$D\$2:\$D\$\d+,A2\)$/);

    expect(exportFileName(first.run.plan_name, "xlsx", new Date("2026-12-05T10:00:00Z"))).toBe("Recruiter Emails - AI startups and big tech recruiters - 2026-12-05.xlsx");
    const csv = buildCsv(await loadExportData(user.id, first.run.id));
    expect(csv.split("\n")[0].replace("﻿", "").trim()).toBe(EMAIL_COLUMNS.join(","));
    expect(csv.trim().split("\n").length).toBe(emails.length + 1);
  });

  test("2. five people pasted into Already Contacted never come back, and cost nothing", async () => {
    const five = found(contacts).filter((c) => c.emailSource === "apollo").slice(0, 5);
    const ids = await apolloIds(user.id, five.map((c) => c.email!));
    expect(ids).toHaveLength(5);

    const paste = five.map((c, i) => (i % 2 ? c.email! : `${c.name} <${c.email!.toUpperCase()}>`)).join(i5());
    const parsed = parsePasted(paste);
    expect(await previewEntries(user.id, parsed.entries)).toEqual({ fresh: 5, existing: 0, valid: 5 });
    await addEntries(user.id, parsed.entries, "pasted", null);

    resetSandbox();
    const second = await runSearch(user, EXAMPLE);
    const after = await runContacts(user.id, second.run.id);
    const emailsBack = new Set(after.filter((c) => c.status === "found" || c.status === "no_email").map((c) => c.email));
    for (const c of five) expect(emailsBack.has(c.email)).toBe(false);

    const skipped = after.filter((c) => c.status === "skipped");
    for (const c of five) {
      const row = skipped.find((s) => s.email === c.email);
      expect(row, c.email!).toBeTruthy();
      expect(row).toMatchObject({ skipStage: "E", skipType: "email", canInclude: false });
    }
    // No credits spent on them: no lookup call for any of the five, and no ledger entry.
    for (const id of ids) expect(sandboxCalls().some((call) => call.path.includes(`id=${id}`))).toBe(false);
    const db = await getDb();
    const charged = await db.query(
      "select 1 from credit_ledger l join people p on p.id = l.person_id where l.run_id = $1 and p.email = any($2::text[])",
      [second.run.id, five.map((c) => c.email)],
    );
    expect(charged.rows).toHaveLength(0);

    // The Summary shows the skipped count, and the export has none of the five.
    const data = await loadExportData(user.id, second.run.id);
    expect(data.skippedAlreadyContacted).toBe(5);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await buildWorkbook(data)) as never);
    let shown: unknown;
    wb.getWorksheet("Summary")!.eachRow((r) => {
      if (r.getCell(1).value === "People skipped – already contacted") shown = r.getCell(2).value;
    });
    expect(shown).toBe(5);
    const exported = new Set<string>();
    wb.getWorksheet("Recruiter Emails")!.eachRow((r, n) => n > 1 && exported.add((r.getCell(5).value as { text: string }).text));
    for (const c of five) expect(exported.has(c.email!)).toBe(false);
    expect((await runLogs(user.id, second.run.id)).some((l) => /5 people skipped/.test(l.message))).toBe(true);
  });

  test("2b. the same holds for a user with an empty cache: skipped before Apollo is paid to reveal them", async () => {
    const five = found(contacts).filter((c) => c.emailSource === "apollo").slice(5, 10);
    const ids = await apolloIds(user.id, five.map((c) => c.email!));
    expect(ids).toHaveLength(5);

    await connect(OTHER_USER, "demo-apollo", "demo-hunter");
    await addEntries(OTHER_USER.id, five.map((c) => ({ email: c.email! })), "pasted", null);
    resetSandbox();
    const run = await runSearch(OTHER_USER, EXAMPLE);
    const theirs = await runContacts(OTHER_USER.id, run.run.id);

    // Apollo only showed "First La***t" for these people. Anyone whose address has one of the usual
    // shapes (first.last@, flast@ ...) is recognised from that alone and never revealed.
    const shaped = five.filter((c) => c.email!.split("@")[0].length > 2 && c.emailCheck !== "Risky");
    expect(shaped.length).toBeGreaterThanOrEqual(3);
    const idOf = new Map(five.map((c, i) => [c.email!, ids[i]]));
    const rows = (await (await getDb()).query<{ email: string; id: string }>("select email, provider_ids ->> 'apollo' as id from people where user_id = $1 and email = any($2::text[])", [user.id, five.map((c) => c.email)])).rows;
    for (const r of rows) idOf.set(r.email, r.id);
    const revealed = (email: string) => sandboxCalls().some((call) => call.path.includes("people/match") && call.path.includes(`id=${idOf.get(email)}`));
    for (const c of shaped) {
      expect(revealed(c.email!), c.email!).toBe(false);
      expect(theirs.find((t) => t.matchedEntry === c.email)).toMatchObject({ status: "skipped", skipStage: "E", canInclude: true });
    }
    // An address that gives no hint of the name (initials only) cannot be recognised before the
    // reveal. It is caught by the check straight after, so it still never reaches the results.
    for (const c of five.filter((x) => !shaped.includes(x))) {
      expect(theirs.find((t) => t.matchedEntry === c.email)).toMatchObject({ status: "skipped", skipStage: "G", skipType: "email", canInclude: false });
    }
    // Whatever the route, none of the five is in the results or the export.
    expect(theirs.filter((c) => c.status === "found" || c.status === "no_email").some((c) => five.some((f) => f.email === c.email))).toBe(false);
    const data = await loadExportData(OTHER_USER.id, run.run.id);
    expect(data.emails.some((c) => five.some((f) => f.email === c.email))).toBe(false);
    expect(data.skippedAlreadyContacted).toBeGreaterThanOrEqual(5);
    expect(found(theirs).length).toBeGreaterThan(150);
  });

  test("3. re-uploading the tracker adds exactly the rows marked as contacted", async () => {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(workbook as never);
    const ws = wb.getWorksheet("Recruiter Emails")!;
    const marked: string[] = [];
    const set = (rowNo: number, status: string) => {
      ws.getRow(rowNo).getCell(15).value = status;
      marked.push((ws.getRow(rowNo).getCell(5).value as { text: string }).text);
    };
    set(40, "Emailed");
    set(41, "Emailed");
    set(57, "Replied");
    set(80, "Bounced");
    const edited = Buffer.from(await wb.xlsx.writeBuffer());

    const parsed = await parseUpload("Recruiter Emails - AI startups and big tech recruiters - 2026-12-05.xlsx", edited);
    expect(parsed.sheetName).toBe("Recruiter Emails");
    expect(parsed.entries.map((e) => e.email).sort()).toEqual([...marked].sort());
    expect(parsed.skippedByStatus).toBe(found(contacts).length - 4);
    expect(parsed.entries[0].name).toBeTruthy();
    expect(parsed.entries[0].linkedinUrl).toMatch(/linkedin\.com\/in\//);

    const before = (await listEntries(user.id, {})).total;
    const counts = await previewEntries(user.id, parsed.entries);
    expect(counts).toEqual({ fresh: 4, existing: 0, valid: 4 });
    expect(await addEntries(user.id, parsed.entries, "file", parsed.fileName)).toEqual({ added: 4, existing: 0 });
    const list = await listEntries(user.id, { limit: 500 });
    expect(list.total).toBe(before + 4);
    for (const email of marked) expect(list.rows.find((r) => r.email === email)).toMatchObject({ source: "file" });
    // Uploading the same file again adds nothing.
    expect(await addEntries(user.id, parsed.entries, "file", parsed.fileName)).toEqual({ added: 0, existing: 4 });
  });
});

function i5(): string {
  return ",\n ";
}

describe("spending rules", () => {
  test("nothing that costs credits happens before Confirm", async () => {
    const user = await freshWorld();
    resetSandbox();
    const draft = await createDraftRun(user, EXAMPLE);
    await estimateDraft(user.id, draft.id);
    await updatePlan(user.id, draft.id, { ...(await toSummary(await requireRun(user.id, draft.id))).plan, targetContacts: 12 });
    await estimateDraft(user.id, draft.id);
    expect(paidCalls()).toEqual([]);
    expect(sandboxCreditsUsed("demo-apollo")).toBe(0);
    expect(sandboxCreditsUsed("demo-hunter")).toBe(0);
    expect((await requireRun(user.id, draft.id)).status).toBe("draft");
    // A run cannot be confirmed before its cost check has been shown.
    const fresh = await createDraftRun(user, EXAMPLE);
    await expect(confirmRun(user.id, fresh.id, {})).rejects.toThrow(/cost check/);
  });

  test("the cap is a hard limit: the run stops spending, keeps what it found, and says why", async () => {
    const user = await freshWorld();
    const { run, caps } = await runSearch(user, EXAMPLE, () => ({ apollo: 25, hunter: 6 }));
    expect(run.status).toBe("completed");
    const spent = await ledger(run.id);
    expect(spent.apollo).toBeLessThanOrEqual(caps.apollo);
    expect(spent.hunter ?? 0).toBeLessThanOrEqual(caps.hunter);
    expect(sandboxCreditsUsed("demo-apollo")).toBeLessThanOrEqual(25);
    expect(sandboxCreditsUsed("demo-hunter")).toBeLessThanOrEqual(6);
    const contacts = await runContacts(user.id, run.id);
    expect(found(contacts).length).toBeGreaterThan(0);
    // At most 25 Apollo reveals, plus the few people Hunter's capped searches returned with an address.
    expect(found(contacts).filter((c) => c.emailSource === "apollo").length).toBeLessThanOrEqual(25);
    expect(found(contacts).length).toBeLessThan(60);
    expect(contacts.some((c) => c.status === "no_email" && /Credit cap reached/.test(c.noEmailReason ?? ""))).toBe(true);
    const logs = (await runLogs(user.id, run.id)).map((l) => l.message).join("\n");
    expect(logs).toMatch(/Apollo\.io credit cap reached \(\d+ of 25 used\)/);
    expect(logs).toMatch(/Below the target of 200/);
    // Unverified for lack of budget is still labelled honestly, never as Verified.
    for (const c of found(contacts)) if (!c.verifySource) expect(c.emailCheck).not.toBe("Verified");
  });

  test("a second run reuses cached contacts instead of paying again", async () => {
    const user = await freshWorld();
    const request = "University recruiters at AI startups. Canada. 20 contacts, max 2 per company.";
    const a = await runSearch(user, request);
    const usedA = { apollo: sandboxCreditsUsed("demo-apollo"), hunter: sandboxCreditsUsed("demo-hunter") };
    expect(found(await runContacts(user.id, a.run.id)).length).toBe(20);
    const b = await runSearch(user, request);
    const again = found(await runContacts(user.id, b.run.id));
    expect(again.length).toBe(20);
    // Same people, already in the cache: no new reveals, no new verifications, no new searches.
    expect(sandboxCreditsUsed("demo-apollo")).toBe(usedA.apollo);
    expect(sandboxCreditsUsed("demo-hunter")).toBe(usedA.hunter);
    expect(await ledger(b.run.id)).toEqual({});
  });
});

describe("sources that fail or are blocked", () => {
  test("Apollo blocked by plan: logged in plain English, the run carries on with Hunter", async () => {
    const user = await freshWorld({ apollo: "demo-apollo-free" });
    const draft = await createDraftRun(user, "Campus recruiters at banks in Canada. 12 contacts, max 3 per company.");
    const { estimate } = await estimateDraft(user.id, draft.id);
    expect(estimate.warnings.join(" ")).toMatch(/Apollo\.io: people search is not available/);
    expect(estimate.blockers).toEqual([]);
    await confirmRun(user.id, draft.id, { apollo: 10, hunter: 60 });
    await runInline(draft.id);
    const run = await requireRun(user.id, draft.id);
    expect(run.status).toBe("completed");
    const contacts = found(await runContacts(user.id, run.id));
    expect(contacts.length).toBeGreaterThan(0);
    for (const c of contacts) expect(c.emailSource).toBe("hunter");
    const logs = (await runLogs(user.id, run.id)).map((l) => l.message).join("\n");
    expect(logs).toMatch(/Apollo\.io skipped for the rest of this run: .*paid plans, or free accounts registered with a work email/);
    expect(await ledger(run.id)).not.toHaveProperty("apollo");
  });

  test("no source at all: the run cannot be confirmed", async () => {
    const user = await freshWorld({ hunter: null });
    const db = await getDb();
    await db.query("delete from provider_keys where user_id = $1", [user.id]);
    const draft = await createDraftRun(user, EXAMPLE);
    const { estimate } = await estimateDraft(user.id, draft.id);
    expect(estimate.blockers[0]).toMatch(/No data source is connected/);
    await expect(confirmRun(user.id, draft.id, {})).rejects.toBeInstanceOf(HttpError);
  });
});

describe("after a run", () => {
  let user: User;
  let run: Awaited<ReturnType<typeof runSearch>>["run"];
  const request = "University and early-talent recruiters at big tech companies in the US. 24 contacts, max 3 per company.";

  beforeAll(async () => {
    user = await freshWorld();
    run = (await runSearch(user, request)).run;
  });

  test("Mark as Emailed adds people to the list and updates the tracker columns", async () => {
    const two = found(await runContacts(user.id, run.id)).slice(0, 2);
    expect(await markEmailed(user.id, run.id, two.map((c) => c.id))).toEqual({ added: 2, existing: 0 });
    const list = await listEntries(user.id, {});
    for (const c of two) expect(list.rows.find((r) => r.email === c.email)).toMatchObject({ source: "marked", name: c.name });
    const after = await runContacts(user.id, run.id);
    for (const c of two) expect(after.find((x) => x.id === c.id)).toMatchObject({ outreachStatus: "Emailed", dateEmailed: new Date().toISOString().slice(0, 10) });
  });

  test("Find more skips everyone an earlier run found, and everyone already contacted", async () => {
    const earlier = await runContacts(user.id, run.id);
    const seen = new Set(earlier.filter((c) => ["found", "no_email"].includes(c.status)).map((c) => c.personId));
    const removed = found(earlier)[5];
    await removeContacts(user.id, run.id, [removed.id]);

    const draft = await findMore(user.id, run.id);
    expect(draft).toMatchObject({ status: "draft", find_more: true, parent_run_id: run.id });
    const { estimate } = await estimateDraft(user.id, draft.id);
    await confirmRun(user.id, draft.id, Object.fromEntries(estimate.providers.map((p) => [p.provider, p.suggestedCap])));
    await runInline(draft.id);
    const more = await runContacts(user.id, draft.id);
    const results = more.filter((c) => ["found", "no_email"].includes(c.status));
    expect(results.length).toBeGreaterThan(0);
    for (const c of results) expect(seen.has(c.personId)).toBe(false);
    expect(more.filter((c) => c.skipType === "found_before").length).toBeGreaterThanOrEqual(seen.size - 2);
    // A person removed from the earlier results does not come back either.
    expect(results.some((c) => c.personId === removed.personId)).toBe(false);
    // The two marked as emailed are skipped as already contacted (hard block), not merely "found before".
    expect(more.filter((c) => c.status === "skipped" && c.skipType === "email").length).toBe(2);
    expect((await requireRun(user.id, draft.id)).counts.skipped_found_before).toBeGreaterThan(0);
  });

  test("Include anyway: only for pattern matches, only after the extra cost is confirmed", async () => {
    const world = await freshWorld();
    const small = "University recruiters at consulting firms in Canada. 6 contacts, max 2 per company.";
    const firstRun = (await runSearch(world, small)).run;
    const target = found(await runContacts(world.id, firstRun.id))[0];
    // Put a look-alike address on the list: same shape as this person's name, different person.
    const db = await getDb();
    await db.query("delete from people where user_id = $1", [world.id]); // forget the cache so the name is hidden again
    const [first, ...rest] = target.name.split(" ");
    const last = rest[rest.length - 1];
    const lookalike = `${first[0]}${last}@${target.companyDomain}`.toLowerCase();
    const real = target.email!;
    await addEntries(world.id, [{ email: lookalike === real ? `${first}.${last}@${target.companyDomain}`.toLowerCase() : lookalike }], "pasted", null);

    const second = (await runSearch(world, small)).run;
    const skipped = (await runContacts(world.id, second.id)).filter((c) => c.status === "skipped" && c.canInclude);
    const mine = skipped.find((c) => c.name.startsWith(first));
    expect(mine).toBeTruthy();
    expect(["possible_name", "pattern"]).toContain(mine!.skipType);

    const cost = await includeAnywayCost(world.id, second.id, 1);
    expect(cost.lines).toEqual([{ provider: "apollo", label: "Apollo.io", credits: 1 }, { provider: "hunter", label: "Hunter.io", credits: 0.5 }]);
    const capsBefore = (await requireRun(world.id, second.id)).caps;
    expect(await includeAnyway(world.id, second.id, [mine!.id])).toBe(1);
    await runInline(second.id);
    const done = await requireRun(world.id, second.id);
    expect(done.status).toBe("completed");
    expect(done.caps.apollo).toBe(capsBefore.apollo + 1);
    const now = (await runContacts(world.id, second.id)).find((c) => c.id === mine!.id)!;
    expect(["found", "no_email"]).toContain(now.status);
    expect(now.forced).toBe(true);
    if (now.status === "found") expect(now.email).toBe(real);

    // An exact match can never be included.
    await addEntries(world.id, [{ email: real }], "pasted", null);
    const third = (await runSearch(world, small)).run;
    const exact = (await runContacts(world.id, third.id)).find((c) => c.email === real)!;
    expect(exact).toMatchObject({ status: "skipped", canInclude: false });
    await expect(includeAnyway(world.id, third.id, [exact.id])).rejects.toThrow(/always skipped/);
  });

  test("cancel stops the run and keeps partial results", async () => {
    const world = await freshWorld();
    const draft = await createDraftRun(world, EXAMPLE);
    const { estimate } = await estimateDraft(world.id, draft.id);
    const db = await getDb();
    // Start it by hand (no background loop) so the test controls each step.
    await db.query("update runs set status = 'queued', stage = 'companies', caps = $2::jsonb where id = $1", [draft.id, JSON.stringify(Object.fromEntries(estimate.providers.map((p) => [p.provider, p.suggestedCap])))]);
    let guard = 0;
    while ((await requireRun(world.id, draft.id)).stage !== "emails" && guard++ < 200) await advanceRun(draft.id, 150);
    await advanceRun(draft.id, 150);
    const cancelled = await cancelRun(world.id, draft.id);
    expect(cancelled.status).toBe("cancelled");
    expect((await advanceRun(draft.id)).done).toBe(true);
    const contacts = await runContacts(world.id, draft.id);
    expect(found(contacts).length).toBeGreaterThan(0);
    expect(found(contacts).length).toBeLessThan(200);
    // Partial results can still be exported.
    const data = await loadExportData(world.id, draft.id);
    expect((await buildWorkbook(data)).length).toBeGreaterThan(5000);
    expect((await runLogs(world.id, draft.id)).some((l) => /Cancelled\. Results found so far are kept/.test(l.message))).toBe(true);
  });

  test("skip companies already emailed (off by default, on when asked)", async () => {
    const world = await freshWorld();
    const small = "University recruiters at consulting firms in Canada. 6 contacts, max 2 per company.";
    const a = (await runSearch(world, small)).run;
    const someone = found(await runContacts(world.id, a.id))[0];
    await addEntries(world.id, [{ email: `anyone@${someone.companyDomain}` }], "pasted", null);

    const draft = await createDraftRun(world, small);
    const plan = (await toSummary(draft)).plan;
    expect(plan.skipContactedCompanies).toBe(false);
    await updatePlan(world.id, draft.id, { ...plan, skipContactedCompanies: true });
    const { estimate } = await estimateDraft(world.id, draft.id);
    await confirmRun(world.id, draft.id, Object.fromEntries(estimate.providers.map((p) => [p.provider, p.suggestedCap])));
    await runInline(draft.id);
    const companies = await runCompanies(world.id, draft.id);
    expect(companies.find((c) => c.domain === someone.companyDomain)).toMatchObject({ status: "excluded" });
    expect((await runContacts(world.id, draft.id)).some((c) => c.companyDomain === someone.companyDomain)).toBe(false);
  });

  test("one user cannot see another user's run", async () => {
    await connect(OTHER_USER, null, null);
    await expect(requireRun(OTHER_USER.id, run.id)).rejects.toThrow(/not found/i);
    await expect(runContacts(OTHER_USER.id, run.id)).rejects.toThrow(/not found/i);
    await expect(loadExportData(OTHER_USER.id, run.id)).rejects.toThrow(/not found/i);
  });
});
