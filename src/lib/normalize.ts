/**
 * Normalisation and matching helpers shared by the Already Contacted list, the pipeline
 * and the export. Everything here is pure, so it is covered directly by unit tests.
 */

export const WEBMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.ca", "yahoo.co.uk", "ymail.com", "hotmail.com", "hotmail.ca",
  "outlook.com", "live.com", "live.ca", "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me",
  "protonmail.com", "pm.me", "gmx.com", "gmx.net", "mail.com", "hey.com", "fastmail.com", "zoho.com", "qq.com",
  "163.com", "126.com", "yandex.com", "yandex.ru", "rogers.com", "shaw.ca", "bell.net", "sympatico.ca", "comcast.net",
  "verizon.net", "att.net", "sbcglobal.net",
]);

const ROLE_LOCALS = new Set([
  "info", "contact", "contactus", "careers", "career", "jobs", "job", "recruiting", "recruitment", "recruiter",
  "recruiters", "talent", "talentacquisition", "ta", "hr", "humanresources", "people", "peopleteam", "hello", "hi",
  "team", "support", "help", "admin", "sales", "press", "media", "office", "university", "universityrecruiting",
  "universityrelations", "campus", "campusrecruiting", "students", "student", "interns", "internships", "internship",
  "earlycareers", "earlycareer", "earlytalent", "grads", "graduates", "staffing", "hiring", "resumes", "resume",
  "apply", "applications", "noreply", "donotreply", "inquiries", "enquiries", "general", "mail", "marketing",
]);

const EMAIL_VALID = /^[a-z0-9._%+'-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;

/** Trim, lower-case, drop "mailto:" and wrappers. Returns null when it is not a valid address. */
export function normalizeEmail(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = String(raw).trim().toLowerCase();
  s = s.replace(/^[<"'(\[\s]+/, "").replace(/[>"')\],;.\s]+$/, "");
  s = s.replace(/^mailto:/, "");
  s = s.split("?")[0];
  if (s.length > 254 || !EMAIL_VALID.test(s)) return null;
  const [local, domain] = s.split("@");
  if (!local || local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  if (domain.startsWith("-") || domain.includes("..")) return null;
  return s;
}

export function domainOfEmail(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1);
}

/** The company domain an address belongs to, or null for personal webmail. */
export function companyDomainOfEmail(email: string): string | null {
  const d = domainOfEmail(email);
  return WEBMAIL_DOMAINS.has(d) ? null : registrableDomain(d);
}

/** "https://www.Acme.com/careers" -> "acme.com" */
export function normalizeDomain(input: string | null | undefined): string | null {
  if (!input) return null;
  let s = String(input).trim().toLowerCase();
  if (!s) return null;
  s = s.replace(/^[a-z]+:\/\//, "").replace(/^www\./, "");
  s = s.split(/[/?#\s]/)[0].replace(/:\d+$/, "").replace(/\.$/, "");
  if (s.includes("@")) s = s.slice(s.lastIndexOf("@") + 1);
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s)) return null;
  return s;
}

const TWO_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "net.au", "org.au", "co.nz", "co.jp", "co.in", "co.kr", "co.za",
  "com.br", "com.mx", "com.sg", "com.hk", "com.cn", "com.tr", "com.ar", "co.il", "com.tw", "on.ca", "qc.ca", "bc.ca",
]);

/** Good-enough "registrable domain": us.ibm.com -> ibm.com, careers.bbc.co.uk -> bbc.co.uk */
export function registrableDomain(domain: string): string {
  const parts = domain.toLowerCase().split(".").filter(Boolean);
  if (parts.length <= 2) return parts.join(".");
  const lastTwo = parts.slice(-2).join(".");
  return TWO_PART_SUFFIXES.has(lastTwo) ? parts.slice(-3).join(".") : lastTwo;
}

export function sameCompanyDomain(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  return registrableDomain(a) === registrableDomain(b);
}

/** linkedin.com/in/Jane-Doe-123/?x=1 -> "in/jane-doe-123" */
export function linkedinKey(url: string | null | undefined): string | null {
  if (!url) return null;
  const m = String(url).trim().match(/linkedin\.com\/(in|pub)\/([^/?#\s]+)/i);
  if (!m) return null;
  let slug = m[2];
  try {
    slug = decodeURIComponent(slug);
  } catch {
    /* keep as is */
  }
  slug = slug.toLowerCase().replace(/\/+$/, "");
  return slug ? `in/${slug}` : null;
}

export function canonicalLinkedinUrl(url: string | null | undefined): string | null {
  const key = linkedinKey(url);
  return key ? `https://www.linkedin.com/${key}` : null;
}

function stripAccents(s: string): string {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "");
}

function lettersOnly(s: string): string {
  return stripAccents(s).toLowerCase().replace(/[^a-z]/g, "");
}

const NAME_SUFFIXES = new Set([
  "jr", "sr", "ii", "iii", "iv", "phd", "mba", "cpa", "esq", "pmp", "shrm", "shrmcp", "shrmscp", "sphr", "phr", "cir",
]);

/** "Dr. María-José O'Neil Jr. (she/her)" -> { first: "maria", last: "oneil" } */
export function splitName(full: string | null | undefined): { first: string; last: string } | null {
  if (!full) return null;
  let s = stripAccents(String(full)).toLowerCase();
  s = s.replace(/\([^)]*\)/g, " ").replace(/\b(she|he|they)\s*\/\s*(her|hers|him|his|them|theirs)\b/g, " ");
  // "Doe, Jane" -> "Jane Doe"; "Jane Doe, PhD, SHRM-CP" -> "Jane Doe"
  const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length > 1) {
    const second = parts[1].split(/\s+/);
    const looksLikeGivenName =
      parts.length === 2 &&
      second.length <= 2 &&
      second.every((t) => /^[a-z'.]{2,}$/.test(t) && !NAME_SUFFIXES.has(t.replace(/[^a-z]/g, "")));
    s = looksLikeGivenName ? `${parts[1]} ${parts[0]}` : parts[0];
  }
  s = s.replace(/\b(dr|mr|mrs|ms|miss|prof)\.?\s+/g, " ");
  const tokens = s
    .split(/[\s/|]+/)
    .map((t) => t.replace(/[^a-z'-]/g, "").replace(/^['-]+|['-]+$/g, ""))
    .filter((t) => t && !NAME_SUFFIXES.has(t.replace(/[^a-z]/g, "")));
  if (!tokens.length) return null;
  const first = tokens[0].split("-")[0].replace(/[^a-z]/g, "");
  const last = tokens.length > 1 ? tokens[tokens.length - 1].replace(/[^a-z]/g, "") : "";
  if (!first) return null;
  return { first, last };
}

/** Key for "same person" comparisons: first + last name, lower-case, no accents or middle names. */
export function nameKey(full: string | null | undefined): string | null {
  const n = splitName(full);
  if (!n || !n.last) return null;
  return `${n.first} ${n.last}`;
}

export function nameKeyFromParts(first: string | null | undefined, last: string | null | undefined): string | null {
  const f = lettersOnly(first ?? "");
  const l = lettersOnly((last ?? "").split(/\s+/).pop() ?? "");
  return f && l ? `${f} ${l}` : null;
}

/** Does a hidden surname such as "Hu***n" fit this real surname? */
export function obfuscatedLastMatches(obf: string | null | undefined, last: string | null | undefined): boolean {
  if (!obf || !last) return false;
  const real = lettersOnly(last);
  const raw = stripAccents(obf).toLowerCase();
  if (!raw.includes("*")) return lettersOnly(raw) === real;
  const prefix = raw.slice(0, raw.indexOf("*")).replace(/[^a-z]/g, "");
  const suffix = raw.slice(raw.lastIndexOf("*") + 1).replace(/[^a-z]/g, "");
  if (!prefix && !suffix) return false;
  return real.length >= prefix.length + suffix.length && real.startsWith(prefix) && real.endsWith(suffix);
}

export function lastInitialOfObfuscated(obf: string | null | undefined): string {
  return lettersOnly((obf ?? "").split("*")[0]).slice(0, 1);
}

/** The address shapes checked before paying for an email (spec section 5E). */
export function emailLocalPatterns(first: string, last: string): string[] {
  const f = lettersOnly(first);
  const l = lettersOnly(last);
  if (!f || !l) return [];
  return [`${f}.${l}`, `${f}${l}`, `${f}_${l}`, `${f[0]}${l}`, `${f[0]}.${l}`];
}

/**
 * Could this address's local part belong to someone with this first name and a surname
 * accepted by `lastOk`? Used when a source hides the surname ("Hu***n").
 */
export function localPartFitsName(local: string, first: string, lastOk: (last: string) => boolean): boolean {
  const f = lettersOnly(first);
  const loc = local.toLowerCase();
  if (!f || !loc) return false;
  const candidates: string[] = [];
  for (const sep of [".", "_", ""]) {
    if (loc.startsWith(f + sep) && loc.length > f.length + sep.length) candidates.push(loc.slice(f.length + sep.length));
  }
  if (loc.startsWith(`${f[0]}.`)) candidates.push(loc.slice(2));
  if (loc.startsWith(f[0]) && loc.length > 2) candidates.push(loc.slice(1));
  return candidates.some((c) => /^[a-z]+$/.test(c) && lastOk(c));
}

const COUNTRY_ALIASES: Record<string, string> = {
  us: "United States", usa: "United States", "u.s.": "United States", "u.s.a.": "United States",
  "united states": "United States", "united states of america": "United States", america: "United States",
  ca: "Canada", can: "Canada", canada: "Canada",
  uk: "United Kingdom", gb: "United Kingdom", "great britain": "United Kingdom", "united kingdom": "United Kingdom",
  england: "United Kingdom", in: "India", india: "India", de: "Germany", germany: "Germany", fr: "France",
  france: "France", ie: "Ireland", ireland: "Ireland", au: "Australia", australia: "Australia", sg: "Singapore",
  singapore: "Singapore", nl: "Netherlands", netherlands: "Netherlands", mx: "Mexico", mexico: "Mexico",
  il: "Israel", israel: "Israel", jp: "Japan", japan: "Japan", ch: "Switzerland", switzerland: "Switzerland",
  se: "Sweden", sweden: "Sweden", es: "Spain", spain: "Spain", br: "Brazil", brazil: "Brazil", cn: "China",
  china: "China",
};

const COUNTRY_CODES: Record<string, string> = {
  "United States": "US", Canada: "CA", "United Kingdom": "GB", India: "IN", Germany: "DE", France: "FR", Ireland: "IE",
  Australia: "AU", Singapore: "SG", Netherlands: "NL", Mexico: "MX", Israel: "IL", Japan: "JP", Switzerland: "CH",
  Sweden: "SE", Spain: "ES", Brazil: "BR", China: "CN",
};

/** "USA" / "us" / "United States" -> "United States". Unknown values are title-cased and kept. */
export function normalizeCountry(input: string | null | undefined): string | null {
  if (!input) return null;
  const s = String(input).trim();
  if (!s) return null;
  const hit = COUNTRY_ALIASES[s.toLowerCase()];
  if (hit) return hit;
  return s.replace(/\w\S*/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
}

export function countryCode(name: string | null | undefined): string | null {
  const n = normalizeCountry(name);
  return n ? (COUNTRY_CODES[n] ?? null) : null;
}

export type EmailFlag =
  | "role_inbox"
  | "short_local"
  | "domain_mismatch"
  | "name_mismatch"
  | "first_name_only"
  | "catch_all"
  | "generic";

export const EMAIL_FLAG_LABELS: Record<EmailFlag, string> = {
  role_inbox: "Shared / role inbox",
  short_local: "Very short address",
  domain_mismatch: "Domain differs from the company's",
  name_mismatch: "Address does not match the name",
  first_name_only: "First-name-only address at a large company",
  catch_all: "Domain accepts every address (catch-all)",
  generic: "Generic inbox, not a person",
};

export function isRoleLocal(local: string): boolean {
  return ROLE_LOCALS.has(local.toLowerCase().replace(/[^a-z]/g, ""));
}

/** Things about an address that deserve a second look before sending. */
export function emailFlags(input: {
  email: string;
  firstName?: string | null;
  lastName?: string | null;
  companyDomain?: string | null;
  headcount?: number | null;
}): EmailFlag[] {
  const flags: EmailFlag[] = [];
  const [local, domain] = input.email.split("@");
  const plain = local.replace(/[^a-z]/g, "");
  if (isRoleLocal(local)) flags.push("role_inbox");
  if (local.length <= 2) flags.push("short_local");
  if (input.companyDomain && !sameCompanyDomain(domain, input.companyDomain)) flags.push("domain_mismatch");
  const f = lettersOnly(input.firstName ?? "");
  const l = lettersOnly(input.lastName ?? "");
  if (f && l && !flags.includes("role_inbox") && local.length > 2) {
    const hasLast = l.length >= 3 && plain.includes(l);
    const hasFirst = f.length >= 3 && plain.includes(f);
    const initials = plain === `${f[0]}${l}` || plain === `${f}${l[0]}` || plain === `${l}${f[0]}` || plain === `${f[0]}${l[0]}`;
    const lastPrefix = l.length >= 4 && plain.startsWith(f[0]) && l.startsWith(plain.slice(1)) && plain.length >= 4;
    if (!hasLast && !hasFirst && !initials && !lastPrefix) flags.push("name_mismatch");
    if (plain === f && (input.headcount ?? 0) >= 1000) flags.push("first_name_only");
  }
  return flags;
}

export type EmailCheck = "Verified" | "Likely" | "Risky" | "Invalid" | "Guessed – unverified";

export function providerSaysVerified(status: string | null | undefined): boolean {
  return ["verified", "valid", "deliverable"].includes(String(status ?? "").toLowerCase());
}

/** The single "Email check" label shown in the app and the workbook. */
export function emailCheckLabel(input: {
  providerStatus?: string | null;
  inferred?: boolean;
  verifyStatus?: string | null; // valid | invalid | accept_all | unknown | webmail | disposable
  flags: EmailFlag[];
}): EmailCheck {
  const v = input.verifyStatus ?? null;
  if (v === "invalid" || v === "disposable") return "Invalid";
  if (input.inferred && v !== "valid") return "Guessed – unverified";
  if (input.flags.length) return "Risky";
  if (v === "valid") return "Verified";
  if (v === "accept_all" || v === "webmail") return "Risky";
  return providerSaysVerified(input.providerStatus) ? "Likely" : "Risky";
}

export function titleCaseName(s: string | null | undefined): string {
  if (!s) return "";
  const t = String(s).trim();
  if (t !== t.toLowerCase() && t !== t.toUpperCase()) return t;
  return t.toLowerCase().replace(/(^|[\s'-])([a-z])/g, (_, a, b) => a + b.toUpperCase());
}
