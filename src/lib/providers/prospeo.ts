/**
 * Prospeo — official MCP server only (https://mcp.prospeo.io). Prospeo's free plan includes
 * the MCP server but not the plain REST API, so even a pasted key is used through MCP (it is
 * sent in the X-KEY header, as Prospeo documents).
 *
 *  - get_account_info   free. Plan and credits left.
 *  - search_person      1 credit per page (up to 25 people) that returns results. Emails in
 *                       results are hidden previews with a VERIFIED / UNVERIFIED status.
 *  - enrich_person      1 credit when an email is found; free when already revealed before.
 */
import { normalizeCountry, normalizeDomain } from "../normalize";
import { callTool, findTool, mcpMessage } from "./mcp";
import type { HttpResult } from "./http";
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

const NAME = "Prospeo";

const TOOLS = {
  account: ["get_account_info", "account_info"],
  searchPerson: ["search_person"],
  enrichPerson: ["enrich_person"],
};

function fail(ctx: ProviderCtx, r: HttpResult, what: string): never {
  const msg = mcpMessage(r);
  const code = String(r.data?.error?.code ?? "");
  if (r.status === 401 || code === "INVALID_API_KEY") {
    throw new ProviderError("prospeo", "auth", ctx.auth === "oauth" ? "Prospeo did not accept the saved sign-in. Sign in to Prospeo again." : "Prospeo rejected the API key.", { status: 401 });
  }
  if (r.status === 402 || code === "INSUFFICIENT_CREDITS") throw new ProviderError("prospeo", "credits", "Prospeo says this account is out of credits.", { status: 402 });
  if (r.status === 403 || code === "PLAN_REQUIRED" || code === "ACCOUNT_RESTRICTED") throw new ProviderError("prospeo", "plan", `Prospeo does not allow ${what} on this plan. ${msg}`.trim(), { status: 403 });
  if (r.status === 429 || /RATE_LIMIT/.test(code)) throw new ProviderError("prospeo", "rate_limit", "Prospeo is rate-limiting requests. The run will slow down and try again.", { status: 429, retryAfterMs: 30_000 });
  throw new ProviderError("prospeo", "bad_request", `Prospeo did not accept the request (${what}): ${msg || r.status}`, { status: r.status });
}

const notFound = (r: HttpResult) => r.status === 404 || ["NO_MATCH", "NO_RESULTS"].includes(String(r.data?.error?.code ?? ""));

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function mapPerson(p: Raw, companyName: string | null): PersonHit {
  const loc = p.location ?? {};
  const email = p.email ?? {};
  return {
    providerPersonId: p.person_id ?? null,
    firstName: p.first_name ?? null,
    lastName: p.last_name ?? null,
    fullName: p.full_name ?? ([p.first_name, p.last_name].filter(Boolean).join(" ") || null),
    title: p.current_job_title ?? p.headline ?? null,
    linkedinUrl: p.linkedin_url ?? null,
    location: [loc.city, loc.state, loc.country].filter(Boolean).join(", ") || null,
    city: loc.city ?? null,
    state: loc.state ?? null,
    country: normalizeCountry(loc.country ?? null),
    companyName,
    // Search results only carry a hidden preview, so the address itself is never taken from here.
    hasEmail: email.status === "VERIFIED" ? true : null,
  };
}

function readCredits(d: Raw): CreditInfo {
  const left = d.remaining_credits ?? d.credits_remaining ?? d.credits?.remaining;
  return {
    remaining: typeof left === "number" ? left : null,
    unit: "credits",
    detail: { renews: d.next_quota_renewal_date ?? d.renewal_date ?? null },
  };
}

export const prospeo: ProviderAdapter = {
  meta: {
    id: "prospeo",
    label: "Prospeo",
    keyLabel: "API key",
    keyHelp: "Signing in is easier. If you would rather use a key, copy it from the API page in your Prospeo dashboard.",
    connectUrl: "https://app.prospeo.io/api",
    docsUrl: "https://prospeo.io/api-docs/mcp",
    role: "Finds verified work emails from a LinkedIn profile or a name (1 credit when found). Can also search people (1 credit per page).",
    finds: "Verified work emails, and people search",
    freePlan: "Free plan includes monthly credits",
    mcp: { url: "https://mcp.prospeo.io", signIn: true, keyHeader: "X-KEY" },
    optional: false,
    capabilities: ["people", "email"],
    creditUnit: "credits",
    maxCost: { peopleSearch: () => 1, email: 1 },
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    await findTool(ctx, "prospeo", NAME, TOOLS.enrichPerson);
    const r = await callTool(ctx, "prospeo", NAME, TOOLS.account, {});
    if (r.status === 401 || r.data?.error?.code === "INVALID_API_KEY") {
      return { ok: false, message: ctx.auth === "oauth" ? "Prospeo did not accept the sign-in. Sign in again." : "Prospeo rejected this API key." };
    }
    const d = r.status === 200 ? (r.data?.data ?? r.data ?? {}) : {};
    const credits = r.status === 200 ? readCredits(d) : null;
    return {
      ok: true,
      plan: d.current_plan ?? d.plan ?? null,
      message: "Connected. Prospeo can find work emails.",
      credits,
      capabilities: { people: { ok: true }, email: { ok: true } },
    };
  },

  async getCredits(ctx) {
    const r = await callTool(ctx, "prospeo", NAME, TOOLS.account, {});
    if (r.status !== 200) return null;
    return readCredits(r.data?.data ?? r.data ?? {});
  },

  async searchPeople(ctx, q: PeopleQuery) {
    const titles = [...new Set(q.titles.map((t) => t.trim()).filter((t) => t.length >= 2 && t.length <= 100))].slice(0, 100);
    const filters: Raw = {
      company: { websites: { include: [normalizeDomain(q.company.domain) ?? q.company.domain] } },
    };
    if (titles.length) filters.person_job_title = { include: titles, match_mode: "CONTAINS" };
    // Prospeo wants its own spelling for places; country names match it, cities and states may not.
    const countries = q.countries.map((c) => normalizeCountry(c)).filter((c): c is string => Boolean(c));
    if (countries.length) filters.person_location_search = { include: countries };
    const r = await callTool(ctx, "prospeo", NAME, TOOLS.searchPerson, { filters, page: 1 });
    if (notFound(r)) return { people: [], creditsUsed: 0, total: 0 };
    if (r.status !== 200) fail(ctx, r, "people search");
    const data = r.data?.data ?? r.data ?? {};
    const rows: Raw[] = Array.isArray(data.results) ? data.results : [];
    const people = rows.map((row) => mapPerson(row.person ?? row, row.company?.name ?? q.company.name)).slice(0, Math.max(1, q.limit));
    // A page that returns results costs one credit; an empty page is free.
    return { people, creditsUsed: rows.length ? 1 : 0, total: typeof data.pagination?.total_count === "number" ? data.pagination.total_count : null };
  },

  canFindEmail(p: EmailLookup) {
    return Boolean(p.providerPersonId || p.linkedinUrl || ((p.fullName || (p.firstName && p.lastName)) && p.companyDomain));
  },

  async findEmail(ctx, p: EmailLookup): Promise<EmailResult> {
    const args: Raw = { only_verified_email: true, enrich_mobile: false, company_website: p.companyDomain };
    if (p.providerPersonId) args.person_id = p.providerPersonId;
    if (p.linkedinUrl) args.linkedin_url = p.linkedinUrl;
    if (p.firstName && p.lastName) {
      args.first_name = p.firstName;
      args.last_name = p.lastName;
    } else if (p.fullName) args.full_name = p.fullName;
    if (p.companyName) args.company_name = p.companyName;

    const r = await callTool(ctx, "prospeo", NAME, TOOLS.enrichPerson, args);
    if (notFound(r)) return { email: null, creditsUsed: 0, reason: "No verified address found for this person." };
    if (r.status !== 200) fail(ctx, r, "email lookup");
    const data = r.data?.data ?? r.data ?? {};
    if (data.found === false || !data.person) return { email: null, creditsUsed: 0, reason: "No verified address found for this person." };

    const person: Raw = data.person;
    const hit = mapPerson(person, data.company?.name ?? p.companyName ?? null);
    const info: Raw = person.email ?? {};
    const email = typeof info.email === "string" && info.email.includes("@") && !info.email.includes("*") ? info.email : null;
    const charged = data.free_enrichment ? 0 : 1;
    if (!email) return { email: null, person: hit, creditsUsed: 0, reason: "No verified address found for this person." };
    // Keep only an address at the employer being looked up, never a personal one.
    const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
    const want = (normalizeDomain(p.companyDomain) ?? p.companyDomain).toLowerCase();
    if (domain !== want && !domain.endsWith(`.${want}`) && !want.endsWith(`.${domain}`)) {
      return { email: null, person: hit, creditsUsed: charged, reason: `Prospeo returned an address at ${domain}, not at ${want}, so it was not used.` };
    }
    return {
      email,
      providerStatus: String(info.status ?? "").toLowerCase() || null,
      inferred: false,
      person: hit,
      creditsUsed: charged,
    };
  },
};
