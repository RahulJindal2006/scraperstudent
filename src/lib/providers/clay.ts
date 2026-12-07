/**
 * Clay — official MCP server only (https://api.clay.com/v3/mcp), reached after "Sign in with
 * Clay". There is no key to paste.
 *
 *  - get-current-workspace   free. Confirms the sign-in and names the workspace.
 *  - search-companies        free. Companies by size, industry, what they make and HQ country.
 *  - search-contacts         free. People at given company domains, filtered with Clay's
 *                            Search DSL. Returns names, titles, LinkedIn URLs and locations,
 *                            never emails.
 *
 * Clay can also look up emails, but its price per lookup is not published in a way the app
 * can check before spending, so this adapter only uses the free search. Emails come from the
 * user's other sources (Hunter, Prospeo, Apollo).
 */
import { normalizeCountry, normalizeDomain } from "../normalize";
import { callTool, findTool, hasTool, mcpMessage } from "./mcp";
import { ProviderError, type CompanyHit, type CompanyQuery, type ConnectionInfo, type PeopleQuery, type PersonHit, type ProviderAdapter, type ProviderCtx } from "./types";

const NAME = "Clay";

const TOOLS = {
  workspace: ["get-current-workspace", "get_current_workspace"],
  searchContacts: ["search-contacts", "search_contacts"],
  searchCompanies: ["search-companies", "search_companies"],
};

/** Clay's company-size buckets, smallest first, with the headcount range each covers. */
const SIZES: Array<[string, number, number]> = [
  ["1", 1, 1],
  ["2-10", 2, 10],
  ["11-50", 11, 50],
  ["51-200", 51, 200],
  ["201-500", 201, 500],
  ["501-1,000", 501, 1000],
  ["1,001-5,000", 1001, 5000],
  ["5,001-10,000", 5001, 10000],
  ["10,001+", 10001, Number.MAX_SAFE_INTEGER],
];

/** What each kind of company means in Clay's terms. Industry names are Clay's own (LinkedIn's) list. */
const TYPES: Record<string, { min?: number; max?: number; industries?: string[] }> = {
  startup: { min: 2, max: 500 },
  big_tech: { min: 10001, industries: ["Software Development", "Technology, Information and Internet", "IT Services and IT Consulting"] },
  bank: { min: 1000, industries: ["Banking", "Financial Services", "Capital Markets"] },
  consulting: { min: 200, industries: ["Business Consulting and Services", "IT Services and IT Consulting"] },
  enterprise: { min: 5001 },
};

/** A string literal for Clay's Search DSL. */
const lit = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const list = (xs: string[]) => `(${xs.map(lit).join(", ")})`;

/** Clay's Search DSL for "people at these companies with these titles, in these places". */
export function clayQuery(q: Pick<PeopleQuery, "titles" | "countries" | "states" | "cities" | "limit">): string {
  const titles = [...new Set(q.titles.map((t) => t.trim()).filter(Boolean))].slice(0, 20);
  const role = titles.length ? ` and job_title is_similar_to ${list(titles)}` : "";
  const parts = [`experiences.any(is_current = true${role})`];
  // Only the most specific level is used, as with the other sources, so "Toronto" is not
  // also required to match a country filter spelled differently.
  if (q.cities.length) parts.push(`location_city in ${list(q.cities)}`);
  else if (q.states.length) parts.push(`location_state in ${list(q.states)}`);
  else if (q.countries.length) {
    const names = q.countries.map((c) => normalizeCountry(c) ?? c);
    parts.push(`location_country in ${list(names)}`);
  }
  const limit = Math.min(50, Math.max(1, q.limit));
  return `select from people where ${parts.join(" and ")} limit ${limit}`;
}

/** Clay's Search DSL for a list of companies. */
export function clayCompanyQuery(q: CompanyQuery): string {
  const preset = q.type ? TYPES[q.type] : undefined;
  const min = q.headcountMin ?? preset?.min ?? null;
  const max = q.headcountMax ?? preset?.max ?? null;
  const parts: string[] = [];
  if (min !== null || max !== null) {
    const lo = min ?? 1;
    const hi = max ?? Number.MAX_SAFE_INTEGER;
    const sizes = SIZES.filter(([, a, b]) => b >= lo && a <= hi).map(([name]) => name);
    if (sizes.length && sizes.length < SIZES.length) parts.push(`company_size in ${list(sizes)}`);
  }
  if (preset?.industries?.length) parts.push(`industry in ${list(preset.industries)}`);
  // Free-text industries ("AI", "fintech") match what the company makes, by meaning.
  const about = [...new Set(q.industries.map((s) => s.trim()).filter(Boolean))].slice(0, 10);
  if (about.length) parts.push(`products_and_services is_similar_to ${list(about)}`);
  const countries = q.hqCountries.map((c) => normalizeCountry(c) ?? c);
  if (countries.length) parts.push(`locations.any(country_name in ${list(countries)} and is_headquarters = true)`);
  const limit = Math.min(50, Math.max(1, q.limit));
  return `select from companies${parts.length ? ` where ${parts.join(" and ")}` : ""} limit ${limit}`;
}

function fail(ctx: ProviderCtx, status: number, msg: string, what: string): never {
  if (status === 401) throw new ProviderError("clay", "auth", "Clay did not accept the saved sign-in. Sign in to Clay again.", { status });
  if (status === 403) throw new ProviderError("clay", "plan", `Clay does not allow ${what} on this plan. ${msg}`.trim(), { status });
  if (status === 402) throw new ProviderError("clay", "credits", `Clay says this workspace is out of credits. ${msg}`.trim(), { status });
  if (status === 429) throw new ProviderError("clay", "rate_limit", "Clay is rate-limiting requests. The run will slow down and try again.", { status, retryAfterMs: 30_000 });
  throw new ProviderError("clay", "bad_request", `Clay did not accept the request (${what}): ${msg || status}`, { status });
}

type ClayContact = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function mapContact(c: ClayContact, fallbackCompany: string): PersonHit {
  const full = String(c.name ?? c.full_name ?? "").trim();
  const [first, ...rest] = full.split(/\s+/);
  const location = c.location_name ?? c.location ?? null;
  const parts = typeof location === "string" ? location.split(",").map((s) => s.trim()) : [];
  return {
    providerPersonId: c.profile_id != null ? String(c.profile_id) : c.entityId != null ? String(c.entityId) : null,
    firstName: c.first_name ?? (first || null),
    lastName: c.last_name ?? (rest.join(" ") || null),
    fullName: full || null,
    title: c.latest_experience_title ?? c.job_title ?? c.title ?? null,
    linkedinUrl: typeof c.url === "string" && c.url.includes("linkedin.com") ? c.url : (c.linkedin_url ?? null),
    location,
    city: parts.length >= 3 ? parts[0] : null,
    state: parts.length >= 3 ? parts[1] : parts.length === 2 ? parts[0] : null,
    country: parts.length ? normalizeCountry(parts[parts.length - 1]) : null,
    companyName: c.latest_experience_company ?? fallbackCompany,
    hasEmail: null,
  };
}

export const clay: ProviderAdapter = {
  meta: {
    id: "clay",
    label: "Clay",
    keyLabel: "Sign-in",
    keyHelp: "Clay connects by signing in on Clay's site. There is no key to paste.",
    connectUrl: "https://app.clay.com",
    docsUrl: "https://www.clay.com/mcp",
    role: "Finds companies and the recruiters at each one (name, title, LinkedIn), free of credits. Emails come from your other sources.",
    finds: "Companies, and the recruiters at each one (name, title, LinkedIn)",
    freePlan: "People search is free",
    mcp: { url: "https://api.clay.com/v3/mcp", signIn: true },
    keyStep: false,
    optional: false,
    capabilities: ["companies", "people"],
    creditUnit: "credits",
    maxCost: { companyPage: 0, peopleSearch: () => 0 },
    companyPageSize: 50,
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    await findTool(ctx, "clay", NAME, TOOLS.searchContacts);
    let workspace: string | null = null;
    try {
      const r = await callTool(ctx, "clay", NAME, TOOLS.workspace, {});
      if (r.status === 401) return { ok: false, message: "Clay did not accept the sign-in. Sign in again." };
      workspace = r.status === 200 ? (r.data?.workspaceName ?? null) : null;
    } catch (e) {
      if (!(e instanceof ProviderError && e.kind === "unsupported")) throw e;
    }
    return {
      ok: true,
      plan: workspace ? `Workspace: ${workspace}` : null,
      message: "Connected. Clay finds recruiters for free. Their emails come from your other sources.",
      credits: { remaining: null, unit: "credits", note: "People search on Clay does not use credits." },
      capabilities: {
        people: { ok: true },
        companies: (await hasTool(ctx, "clay", NAME, TOOLS.searchCompanies)) ? { ok: true } : { ok: false, reason: "Clay's server does not offer company search to this account." },
      },
    };
  },

  async getCredits() {
    return { remaining: null, unit: "credits", note: "People search on Clay does not use credits." };
  },

  async searchCompanies(ctx, q: CompanyQuery) {
    // Clay pages through a search with its own task id, which this app does not keep, so one page is all it asks for.
    if (q.page > 1) return { companies: [], creditsUsed: 0, hasMore: false };
    const r = await callTool(ctx, "clay", NAME, TOOLS.searchCompanies, { dslQuery: clayCompanyQuery(q) });
    if (r.status === 404) return { companies: [], creditsUsed: 0, hasMore: false };
    if (r.status !== 200) fail(ctx, r.status, mcpMessage(r), "company search");
    const raw = r.data?.companies;
    const rows: ClayContact[] = Array.isArray(raw) ? raw : raw && typeof raw === "object" ? Object.values(raw) : [];
    const companies: CompanyHit[] = rows
      .sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0))
      .map((c) => ({
        name: String(c.name ?? "").trim(),
        domain: normalizeDomain(c.domain ?? c.website ?? null),
        hqCountry: normalizeCountry(c.country ?? (q.hqCountries.length === 1 ? q.hqCountries[0] : null)),
        headcount: typeof c.employee_count === "number" ? c.employee_count : null,
        industry: c.industry ?? null,
        companyType: null,
      }))
      .filter((c) => c.name && c.domain);
    return { companies, creditsUsed: 0, hasMore: false };
  },

  async searchPeople(ctx, q: PeopleQuery) {
    const r = await callTool(ctx, "clay", NAME, TOOLS.searchContacts, {
      companyIdentifiers: [q.company.domain],
      companyTenure: "current",
      dslQuery: clayQuery(q),
    });
    if (r.status === 404) return { people: [], creditsUsed: 0, total: 0 };
    if (r.status !== 200) fail(ctx, r.status, mcpMessage(r), "people search");
    const contacts: ClayContact[] = Array.isArray(r.data?.contacts) ? r.data.contacts : [];
    const people = contacts.map((c) => mapContact(c, q.company.name)).filter((p) => p.fullName);
    return { people, creditsUsed: 0, total: null };
  },
};
