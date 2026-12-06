import { describe, expect, test } from "vitest";
import {
  canonicalLinkedinUrl,
  companyDomainOfEmail,
  emailCheckLabel,
  emailFlags,
  emailLocalPatterns,
  linkedinKey,
  localPartFitsName,
  nameKey,
  normalizeCountry,
  normalizeDomain,
  normalizeEmail,
  obfuscatedLastMatches,
  registrableDomain,
  splitName,
} from "@/lib/normalize";

describe("normalizeEmail", () => {
  test("trims, lower-cases and removes mailto:", () => {
    expect(normalizeEmail("  Jane.Doe@Company.COM ")).toBe("jane.doe@company.com");
    expect(normalizeEmail("mailto:Jane@Company.com?subject=Hi")).toBe("jane@company.com");
    expect(normalizeEmail("<jane@company.com>,")).toBe("jane@company.com");
    expect(normalizeEmail("o'neil+work@sub.company.co.uk.")).toBe("o'neil+work@sub.company.co.uk");
  });
  test("rejects things that are not addresses", () => {
    for (const bad of ["", "jane", "jane@", "@company.com", "jane@company", "jane doe@company.com", "jane@@company.com", "a..b@company.com", ".a@company.com"]) {
      expect(normalizeEmail(bad)).toBeNull();
    }
  });
});

describe("domains", () => {
  test("normalizeDomain", () => {
    expect(normalizeDomain("https://www.Acme.com/careers?x=1")).toBe("acme.com");
    expect(normalizeDomain("jobs@acme.io")).toBe("acme.io");
    expect(normalizeDomain("not a domain")).toBeNull();
    expect(normalizeDomain("")).toBeNull();
  });
  test("registrableDomain and webmail", () => {
    expect(registrableDomain("us.ibm.com")).toBe("ibm.com");
    expect(registrableDomain("careers.bbc.co.uk")).toBe("bbc.co.uk");
    expect(companyDomainOfEmail("a@mail.acme.com")).toBe("acme.com");
    expect(companyDomainOfEmail("a@gmail.com")).toBeNull();
  });
});

describe("LinkedIn URLs", () => {
  test("same profile, different spellings", () => {
    const key = "in/jane-doe-123";
    expect(linkedinKey("https://www.linkedin.com/in/Jane-Doe-123/")).toBe(key);
    expect(linkedinKey("linkedin.com/in/jane-doe-123?trk=abc")).toBe(key);
    expect(linkedinKey("http://ca.linkedin.com/in/jane-doe-123/details/")).toBe(key);
    expect(canonicalLinkedinUrl("linkedin.com/in/jane-doe-123")).toBe("https://www.linkedin.com/in/jane-doe-123");
    expect(linkedinKey("https://www.linkedin.com/company/acme")).toBeNull();
    expect(linkedinKey("https://www.linkedin.com/sales/lead/ABC")).toBeNull();
  });
});

describe("names", () => {
  test("splitName handles titles, accents, suffixes and order", () => {
    expect(splitName("Dr. María-José O'Neil Jr. (she/her)")).toEqual({ first: "maria", last: "oneil" });
    expect(splitName("Doe, Jane")).toEqual({ first: "jane", last: "doe" });
    expect(splitName("Jane Doe, PhD, SHRM-CP")).toEqual({ first: "jane", last: "doe" });
    expect(splitName("Jack Ma")).toEqual({ first: "jack", last: "ma" });
    expect(splitName("Wei He")).toEqual({ first: "wei", last: "he" });
    expect(splitName("Cher")).toEqual({ first: "cher", last: "" });
    expect(splitName("")).toBeNull();
  });
  test("nameKey ignores middle names", () => {
    expect(nameKey("Mary Anne Lee")).toBe("mary lee");
    expect(nameKey("MARY LEE")).toBe("mary lee");
    expect(nameKey("Cher")).toBeNull();
  });
  test("obfuscated surnames", () => {
    expect(obfuscatedLastMatches("Hu***n", "Huffman")).toBe(true);
    expect(obfuscatedLastMatches("Hu***n", "Hudson")).toBe(true);
    expect(obfuscatedLastMatches("Hu***n", "Hughes")).toBe(false);
    expect(obfuscatedLastMatches("Wh***d", "Whitfield")).toBe(true);
    expect(obfuscatedLastMatches("L***", "Lee")).toBe(true);
    expect(obfuscatedLastMatches("***", "Lee")).toBe(false);
    expect(obfuscatedLastMatches(null, "Lee")).toBe(false);
  });
  test("address shapes checked before paying", () => {
    expect(emailLocalPatterns("Jane", "Doe")).toEqual(["jane.doe", "janedoe", "jane_doe", "jdoe", "j.doe"]);
    const fits = (last: string) => obfuscatedLastMatches("Do***n", last);
    expect(localPartFitsName("jane.dolan", "Jane", fits)).toBe(true);
    expect(localPartFitsName("jdolan", "Jane", fits)).toBe(true);
    expect(localPartFitsName("j.dolan", "Jane", fits)).toBe(true);
    expect(localPartFitsName("janedolan", "Jane", fits)).toBe(true);
    expect(localPartFitsName("jane.smith", "Jane", fits)).toBe(false);
    expect(localPartFitsName("mark.dolan", "Jane", fits)).toBe(false);
  });
});

test("normalizeCountry", () => {
  expect(normalizeCountry("USA")).toBe("United States");
  expect(normalizeCountry("us")).toBe("United States");
  expect(normalizeCountry("canada")).toBe("Canada");
  expect(normalizeCountry("new zealand")).toBe("New Zealand");
  expect(normalizeCountry("")).toBeNull();
});

describe("email flags and the Email check label", () => {
  const base = { firstName: "Chris", lastName: "Wong", companyDomain: "amazon.com", headcount: 500_000 };
  test("flags suspect addresses", () => {
    expect(emailFlags({ ...base, email: "cw@amazon.com" })).toContain("short_local");
    expect(emailFlags({ ...base, email: "careers@amazon.com" })).toContain("role_inbox");
    expect(emailFlags({ ...base, email: "chris.wong@other.com" })).toContain("domain_mismatch");
    expect(emailFlags({ ...base, email: "jim.wright@amazon.com" })).toContain("name_mismatch");
    expect(emailFlags({ ...base, email: "chris@amazon.com" })).toContain("first_name_only");
    expect(emailFlags({ ...base, email: "chris@amazon.com", headcount: 40 })).toEqual([]);
  });
  test("accepts the usual shapes", () => {
    for (const email of ["chris.wong@amazon.com", "cwong@amazon.com", "chrisw@amazon.com", "wongc@amazon.com", "chris.wong@us.amazon.com", "c.wong@amazon.com"]) {
      expect(emailFlags({ ...base, email })).toEqual([]);
    }
  });
  test("labels", () => {
    expect(emailCheckLabel({ providerStatus: "verified", verifyStatus: "valid", flags: [] })).toBe("Verified");
    expect(emailCheckLabel({ providerStatus: "verified", verifyStatus: null, flags: [] })).toBe("Likely");
    expect(emailCheckLabel({ providerStatus: "unverified", verifyStatus: null, flags: [] })).toBe("Risky");
    expect(emailCheckLabel({ providerStatus: "verified", verifyStatus: "valid", flags: ["short_local"] })).toBe("Risky");
    expect(emailCheckLabel({ providerStatus: "verified", verifyStatus: "accept_all", flags: ["catch_all"] })).toBe("Risky");
    expect(emailCheckLabel({ providerStatus: "verified", verifyStatus: "invalid", flags: [] })).toBe("Invalid");
    expect(emailCheckLabel({ providerStatus: null, inferred: true, verifyStatus: "unknown", flags: [] })).toBe("Guessed – unverified");
    expect(emailCheckLabel({ providerStatus: null, inferred: true, verifyStatus: "valid", flags: [] })).toBe("Verified");
  });
});
