/**
 * People Data Labs — official API v5 (https://docs.peopledatalabs.com). Optional source.
 *
 *  - Person Search  POST /v5/person/search   1 credit per record returned
 *  - Person Enrich  GET  /v5/person/enrich   1 credit per match (404 = no match, free)
 *
 * Free PDL plans return true/false instead of the actual work email. Those are treated as
 * "no email" rather than guessed.
 */
import { normalizeCountry } from "../normalize";
import { headerNumber, rateLimited, request, type HttpResult } from "./http";
import {
  ProviderError,
  type ConnectionInfo,
  type CreditInfo,
  type EmailLookup,
  type EmailResult,
  type PeopleQuery,
  type PersonHit,
  type ProviderAdapter,
  type ProviderCtx,
} from "./types";

const BASE = "https://api.peopledatalabs.com/v5";
const NAME = "People Data Labs";

function headers(ctx: ProviderCtx) {
  return { "x-api-key": ctx.apiKey };
}

function fail(r: HttpResult, what: string): never {
  const msg = String(r.data?.error?.message ?? r.text ?? "").slice(0, 160);
  if (r.status === 401) throw new ProviderError("pdl", "auth", "People Data Labs rejected the API key. Check it in Settings.", { status: 401 });
  if (r.status === 402) throw new ProviderError("pdl", "credits", "People Data Labs says this account is out of credits.", { status: 402 });
  if (r.status === 403) throw new ProviderError("pdl", "plan", `People Data Labs does not allow ${what} on this plan.`, { status: 403 });
  if (r.status === 429) throw rateLimited("pdl", NAME, r);
  if (r.status === 400) throw new ProviderError("pdl", "bad_request", `People Data Labs did not accept the request (${what}): ${msg}`, { status: 400 });
  throw new ProviderError("pdl", "server", `People Data Labs returned an error (${r.status}) for ${what}. ${msg}`.trim(), { status: r.status });
}

function credits(r: HttpResult): CreditInfo {
  return {
    remaining: headerNumber(r.headers, "x-totallimit-remaining"),
    unit: "credits",
    detail: { overage_left: headerNumber(r.headers, "x-totallimit-overages-remaining") },
  };
}

function mapRecord(d: Record<string, any>): PersonHit { // eslint-disable-line @typescript-eslint/no-explicit-any
  const cap = (s: unknown) => (typeof s === "string" && s ? s.replace(/\b\w/g, (c) => c.toUpperCase()) : null);
  const li = typeof d.linkedin_url === "string" && d.linkedin_url ? (d.linkedin_url.startsWith("http") ? d.linkedin_url : `https://www.${d.linkedin_url.replace(/^www\./, "")}`) : null;
  return {
    providerPersonId: d.id ?? null,
    firstName: cap(d.first_name),
    lastName: cap(d.last_name),
    fullName: cap(d.full_name),
    title: cap(d.job_title),
    linkedinUrl: li,
    location: cap(d.location_name),
    city: cap(d.location_locality),
    state: cap(d.location_region),
    country: normalizeCountry(d.location_country),
    companyName: cap(d.job_company_name),
    // true / false on plans without contact data: not an address.
    email: typeof d.work_email === "string" && d.work_email.includes("@") ? d.work_email : null,
    emailStatus: null,
    hasEmail: typeof d.work_email === "string" ? true : typeof d.work_email === "boolean" ? d.work_email : null,
  };
}

export const pdl: ProviderAdapter = {
  meta: {
    id: "pdl",
    label: "People Data Labs",
    keyLabel: "API key",
    keyHelp: "In the dashboard, open API keys and copy your key.",
    connectUrl: "https://dashboard.peopledatalabs.com/",
    docsUrl: "https://docs.peopledatalabs.com/docs/reference-person-search-api",
    role: "Optional people search and email lookup. Charges one credit for every record it returns.",
    finds: "People and their work emails",
    freePlan: "Free plan includes monthly credits",
    optional: true,
    capabilities: ["people", "email"],
    creditUnit: "credits",
    maxCost: { peopleSearch: (limit) => limit, email: 1 },
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    // Autocomplete does not use enrichment credits, so it is a safe way to check the key.
    const r = await request("pdl", ctx.fetch, `${BASE}/autocomplete`, {
      headers: headers(ctx),
      query: { field: "company", text: "goo", size: 1 },
      retries: 1,
    });
    if (r.status === 401) return { ok: false, message: "People Data Labs rejected this API key." };
    if (r.status !== 200) return { ok: false, message: `People Data Labs answered ${r.status}.` };
    return {
      ok: true,
      message: "Connected. Free PDL plans hide the actual email addresses; those people will show as having no email.",
      credits: credits(r),
      capabilities: { people: { ok: true }, email: { ok: true } },
    };
  },

  async getCredits(ctx): Promise<CreditInfo | null> {
    const r = await request("pdl", ctx.fetch, `${BASE}/autocomplete`, { headers: headers(ctx), query: { field: "company", text: "goo", size: 1 }, retries: 1 });
    return r.status === 200 ? credits(r) : null;
  },

  async searchPeople(ctx, q: PeopleQuery) {
    const must: unknown[] = [
      { term: { job_company_website: q.company.domain } },
      { bool: { should: q.titles.map((t) => ({ match_phrase: { job_title: t.toLowerCase() } })), minimum_should_match: 1 } },
    ];
    if (q.countries.length) must.push({ terms: { location_country: q.countries.map((c) => c.toLowerCase()) } });
    const size = Math.min(100, Math.max(1, q.limit));
    const r = await request("pdl", ctx.fetch, `${BASE}/person/search`, {
      method: "POST",
      headers: headers(ctx),
      body: { query: { bool: { must } }, size, dataset: "resume" },
    });
    if (r.status === 404) return { people: [], creditsUsed: 0, total: 0 };
    if (r.status !== 200) fail(r, "people search");
    const rows: Array<Record<string, unknown>> = r.data?.data ?? [];
    return {
      people: rows.map(mapRecord),
      creditsUsed: headerNumber(r.headers, "x-call-credits-spent") ?? rows.length,
      total: typeof r.data?.total === "number" ? r.data.total : null,
    };
  },

  canFindEmail(p: EmailLookup) {
    return Boolean(p.linkedinUrl || (p.firstName && p.lastName && (p.companyDomain || p.companyName)));
  },

  async findEmail(ctx, p: EmailLookup): Promise<EmailResult> {
    const query: Record<string, string | number> = { min_likelihood: 6, required: "work_email" };
    if (p.linkedinUrl) query.profile = p.linkedinUrl;
    else {
      query.first_name = p.firstName ?? "";
      query.last_name = p.lastName ?? "";
      query.company = p.companyDomain || p.companyName || "";
    }
    const r = await request("pdl", ctx.fetch, `${BASE}/person/enrich`, { headers: headers(ctx), query });
    if (r.status === 404) return { email: null, creditsUsed: 0, reason: "No work email for this person." };
    if (r.status !== 200) fail(r, "email lookup");
    const hit = mapRecord(r.data?.data ?? {});
    const creditsUsed = headerNumber(r.headers, "x-call-credits-spent") ?? 1;
    if (!hit.email) {
      return { email: null, person: hit, creditsUsed, reason: "Has an address on file, but this plan does not show it." };
    }
    return { email: hit.email, providerStatus: null, inferred: false, person: hit, creditsUsed };
  },
};
