/**
 * Hunter.io — official API v2 (https://hunter.io/api-documentation).
 *
 *  - Account        GET  /v2/account          free
 *  - Discover       POST /v2/discover         free (company search from a plain-English query)
 *  - Domain Search  GET  /v2/domain-search    1 credit per 1-10 emails returned
 *  - Email Finder   GET  /v2/email-finder     1 credit when an email is found
 *  - Email Verifier GET  /v2/email-verifier   0.5 credit
 *
 * Hunter answers 403 when its rate limit is hit and 429 when the plan's quota is used up.
 * The free plan caps Domain Search at 10 results, so this adapter never asks for more.
 */
import { normalizeDomain } from "../normalize";
import { headerNumber, rateLimited, request, type HttpResult } from "./http";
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
  type VerifyResult,
  type VerifyStatus,
} from "./types";

const BASE = "https://api.hunter.io/v2";
const NAME = "Hunter";

function headers(ctx: ProviderCtx) {
  return { "x-api-key": ctx.apiKey };
}

function hunterMessage(r: HttpResult): string {
  const first = r.data?.errors?.[0];
  return String(first?.details ?? first?.id ?? r.text ?? "").slice(0, 200);
}

function fail(r: HttpResult, what: string): never {
  const msg = hunterMessage(r);
  if (r.status === 401) throw new ProviderError("hunter", "auth", "Hunter rejected the API key. Check it in Settings.", { status: 401 });
  if (r.status === 403) throw rateLimited("hunter", NAME, r);
  if (r.status === 429) {
    throw new ProviderError("hunter", "credits", "Hunter says this plan's monthly quota is used up.", { status: 429 });
  }
  if (r.status === 400 && /pagination/i.test(JSON.stringify(r.data ?? ""))) {
    throw new ProviderError("hunter", "plan", "Hunter's free plan only returns the first 10 results per domain.", { status: 400 });
  }
  if (r.status === 400 || r.status === 422) {
    throw new ProviderError("hunter", "bad_request", `Hunter did not accept the request (${what}): ${msg || r.status}`, { status: r.status });
  }
  throw new ProviderError("hunter", "server", `Hunter returned an error (${r.status}) for ${what}. ${msg}`.trim(), { status: r.status });
}

function describeHeadcount(min: number | null, max: number | null): string {
  if (min !== null && max !== null) return ` with ${min} to ${max} employees`;
  if (min !== null) return ` with more than ${min} employees`;
  if (max !== null) return ` with fewer than ${max} employees`;
  return "";
}

/** Hunter's Discover endpoint takes a plain-English description of the companies wanted. */
export function discoverQuery(q: CompanyQuery): string {
  const industry = q.industries.length ? `${q.industries.join(" or ")} ` : "";
  const kind =
    q.type === "startup"
      ? "startups"
      : q.type === "big_tech"
        ? "large technology companies"
        : q.type === "bank"
          ? "banks and financial institutions"
          : q.type === "consulting"
            ? "consulting firms"
            : q.type === "enterprise"
              ? "large enterprises"
              : "companies";
  const where = q.hqCountries.length ? ` headquartered in ${q.hqCountries.join(" or ")}` : "";
  const funding = q.fundingStages.length ? ` at ${q.fundingStages.join(" or ")} stage` : "";
  const size = describeHeadcount(q.headcountMin, q.headcountMax);
  return `${industry}${kind}${where}${funding}${size}`.replace(/\s+/g, " ").trim();
}

export const hunter: ProviderAdapter = {
  meta: {
    id: "hunter",
    label: "Hunter.io",
    keyLabel: "API key",
    keyHelp: "Your API key is shown on that page. Copy it. The free plan includes one.",
    connectUrl: "https://hunter.io/api-keys",
    docsUrl: "https://hunter.io/api-documentation",
    role: "Cheap email finder and the default email verifier. Also finds companies (free) and people by domain.",
    optional: false,
    capabilities: ["companies", "people", "email", "verify"],
    creditUnit: "credits",
    maxCost: { companyPage: 0, peopleSearch: (limit) => Math.ceil(Math.min(limit, 10) / 10), email: 1, verify: 0.5 },
    companyPageSize: 100,
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    const r = await request("hunter", ctx.fetch, `${BASE}/account`, { headers: headers(ctx), retries: 1 });
    if (r.status === 401) return { ok: false, message: "Hunter rejected this API key." };
    if (r.status !== 200) return { ok: false, message: `Hunter answered ${r.status}. ${hunterMessage(r)}`.trim() };
    const d = r.data?.data ?? {};
    const credits = readCredits(d);
    const free = /free/i.test(String(d.plan_name ?? ""));
    return {
      ok: true,
      plan: d.plan_name ?? null,
      message: free
        ? "Connected. On the free plan Hunter returns at most 10 people per company."
        : "Connected.",
      credits,
      capabilities: { companies: { ok: true }, people: { ok: true }, email: { ok: true }, verify: { ok: true } },
    };
  },

  async getCredits(ctx): Promise<CreditInfo | null> {
    const r = await request("hunter", ctx.fetch, `${BASE}/account`, { headers: headers(ctx), retries: 1 });
    if (r.status !== 200) return null;
    return readCredits(r.data?.data ?? {});
  },

  async searchCompanies(ctx, q: CompanyQuery) {
    const limit = Math.min(100, Math.max(1, q.limit));
    const r = await request("hunter", ctx.fetch, `${BASE}/discover`, {
      method: "POST",
      headers: headers(ctx),
      body: { query: discoverQuery(q) },
    });
    if (r.status !== 200) fail(r, "company search");
    const rows: Array<Record<string, unknown>> = r.data?.data ?? [];
    const companies = rows
      .map((c) => ({
        name: String(c.organization ?? c.domain ?? "").trim(),
        domain: normalizeDomain(String(c.domain ?? "")),
        // Discover does not return the HQ country. It is only known when exactly one was asked for.
        hqCountry: q.hqCountries.length === 1 ? q.hqCountries[0] : null,
        headcount: null,
        industry: null,
        companyType: null,
      }))
      .filter((c) => c.name && c.domain)
      .slice(0, limit);
    // Paging past the first response needs a paid Hunter plan, so one page is all we ask for.
    return { companies, creditsUsed: 0, hasMore: false };
  },

  async searchPeople(ctx, q: PeopleQuery) {
    const limit = Math.min(10, Math.max(1, q.limit));
    const r = await request("hunter", ctx.fetch, `${BASE}/domain-search`, {
      headers: headers(ctx),
      query: { domain: q.company.domain, type: "personal", department: "hr", limit },
    });
    if (r.status !== 200) fail(r, "domain search");
    const d = r.data?.data ?? {};
    const acceptAll = Boolean(d.accept_all);
    const emails: Array<Record<string, any>> = d.emails ?? []; // eslint-disable-line @typescript-eslint/no-explicit-any
    const people: PersonHit[] = emails
      .filter((e) => e.first_name && e.last_name && e.value)
      .map((e) => ({
        firstName: e.first_name,
        lastName: e.last_name,
        fullName: `${e.first_name} ${e.last_name}`,
        title: e.position ?? null,
        linkedinUrl: e.linkedin ?? null,
        companyName: d.organization ?? q.company.name,
        email: e.value,
        emailStatus: e.verification?.status ?? (acceptAll ? "accept_all" : null),
        emailInferred: false,
        hasEmail: true,
      }));
    const used = headerNumber(r.headers, "x-credits-used") ?? (emails.length ? Math.ceil(emails.length / 10) : 0);
    return { people, creditsUsed: used, total: r.data?.meta?.results ?? null };
  },

  canFindEmail(p: EmailLookup) {
    return Boolean(p.firstName && p.lastName && p.companyDomain);
  },

  async findEmail(ctx, p: EmailLookup): Promise<EmailResult> {
    const r = await request("hunter", ctx.fetch, `${BASE}/email-finder`, {
      headers: headers(ctx),
      query: { domain: p.companyDomain, first_name: p.firstName ?? "", last_name: p.lastName ?? "" },
      timeoutMs: 30_000,
    });
    if (r.status === 404) return { email: null, creditsUsed: 0, reason: "No address found for this name." };
    if (r.status === 451) return { email: null, creditsUsed: 0, reason: "The owner asked for this address not to be shared." };
    if (r.status !== 200) fail(r, "email finder");
    const d = r.data?.data ?? {};
    if (!d.email) return { email: null, creditsUsed: 0, reason: "No address found for this name." };
    const sources: unknown[] = Array.isArray(d.sources) ? d.sources : [];
    const inferred = d.provenance ? d.provenance === "inferred" : sources.length === 0;
    return {
      email: d.email,
      providerStatus: d.verification?.status ?? null,
      inferred,
      person: { linkedinUrl: d.linkedin_url ?? null, title: d.position ?? null },
      creditsUsed: headerNumber(r.headers, "x-credits-used") ?? 1,
    };
  },

  async verifyEmail(ctx, email: string): Promise<VerifyResult> {
    // 202 means "still checking": Hunter asks callers to poll the same URL (counted once).
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await request("hunter", ctx.fetch, `${BASE}/email-verifier`, {
        headers: headers(ctx),
        query: { email },
        timeoutMs: 30_000,
      });
      if (r.status === 202) {
        await new Promise((res) => setTimeout(res, 1500));
        continue;
      }
      if (r.status === 222) return { status: "unknown", creditsUsed: 0 };
      if (r.status === 451) return { status: "unknown", creditsUsed: 0 };
      if (r.status !== 200) fail(r, "email verifier");
      const d = r.data?.data ?? {};
      const raw = String(d.status ?? "unknown").toLowerCase();
      const status: VerifyStatus = (["valid", "invalid", "accept_all", "webmail", "disposable", "unknown"] as const).includes(raw as never)
        ? (raw as VerifyStatus)
        : "unknown";
      return { status, score: typeof d.score === "number" ? d.score : null, creditsUsed: headerNumber(r.headers, "x-credits-used") ?? 0.5 };
    }
    return { status: "pending", creditsUsed: 0 };
  },
};

function readCredits(d: Record<string, any>): CreditInfo { // eslint-disable-line @typescript-eslint/no-explicit-any
  const left = (x: { used?: number; available?: number; remaining?: number } | undefined): number | null => {
    if (!x) return null;
    if (typeof x.remaining === "number") return x.remaining;
    if (typeof x.available === "number") return Math.max(0, x.available - (x.used ?? 0));
    return null;
  };
  const req = d.requests ?? {};
  const pool = left(req.credits);
  const searches = left(req.searches);
  const verifications = left(req.verifications);
  return {
    // Newer accounts have one shared credit pool; older ones have separate search and verification pools.
    remaining: pool ?? searches,
    unit: "credits",
    detail: {
      searches_left: pool === null ? searches : null,
      verifications_left: pool === null ? verifications : null,
      resets: d.reset_date ?? null,
    },
  };
}
