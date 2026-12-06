/**
 * "Is this person already on the Already Contacted list?"
 *
 * Checked before any credit is spent on a person (stage E) and again after an address is
 * known (stage G). The index is built once per background step from the user's list.
 */
import {
  companyDomainOfEmail,
  emailLocalPatterns,
  linkedinKey,
  localPartFitsName,
  nameKey,
  nameKeyFromParts,
  normalizeEmail,
  obfuscatedLastMatches,
  registrableDomain,
  splitName,
} from "../normalize";

export type ContactedRow = { email: string; name: string | null; company_domain: string | null; linkedin_key: string | null };

export type ContactedIndex = {
  size: number;
  emails: Set<string>;
  linkedin: Map<string, string>;
  /** "first last|domain" -> the entry's address */
  nameDomain: Map<string, string>;
  byDomain: Map<string, Array<{ email: string; local: string; first: string | null; last: string | null }>>;
};

export function buildIndex(rows: ContactedRow[]): ContactedIndex {
  const index: ContactedIndex = { size: rows.length, emails: new Set(), linkedin: new Map(), nameDomain: new Map(), byDomain: new Map() };
  for (const r of rows) {
    index.emails.add(r.email);
    if (r.linkedin_key) index.linkedin.set(r.linkedin_key, r.email);
    const domain = r.company_domain ?? companyDomainOfEmail(r.email);
    const parts = splitName(r.name);
    if (domain) {
      const key = nameKey(r.name);
      if (key) index.nameDomain.set(`${key}|${domain}`, r.email);
      const list = index.byDomain.get(domain) ?? [];
      list.push({ email: r.email, local: r.email.slice(0, r.email.lastIndexOf("@")), first: parts?.first ?? null, last: parts?.last || null });
      index.byDomain.set(domain, list);
    }
  }
  return index;
}

export type Candidate = {
  email?: string | null;
  linkedinUrl?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  /** Surname as hidden by the source, e.g. "Hu***n". */
  lastObf?: string | null;
  companyDomain?: string | null;
};

export type ContactedMatch = {
  type: "email" | "linkedin" | "name_domain" | "pattern" | "possible_name";
  /** The list entry that matched. */
  entry: string;
  reason: string;
  /** Pattern and partial-name matches can be wrong, so the user may include the person anyway. */
  canInclude: boolean;
};

export type MatchOptions = {
  /** Only the certain checks (exact address, LinkedIn URL, name + company). Used for people the user force-included. */
  exactOnly?: boolean;
};

export function matchContacted(index: ContactedIndex, c: Candidate, opts: MatchOptions = {}): ContactedMatch | null {
  if (!index.size) return null;

  const email = normalizeEmail(c.email ?? null);
  if (email && index.emails.has(email)) {
    return { type: "email", entry: email, reason: `${email} is on your Already Contacted list.`, canInclude: false };
  }

  const li = linkedinKey(c.linkedinUrl ?? null);
  if (li) {
    const hit = index.linkedin.get(li);
    if (hit) return { type: "linkedin", entry: hit, reason: `Same LinkedIn profile as ${hit} on your Already Contacted list.`, canInclude: false };
  }

  const domain = c.companyDomain ? registrableDomain(c.companyDomain) : null;
  if (!domain) return null;

  const fullKey = c.lastName ? nameKeyFromParts(c.firstName, c.lastName) : null;
  if (fullKey) {
    const hit = index.nameDomain.get(`${fullKey}|${domain}`);
    if (hit) return { type: "name_domain", entry: hit, reason: `Same name and company as ${hit} on your Already Contacted list.`, canInclude: false };
  }
  if (opts.exactOnly) return null;

  const atDomain = index.byDomain.get(domain);
  if (!atDomain?.length || !c.firstName) return null;

  if (c.lastName) {
    // Would this person's address, in any of the usual shapes, be one already emailed?
    for (const local of emailLocalPatterns(c.firstName, c.lastName)) {
      const hit = atDomain.find((e) => e.local === local);
      if (hit) {
        return { type: "pattern", entry: hit.email, reason: `Probably the same person as ${hit.email}: the address fits this name.`, canInclude: true };
      }
    }
    return null;
  }

  if (c.lastObf) {
    // The source hides the surname ("Hu***n"). Compare what is visible.
    const first = c.firstName.toLowerCase().replace(/[^a-z]/g, "");
    const fits = (last: string) => obfuscatedLastMatches(c.lastObf, last);
    for (const e of atDomain) {
      const byName = e.first === first && e.last && fits(e.last);
      const byAddress = localPartFitsName(e.local, first, fits);
      if (byName || byAddress) {
        return {
          type: "possible_name",
          entry: e.email,
          reason: `Possibly the same person as ${e.email}: same first name and a matching surname pattern (${c.lastObf}).`,
          canInclude: true,
        };
      }
    }
  }
  return null;
}
