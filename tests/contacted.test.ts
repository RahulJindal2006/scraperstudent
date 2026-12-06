import ExcelJS from "exceljs";
import { beforeEach, describe, expect, test } from "vitest";
import { buildIndex, matchContacted } from "@/lib/contacted/match";
import { parsePasted, parseUpload } from "@/lib/contacted/parse";
import { addEntries, clearEntries, deleteEntry, listEntries, loadContactedIndex, previewEntries } from "@/lib/contacted/store";
import { connect, freshWorld, OTHER_USER } from "./helpers";

describe("parsePasted", () => {
  test("one per line, commas, semicolons", () => {
    const { entries, invalidLines } = parsePasted("a@acme.com\nB@Acme.com, c@acme.com; d@acme.com\n\n  mailto:e@acme.com  ");
    expect(entries.map((e) => e.email)).toEqual(["a@acme.com", "b@acme.com", "c@acme.com", "d@acme.com", "e@acme.com"]);
    expect(invalidLines).toBe(0);
  });

  test("a messy block copied from Gmail", () => {
    const block = `To: Jane Doe <jane.doe@company.com>, "Okafor, Priya" <priya@other.io>,
      Sam Lee <SAM.LEE@Company.com>; plain@third.org
      Sent on Monday at 9:41
      bob@ , not-an-email, also@broken
      jane.doe@company.com`;
    const { entries, invalidLines } = parsePasted(block);
    expect(entries.map((e) => e.email).sort()).toEqual(["jane.doe@company.com", "plain@third.org", "priya@other.io", "sam.lee@company.com"]);
    expect(entries.find((e) => e.email === "jane.doe@company.com")?.name).toBe("Jane Doe");
    expect(entries.find((e) => e.email === "priya@other.io")?.name).toBe("Priya Okafor");
    // "Sent on Monday…" is one unusable line; "bob@" and "also@broken" are broken addresses on a line with no valid one.
    expect(invalidLines).toBe(2);
  });

  test("counts broken addresses inside an otherwise valid list", () => {
    const { entries, invalidLines } = parsePasted("ok@acme.com, broken@, fine@acme.com");
    expect(entries).toHaveLength(2);
    expect(invalidLines).toBe(1);
  });
});

describe("parseUpload", () => {
  test("CSV with headers: finds the email column and the optional ones", async () => {
    const csv = "Name,Company,Work Email,LinkedIn\nJane Doe,Acme,Jane@Acme.com,https://www.linkedin.com/in/Jane-Doe/\nNo Email,Acme,,\nSam Lee,Globex,sam@globex.com,";
    const p = await parseUpload("list.csv", Buffer.from(csv));
    expect(p.headers[p.emailColumn!]).toBe("Work Email");
    expect(p.entries).toEqual([
      { email: "jane@acme.com", name: "Jane Doe", company: "Acme", linkedinUrl: "https://www.linkedin.com/in/jane-doe" },
      { email: "sam@globex.com", name: "Sam Lee", company: "Globex", linkedinUrl: null },
    ]);
    expect(p.invalidRows).toBe(1);
    expect(p.statusColumn).toBeNull();
  });

  test("CSV with no header row: uses the column that holds addresses", async () => {
    const p = await parseUpload("emails.csv", Buffer.from("x,a@acme.com\ny,b@acme.com\n"));
    expect(p.emailColumn).toBe(1);
    expect(p.entries.map((e) => e.email)).toEqual(["a@acme.com", "b@acme.com"]);
  });

  test("the email column can be chosen by the user", async () => {
    const csv = "Personal Email,Email\njane@gmail.com,jane@acme.com\n";
    expect((await parseUpload("x.csv", Buffer.from(csv))).entries[0].email).toBe("jane@acme.com");
    expect((await parseUpload("x.csv", Buffer.from(csv), { emailColumn: 0 })).entries[0].email).toBe("jane@gmail.com");
  });

  test("an Outreach status column limits the import to people actually contacted", async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet("Summary").addRow(["Recruiter Emails: test"]);
    const ws = wb.addWorksheet("Recruiter Emails");
    ws.addRow(["#", "Name", "Title", "Company", "Email", "Email check", "Email source", "Location", "Country", "Fit for target roles", "Fit reason", "US visa sponsorship", "Sponsorship evidence", "LinkedIn", "Outreach status", "Date emailed", "Notes"]);
    const people: Array<[string, string, string]> = [
      ["Ann One", "ann@acme.com", "Emailed"],
      ["Bob Two", "bob@acme.com", "Not contacted"],
      ["Cy Three", "cy@acme.com", "Replied"],
      ["Di Four", "di@acme.com", "Not contacted"],
      ["Ed Five", "ed@acme.com", "Bounced"],
    ];
    people.forEach(([name, email, status], i) => {
      const row = ws.addRow([i + 1, name, "University Recruiter", "Acme", null, "Verified", "Apollo.io", "", "United States", "High", "", "Verify", "", null, status, null, ""]);
      row.getCell(5).value = { text: email, hyperlink: `mailto:${email}` };
      row.getCell(14).value = { text: `https://www.linkedin.com/in/${name.toLowerCase().replace(" ", "-")}`, hyperlink: `https://www.linkedin.com/in/${name.toLowerCase().replace(" ", "-")}` };
    });
    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    const p = await parseUpload("Recruiter Emails - test - 2026-12-05.xlsx", buf);
    expect(p.sheetName).toBe("Recruiter Emails");
    expect(p.headers[p.emailColumn!]).toBe("Email");
    expect(p.headers[p.statusColumn!]).toBe("Outreach status");
    expect(p.entries.map((e) => e.email)).toEqual(["ann@acme.com", "cy@acme.com", "ed@acme.com"]);
    expect(p.skippedByStatus).toBe(2);
    expect(p.entries[0]).toMatchObject({ name: "Ann One", company: "Acme", linkedinUrl: "https://www.linkedin.com/in/ann-one" });

    const all = await parseUpload("tracker.xlsx", buf, { includeNotContacted: true });
    expect(all.entries).toHaveLength(5);
  });
});

describe("matchContacted", () => {
  const index = buildIndex([
    { email: "jane.doe@acme.com", name: "Jane Doe", company_domain: "acme.com", linkedin_key: "in/jane-doe-1" },
    { email: "pokafor@globex.com", name: null, company_domain: "globex.com", linkedin_key: null },
    { email: "someone@gmail.com", name: "Sam Lee", company_domain: null, linkedin_key: "in/sam-lee" },
  ]);

  test("exact address", () => {
    expect(matchContacted(index, { email: "Jane.Doe@acme.com", companyDomain: "acme.com" })).toMatchObject({ type: "email", canInclude: false });
  });
  test("same person, different address: LinkedIn URL", () => {
    expect(matchContacted(index, { email: "jdoe@acme-corp.com", linkedinUrl: "https://linkedin.com/in/Jane-Doe-1/", companyDomain: "acme-corp.com" })).toMatchObject({ type: "linkedin", entry: "jane.doe@acme.com", canInclude: false });
    expect(matchContacted(index, { linkedinUrl: "https://www.linkedin.com/in/sam-lee", companyDomain: "initech.com" })).toMatchObject({ type: "linkedin" });
  });
  test("same person, different address: name + company domain", () => {
    expect(matchContacted(index, { firstName: "Jane", lastName: "Doe", companyDomain: "us.acme.com" })).toMatchObject({ type: "name_domain", canInclude: false });
    expect(matchContacted(index, { firstName: "Jane", lastName: "Doe", companyDomain: "globex.com" })).toBeNull();
  });
  test("address pattern (flast@) can be overridden by the user", () => {
    expect(matchContacted(index, { firstName: "Priya", lastName: "Okafor", companyDomain: "globex.com" })).toMatchObject({ type: "pattern", entry: "pokafor@globex.com", canInclude: true });
    expect(matchContacted(index, { firstName: "Priya", lastName: "Okafor", companyDomain: "globex.com" }, { exactOnly: true })).toBeNull();
    expect(matchContacted(index, { firstName: "Peter", lastName: "Okonkwo", companyDomain: "globex.com" })).toBeNull();
  });
  test("hidden surname from a source: matched on what is visible", () => {
    expect(matchContacted(index, { firstName: "Jane", lastObf: "D***", companyDomain: "acme.com" })).toMatchObject({ type: "possible_name", entry: "jane.doe@acme.com", canInclude: true });
    expect(matchContacted(index, { firstName: "Priya", lastObf: "Ok***r", companyDomain: "globex.com" })).toMatchObject({ type: "possible_name", entry: "pokafor@globex.com" });
    expect(matchContacted(index, { firstName: "Jane", lastObf: "Sm***h", companyDomain: "acme.com" })).toBeNull();
    expect(matchContacted(index, { firstName: "Jane", lastObf: "D***", companyDomain: "initech.com" })).toBeNull();
  });
  test("an empty list matches nobody", () => {
    expect(matchContacted(buildIndex([]), { email: "a@b.com" })).toBeNull();
  });
});

describe("the stored list", () => {
  let userId: string;
  beforeEach(async () => {
    userId = (await freshWorld({ h1b: false })).id;
  });

  test("preview, save, search, delete, clear", async () => {
    const entries = parsePasted("Jane Doe <jane@acme.com>, sam@globex.com, x@gmail.com").entries;
    expect(await previewEntries(userId, entries)).toEqual({ fresh: 3, existing: 0, valid: 3 });
    expect(await addEntries(userId, entries, "pasted", null)).toEqual({ added: 3, existing: 0 });

    // Adding again changes nothing, and the preview says so.
    const again = [...entries, { email: "new@initech.com" }];
    expect(await previewEntries(userId, again)).toEqual({ fresh: 1, existing: 3, valid: 4 });
    expect(await addEntries(userId, again, "file", "list.csv")).toEqual({ added: 1, existing: 3 });

    const all = await listEntries(userId, {});
    expect(all.total).toBe(4);
    expect(all.rows.find((r) => r.email === "jane@acme.com")).toMatchObject({ name: "Jane Doe", source: "pasted" });
    expect(all.rows.find((r) => r.email === "new@initech.com")).toMatchObject({ source: "file", source_detail: "list.csv" });

    const search = await listEntries(userId, { q: "GLOBEX" });
    expect(search.filtered).toBe(1);
    expect(search.rows[0].email).toBe("sam@globex.com");

    expect(await deleteEntry(userId, search.rows[0].id)).toBe(1);
    expect((await loadContactedIndex(userId)).emails.has("sam@globex.com")).toBe(false);
    expect(await clearEntries(userId)).toBe(3);
    expect((await listEntries(userId, {})).total).toBe(0);
  });

  test("each user's list is private", async () => {
    await connect(OTHER_USER, null, null);
    await addEntries(userId, [{ email: "mine@acme.com" }], "pasted", null);
    await addEntries(OTHER_USER.id, [{ email: "theirs@acme.com" }], "pasted", null);
    expect((await listEntries(userId, {})).rows.map((r) => r.email)).toEqual(["mine@acme.com"]);
    expect((await listEntries(OTHER_USER.id, {})).rows.map((r) => r.email)).toEqual(["theirs@acme.com"]);
    const theirId = (await listEntries(OTHER_USER.id, {})).rows[0].id;
    expect(await deleteEntry(userId, theirId)).toBe(0);
    expect(await clearEntries(userId)).toBe(1);
    expect((await listEntries(OTHER_USER.id, {})).total).toBe(1);
  });
});
