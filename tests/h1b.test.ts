import { beforeAll, describe, expect, test } from "vitest";
import { getDb } from "@/lib/db";
import { companyLabel, contactLabel, employerBaseKey, employerKey, LABEL_NA_CANADA, LABEL_VERIFY, LABEL_VERIFY_CANADA, LABEL_YES, lookupSponsor, upsertH1bRows } from "@/lib/h1b";
import { freshWorld } from "./helpers";

test("employer names are normalised the same way on both sides", () => {
  expect(employerKey("META PLATFORMS, INC.")).toBe("meta platforms");
  expect(employerKey("Google LLC")).toBe("google");
  expect(employerKey("Amazon.com Services LLC")).toBe("amazon com services");
  expect(employerKey("The Goldman Sachs Group, Inc.")).toBe("goldman sachs group");
  expect(employerKey("JPMORGAN CHASE BANK, N.A.")).toBe("jpmorgan chase bank");
  expect(employerKey("Deloitte Consulting L.L.P.")).toBe("deloitte consulting");
  expect(employerKey("Stripe, Inc. d/b/a Stripe Payments")).toBe("stripe");
  expect(employerKey("Lumen AI (demo)")).toBe("lumen ai");
  expect(employerBaseKey("amazon com services")).toBe("amazon");
  expect(employerBaseKey("meta platforms")).toBe("meta");
  expect(employerBaseKey("goldman sachs group")).toBe("goldman sachs");
});

describe("lookupSponsor", () => {
  beforeAll(async () => {
    await freshWorld({ h1b: false });
    const db = await getDb();
    await upsertH1bRows(db, [
      { name: "GOOGLE LLC", fiscalYear: 2024, approvals: 4000, source: "USCIS" },
      { name: "GOOGLE LLC", fiscalYear: 2025, approvals: 5000, denials: 12, source: "USCIS" },
      { name: "GOOGLE LLC", fiscalYear: 2025, approvals: 300, source: "USCIS" }, // a second line for the same employer
      { name: "GOOGLE LLC", fiscalYear: 2025, approvals: 9000, source: "DOL LCA" },
      { name: "AMAZON.COM SERVICES LLC", fiscalYear: 2025, approvals: 9000, source: "USCIS" },
      { name: "AMAZON WEB SERVICES INC", fiscalYear: 2025, approvals: 3000, source: "USCIS" },
      { name: "DATABRICKS INC", fiscalYear: 2025, approvals: 700, source: "USCIS" },
      { name: "TINY DENIED CORP", fiscalYear: 2025, approvals: 0, denials: 2, source: "USCIS" },
      { name: "NORTHWIND TRADERS INTERNATIONAL HOLDINGS", fiscalYear: 2025, approvals: 5, source: "DOL LCA" },
    ]);
  });

  test("exact legal name, lines for one employer added up, USCIS preferred, latest year", async () => {
    const m = await lookupSponsor(await getDb(), "Google");
    expect(m).toMatchObject({ kind: "yes", matchedName: "GOOGLE LLC", source: "USCIS", fiscalYear: 2025, approvals: 5300 });
    expect(m.evidence).toBe('USCIS H-1B Employer Data Hub FY2025: 5,300 approvals (as "GOOGLE LLC")');
  });

  test("brand name against a longer legal name", async () => {
    const m = await lookupSponsor(await getDb(), "Amazon");
    expect(m).toMatchObject({ kind: "yes", matchedName: "AMAZON.COM SERVICES LLC", approvals: 9000 });
  });

  test("small spelling differences still match; loose ones are only offered as possible", async () => {
    expect((await lookupSponsor(await getDb(), "Databricks, Inc")).kind).toBe("yes");
    // Our name sits inside a longer legal name with an extra, non-generic word.
    const inside = await lookupSponsor(await getDb(), "Northwind Traders Intl");
    expect(inside.kind).toBe("possible");
    expect(inside.evidence).toContain("NORTHWIND TRADERS INTERNATIONAL HOLDINGS");
    // A near-miss spelling.
    const near = await lookupSponsor(await getDb(), "Northwind Trading International Holdings");
    expect(near.kind).toBe("possible");
    expect((await lookupSponsor(await getDb(), "Data Bricks")).kind).toBe("possible");
  });

  test("no approvals, or no record, is not a yes", async () => {
    expect((await lookupSponsor(await getDb(), "Tiny Denied Corp")).kind).toBe("none");
    const none = await lookupSponsor(await getDb(), "Completely Unknown Startup");
    expect(none).toMatchObject({ kind: "none", evidence: "No match in the loaded H-1B data." });
  });

  test("DOL data is used when USCIS has nothing", async () => {
    const m = await lookupSponsor(await getDb(), "Northwind Traders International Holdings");
    expect(m).toMatchObject({ kind: "yes", source: "DOL LCA" });
    expect(m.evidence).toContain("certified H-1B applications");
  });
});

describe("labels", () => {
  const yes = { kind: "yes" as const, evidence: "USCIS …" };
  const none = { kind: "none" as const, evidence: "No match in the loaded H-1B data." };

  test("company label", () => {
    expect(companyLabel({ hqCountry: "United States", match: yes, planCountries: ["United States", "Canada"], datasetLoaded: true }).label).toBe(LABEL_YES);
    expect(companyLabel({ hqCountry: "United States", match: none, planCountries: [], datasetLoaded: true }).label).toBe(LABEL_VERIFY);
    expect(companyLabel({ hqCountry: null, match: none, planCountries: [], datasetLoaded: true }).label).toBe(LABEL_VERIFY);
    expect(companyLabel({ hqCountry: "Canada", match: none, planCountries: ["United States", "Canada"], datasetLoaded: true }).label).toBe(LABEL_NA_CANADA);
    expect(companyLabel({ hqCountry: "Canada", match: none, planCountries: ["United States"], datasetLoaded: true }).label).toBe(LABEL_VERIFY_CANADA);
    expect(companyLabel({ hqCountry: "Canada", match: yes, planCountries: ["United States"], datasetLoaded: true }).label).toBe(LABEL_YES);
    expect(companyLabel({ hqCountry: "United States", match: none, planCountries: [], datasetLoaded: false }).evidence).toContain("has not been loaded");
  });

  test("a Canadian employer's label follows where the contact sits", () => {
    const base = { companyLabel: LABEL_NA_CANADA, hqCountry: "Canada" };
    expect(contactLabel({ ...base, matchKind: "none", contactCountry: "Canada" })).toBe(LABEL_NA_CANADA);
    expect(contactLabel({ ...base, matchKind: "none", contactCountry: "United States" })).toBe(LABEL_VERIFY_CANADA);
    expect(contactLabel({ ...base, matchKind: "yes", contactCountry: "United States" })).toBe(LABEL_YES);
    expect(contactLabel({ ...base, matchKind: "none", contactCountry: null })).toBe(LABEL_NA_CANADA);
    expect(contactLabel({ companyLabel: LABEL_YES, hqCountry: "United States", matchKind: "yes", contactCountry: "Canada" })).toBe(LABEL_YES);
  });
});
