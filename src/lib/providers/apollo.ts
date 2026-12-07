/**
 * Apollo.io — official REST API only (https://docs.apollo.io/reference).
 *
 *  - People search  POST /api/v1/mixed_people/api_search   0 credits. Returns no emails,
 *    no LinkedIn URL and only an obfuscated surname ("Hu***n").
 *  - Enrichment     POST /api/v1/people/match              1 credit when a person is returned.
 *  - Company search POST /api/v1/mixed_companies/search    1 credit per page (up to 100).
 *  - Credit balance POST /api/v1/usage_stats/credit_usage_stats (master keys only).
 *
 * Apollo restricts search and enrichment to paid plans or free accounts registered with
 * a work email. A 403 is turned into a plain-English reason and the run carries on.
 *
 * After "Sign in with Apollo" the same endpoints are reached through Apollo's official MCP
 * server (https://mcp.apollo.io/mcp), whose tools take the same parameters and return the
 * same JSON. Apollo applies the same plan rules there.
 */
import { normalizeCountry, normalizeDomain } from "../normalize";
import { headerNumber, rateLimited, request, type HttpResult } from "./http";
import { callTool, mcpMessage } from "./mcp";
import {
  ProviderError,
  type CompanyQuery,
  type ConnectionInfo,
  type CreditInfo,
  type EmailLookup,
  type EmailResult,
  type PeopleQuery,
  type PersonHit,
  type ProviderAdapter,
  type ProviderCtx,
} from "./types";

const BASE = "https://api.apollo.io";
const NAME = "Apollo";

const PLAN_REASON =
  "Apollo refused this for your key. Two things to check: the key must be a master key (or include this endpoint), and Apollo limits API search and email reveals to paid plans, or free accounts registered with a work email address.";

function headers(ctx: ProviderCtx) {
  return { "x-api-key": ctx.apiKey, "cache-control": "no-cache" };
}

function apolloMessage(r: HttpResult): string {
  const d = r.data ?? {};
  if (typeof d?.error_details?.message === "string") return d.error_details.message.slice(0, 200);
  return mcpMessage(r).slice(0, 200);
}

/** Why Apollo refused, in the words that fit how the account is connected. */
function planReason(ctx: ProviderCtx, r?: HttpResult): string {
  if (!ctx.mcp) return PLAN_REASON;
  const said = r ? apolloMessage(r) : "";
  return `Apollo does not allow this on your Apollo plan${said ? ` (Apollo says: "${said}")` : ""}. Apollo reserves search through apps for paid plans.`;
}

/** The same request through the sign-in (MCP tool) or the key (REST endpoint). */
async function send(ctx: ProviderCtx, path: string, tool: string, params: Record<string, unknown>): Promise<HttpResult> {
  if (ctx.mcp) return callTool(ctx, "apollo", NAME, [tool], params);
  const query: Record<string, string | number | boolean | Array<string | number>> = {};
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    query[Array.isArray(v) ? `${k}[]` : k] = v as never;
  }
  return request("apollo", ctx.fetch, `${BASE}${path}`, { method: "POST", headers: headers(ctx), query });
}

/** Map an Apollo failure to an error the pipeline understands. */
function fail(ctx: ProviderCtx, r: HttpResult, what: string): never {
  const msg = apolloMessage(r);
  if (r.status === 401) {
    throw new ProviderError("apollo", "auth", ctx.mcp ? "Apollo did not accept the saved sign-in. Sign in to Apollo again." : "Apollo rejected the API key. Check it in Settings.", { status: 401 });
  }
  if (r.status === 403) throw new ProviderError("apollo", "plan", `${what}: ${planReason(ctx, r)}`, { status: 403 });
  if (r.status === 402) throw new ProviderError("apollo", "credits", "Apollo says this account is out of credits.", { status: 402 });
  if (r.status === 429) throw rateLimited("apollo", NAME, r);
  if (r.status === 422 || r.status === 400) {
    if (/insufficient credits|out of credits|credit/i.test(msg)) {
      throw new ProviderError("apollo", "credits", `Apollo could not complete the request: ${msg}`, { status: r.status });
    }
    throw new ProviderError("apollo", "bad_request", `Apollo did not accept the request (${what}): ${msg || r.status}`, { status: r.status });
  }
  throw new ProviderError("apollo", "server", `Apollo returned an error (${r.status}) for ${what}. ${msg}`.trim(), { status: r.status });
}

type ApolloPerson = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function mapPerson(p: ApolloPerson): PersonHit {
  const org = p.organization ?? {};
  const location = [p.city, p.state, p.country].filter(Boolean).join(", ") || null;
  return {
    providerPersonId: p.id ?? null,
    firstName: p.first_name ?? null,
    lastName: p.last_name ?? null,
    lastNameObfuscated: p.last_name ? null : (p.last_name_obfuscated ?? null),
    fullName: p.name ?? ([p.first_name, p.last_name].filter(Boolean).join(" ") || null),
    title: p.title ?? p.headline ?? null,
    linkedinUrl: p.linkedin_url ?? null,
    location,
    city: p.city ?? null,
    state: p.state ?? null,
    country: normalizeCountry(p.country),
    companyName: org.name ?? p.organization_name ?? null,
    hasEmail: typeof p.has_email === "boolean" ? p.has_email : null,
  };
}

const TYPE_FILTERS: Record<string, { min?: number; max?: number; tags: string[] }> = {
  startup: { min: 5, max: 500, tags: [] },
  big_tech: { min: 10_001, tags: ["software", "internet", "information technology"] },
  bank: { min: 1000, tags: ["banking", "financial services", "investment banking"] },
  consulting: { min: 200, tags: ["management consulting", "consulting"] },
  enterprise: { min: 5000, tags: [] },
};

export const apollo: ProviderAdapter = {
  meta: {
    id: "apollo",
    label: "Apollo.io",
    keyLabel: "API key",
    keyHelp: "Choose Create new key and switch on \"Set as master key\", so the key can search people, reveal emails and show your credit balance. Then copy it.",
    connectUrl: "https://developer.apollo.io/#/keys",
    docsUrl: "https://docs.apollo.io/reference/people-api-search",
    role: "Company search, people search (free of credits) and email reveal (1 credit each).",
    finds: "Recruiters and their work emails",
    freePlan: "Free credits, but search through apps needs a paid plan",
    mcp: { url: "https://mcp.apollo.io/mcp", signIn: true },
    optional: false,
    capabilities: ["companies", "people", "email"],
    creditUnit: "credits",
    maxCost: { companyPage: 1, peopleSearch: () => 0, email: 1 },
    companyPageSize: 100,
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    const who = ctx.mcp ? "Sign-in" : "Key";
    // 1. Is the key valid at all? (health check, free). A sign-in is checked by the calls below.
    if (!ctx.mcp) {
      const health = await request("apollo", ctx.fetch, `${BASE}/v1/auth/health`, { headers: headers(ctx), retries: 1 });
      if (health.status === 401 || health.data?.is_logged_in === false) {
        return { ok: false, message: "Apollo rejected this API key." };
      }
    }

    // 2. Can it search people? (free of credits)
    const probe = await send(ctx, "/api/v1/mixed_people/api_search", "apollo_mixed_people_api_search", { person_titles: ["recruiter"], per_page: 1, page: 1 });
    if (probe.status === 401) return { ok: false, message: ctx.mcp ? "Apollo did not accept the sign-in. Sign in again." : "Apollo rejected this API key." };
    const searchOk = probe.status === 200;
    const blocked = probe.status === 403;
    const reason = planReason(ctx, probe);

    // 3. Credit balance (master keys only; always available after a sign-in)
    const credits = await apollo.getCredits(ctx).catch(() => null);

    const capabilities: ConnectionInfo["capabilities"] = {
      people: searchOk ? { ok: true } : { ok: false, reason: blocked ? reason : `Apollo answered ${probe.status} to a test search.` },
      // Enrichment and company search cost credits to try, so they are not probed. Apollo
      // applies the same plan rule to them as to search.
      email: searchOk ? { ok: true } : { ok: false, reason: blocked ? reason : "Not tested." },
      companies: searchOk ? { ok: true } : { ok: false, reason: blocked ? reason : "Not tested." },
    };
    if (probe.status === 429) {
      return { ok: true, message: `${who} accepted, but Apollo is rate-limiting requests right now. Try the test again in a minute.`, credits, capabilities };
    }
    return {
      ok: true,
      message: searchOk
        ? "Connected. People search and email reveal are available."
        : blocked
          ? `${ctx.mcp ? "Signed in, but Apollo blocks people search for this account." : "Key accepted, but people search is blocked."} ${reason} Runs will skip Apollo and use your other sources.`
          : `${who} accepted, but the test search returned ${probe.status}.`,
      credits,
      capabilities,
    };
  },

  async getCredits(ctx): Promise<CreditInfo | null> {
    const r = await send(ctx, "/api/v1/usage_stats/credit_usage_stats", "apollo_usage_stats_credit_usage_stats", {});
    if (r.status === 403) {
      return { remaining: null, unit: "credits", note: "Apollo only shows credit balances to master API keys." };
    }
    if (r.status !== 200) return null;
    const lead = r.data?.credit_usage_stats?.lead_credit;
    if (!lead) return { remaining: null, unit: "credits", note: "Apollo did not report an email-credit balance." };
    return {
      remaining: typeof lead.left_over === "number" ? lead.left_over : null,
      unit: "credits",
      detail: { used: lead.consumed ?? null, limit: lead.limit ?? null, cycle_ends: r.data?.current_credit_cycle?.end_date ?? null },
    };
  },

  async searchCompanies(ctx, q: CompanyQuery) {
    const preset = q.type ? TYPE_FILTERS[q.type] : undefined;
    const min = q.headcountMin ?? preset?.min ?? null;
    const max = q.headcountMax ?? preset?.max ?? null;
    const tags = [...new Set([...q.industries.map((s) => s.toLowerCase()), ...(q.industries.length ? [] : (preset?.tags ?? []))])];
    const r = await send(ctx, "/api/v1/mixed_companies/search", "apollo_mixed_companies_search", {
      organization_num_employees_ranges: min !== null || max !== null ? [`${min ?? 1},${max ?? 1_000_000}`] : [],
      organization_locations: q.hqCountries,
      q_organization_keyword_tags: tags,
      page: q.page,
      per_page: Math.min(100, Math.max(1, q.limit)),
    });
    if (r.status !== 200) fail(ctx, r, "company search");
    const orgs: ApolloPerson[] = [...(r.data?.organizations ?? []), ...(r.data?.accounts ?? [])];
    const companies = orgs
      .map((o) => ({
        name: String(o.name ?? "").trim(),
        domain: normalizeDomain(o.primary_domain ?? o.website_url ?? o.domain),
        hqCountry: normalizeCountry(o.country ?? o.organization_country ?? (q.hqCountries.length === 1 ? q.hqCountries[0] : null)),
        headcount: typeof o.estimated_num_employees === "number" ? o.estimated_num_employees : null,
        industry: o.industry ?? null,
        companyType: null,
      }))
      .filter((c) => c.name);
    const pg = r.data?.pagination ?? {};
    return { companies, creditsUsed: 1, hasMore: Number(pg.page ?? q.page) < Number(pg.total_pages ?? 0) };
  },

  async searchPeople(ctx, q: PeopleQuery) {
    // Apollo treats several locations as "any of these", so only the most specific level is sent.
    const locations = q.cities.length ? q.cities : q.states.length ? q.states : q.countries;
    const r = await send(ctx, "/api/v1/mixed_people/api_search", "apollo_mixed_people_api_search", {
      q_organization_domains_list: [q.company.domain],
      person_titles: q.titles,
      include_similar_titles: true,
      person_locations: locations,
      page: 1,
      per_page: Math.min(100, Math.max(1, q.limit)),
    });
    if (r.status !== 200) fail(ctx, r, "people search");
    const people = ((r.data?.people ?? []) as ApolloPerson[]).map((p) => ({ ...mapPerson(p), companyName: p.organization?.name ?? q.company.name }));
    return { people, creditsUsed: 0, total: typeof r.data?.total_entries === "number" ? r.data.total_entries : null };
  },

  canFindEmail(p: EmailLookup) {
    return Boolean(p.providerPersonId || p.linkedinUrl || (p.firstName && p.lastName && p.companyDomain));
  },

  async findEmail(ctx, p: EmailLookup): Promise<EmailResult> {
    const query: Record<string, string | boolean> = { reveal_personal_emails: false, reveal_phone_number: false };
    if (p.providerPersonId) query.id = p.providerPersonId;
    else if (p.linkedinUrl) query.linkedin_url = p.linkedinUrl;
    else {
      query.first_name = p.firstName ?? "";
      query.last_name = p.lastName ?? "";
      query.domain = p.companyDomain;
      if (p.companyName) query.organization_name = p.companyName;
    }
    const r = await send(ctx, "/api/v1/people/match", "apollo_people_match", query);
    if (r.status === 404) return { email: null, creditsUsed: 0, reason: "No record for this person." };
    if (r.status !== 200) fail(ctx, r, "email reveal");
    const person: ApolloPerson | null = r.data?.person ?? null;
    if (!person) return { email: null, creditsUsed: 0, reason: "No record for this person." };

    // Apollo bills a credit when it returns a person. Trust its own number when it sends one.
    const spent = r.data?.mcp_credits?.spent?.credits;
    const creditsUsed =
      headerNumber(r.headers, "x-credits-consumed") ?? (typeof r.data?.credits_consumed === "number" ? r.data.credits_consumed : typeof spent === "number" ? spent : 1);
    const hit = mapPerson(person);
    const email: string | null = typeof person.email === "string" && person.email.includes("@") ? person.email : null;
    const status = String(person.email_status ?? "").toLowerCase() || null;
    if (!email || /not_unlocked|email_not_unlocked/.test(email)) {
      return {
        email: null,
        person: hit,
        creditsUsed,
        reason: email ? "Has an address, but this plan did not unlock it." : "No work email on file.",
      };
    }
    return {
      email,
      providerStatus: status,
      inferred: status === "extrapolated" || status === "guessed",
      person: hit,
      creditsUsed,
    };
  },
};
