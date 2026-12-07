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
 *
 * After "Sign in with Hunter" the same calls go through Hunter's official MCP server
 * (https://mcp.hunter.io/mcp). Its tool and argument names are read from the server.
 */
import { normalizeDomain } from "../normalize";
import { headerNumber, rateLimited, request, type HttpResult } from "./http";
import { acceptsArg, callTool, findTool, mcpMessage } from "./mcp";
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
  if (first) return String(first.details ?? first.id ?? "").slice(0, 200);
  return mcpMessage(r).slice(0, 200);
}

/** Hunter's tools on its MCP server, under the names it has used. */
const TOOLS = {
  account: ["Get-Account-Details", "account_information", "get_account_information", "account"],
  discover: ["Find-Companies", "discover", "find_companies"],
  domainSearch: ["Domain-Search", "domain_search"],
  emailFinder: ["Email-Finder", "email_finder"],
  verifier: ["Email-Verifier", "email_verifier", "verify_email"],
};

/** The same request through the sign-in (MCP tool) or the key (REST endpoint). */
async function send(
  ctx: ProviderCtx,
  path: string,
  tool: string[],
  params: Record<string, string | number | Array<string>>,
  opts: { method?: "GET" | "POST"; timeoutMs?: number; retries?: number } = {},
): Promise<HttpResult> {
  if (ctx.mcp) return callTool(ctx, "hunter", NAME, tool, params);
  return request("hunter", ctx.fetch, `${BASE}${path}`, {
    method: opts.method ?? "GET",
    headers: headers(ctx),
    ...(opts.method === "POST" ? { body: params } : { query: params }),
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
  });
}

/** Hunter wraps answers in { data, meta }. An MCP tool may return either that or just the data. */
function body(ctx: ProviderCtx, r: HttpResult): Record<string, any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return r.data?.data ?? (ctx.mcp ? r.data : null) ?? {};
}

function fail(ctx: ProviderCtx, r: HttpResult, what: string): never {
  const msg = hunterMessage(r);
  if (r.status === 401) {
    throw new ProviderError("hunter", "auth", ctx.mcp ? "Hunter did not accept the saved sign-in. Sign in to Hunter again." : "Hunter rejected the API key. Check it in Settings.", { status: 401 });
  }
  // Over the REST API Hunter uses 403 for its rate limit; an MCP error that reads like a plan limit is a plan limit.
  if (r.status === 403 && ctx.mcp) throw new ProviderError("hunter", "plan", `Hunter does not allow ${what} on this plan. ${msg}`.trim(), { status: 403 });
  if (r.status === 402) throw new ProviderError("hunter", "credits", "Hunter says this plan's monthly credits are used up.", { status: 402 });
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
    finds: "Work emails, checks they are real, and finds companies",
    freePlan: "Free plan includes monthly credits",
    mcp: { url: "https://mcp.hunter.io/mcp", signIn: true },
    optional: false,
    capabilities: ["companies", "people", "email", "verify"],
    creditUnit: "credits",
    maxCost: { companyPage: 0, peopleSearch: (limit) => Math.ceil(Math.min(limit, 10) / 10), email: 1, verify: 0.5 },
    companyPageSize: 100,
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    if (ctx.mcp) {
      // A sign-in must at least offer the email finder; the account tool is optional.
      await findTool(ctx, "hunter", NAME, TOOLS.emailFinder);
      const hasAccount = await findTool(ctx, "hunter", NAME, TOOLS.account).then(() => true, () => false);
      if (!hasAccount) {
        return {
          ok: true,
          message: "Connected. Hunter did not report a credit balance.",
          capabilities: { companies: { ok: true }, people: { ok: true }, email: { ok: true }, verify: { ok: true } },
        };
      }
    }
    const r = await send(ctx, "/account", TOOLS.account, {}, { retries: 1 });
    if (r.status === 401) return { ok: false, message: ctx.mcp ? "Hunter did not accept the sign-in. Sign in again." : "Hunter rejected this API key." };
    if (r.status !== 200) return { ok: false, message: `Hunter answered ${r.status}. ${hunterMessage(r)}`.trim() };
    const d = body(ctx, r);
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
    const r = await send(ctx, "/account", TOOLS.account, {}, { retries: 1 });
    if (r.status !== 200) return null;
    return readCredits(body(ctx, r));
  },

  async searchCompanies(ctx, q: CompanyQuery) {
    const limit = Math.min(100, Math.max(1, q.limit));
    const r = await send(ctx, "/discover", TOOLS.discover, { query: discoverQuery(q) }, { method: "POST" });
    if (r.status !== 200) fail(ctx, r, "company search");
    const found = r.data?.data ?? (ctx.mcp ? r.data : null);
    const rows: Array<Record<string, unknown>> = Array.isArray(found) ? found : Array.isArray(found?.companies) ? found.companies : [];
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
    const r = await send(ctx, "/domain-search", TOOLS.domainSearch, { domain: q.company.domain, type: "personal", department: "hr", limit });
    if (r.status !== 200) fail(ctx, r, "domain search");
    const d = body(ctx, r);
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
    let params: Record<string, string> = { domain: p.companyDomain, first_name: p.firstName ?? "", last_name: p.lastName ?? "" };
    if (ctx.mcp) {
      // Some versions of Hunter's tool take one full name instead of first and last.
      const tool = await findTool(ctx, "hunter", NAME, TOOLS.emailFinder);
      if (!acceptsArg(tool, "first_name") && acceptsArg(tool, "full_name")) {
        params = { domain: p.companyDomain, full_name: `${p.firstName ?? ""} ${p.lastName ?? ""}`.trim() };
      }
    }
    const r = await send(ctx, "/email-finder", TOOLS.emailFinder, params, { timeoutMs: 30_000 });
    if (r.status === 404) return { email: null, creditsUsed: 0, reason: "No address found for this name." };
    if (r.status === 451) return { email: null, creditsUsed: 0, reason: "The owner asked for this address not to be shared." };
    if (r.status !== 200) fail(ctx, r, "email finder");
    const d = body(ctx, r);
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
      const r = await send(ctx, "/email-verifier", TOOLS.verifier, { email }, { timeoutMs: 30_000 });
      if (r.status === 202) {
        await new Promise((res) => setTimeout(res, 1500));
        continue;
      }
      if (r.status === 222) return { status: "unknown", creditsUsed: 0 };
      if (r.status === 451) return { status: "unknown", creditsUsed: 0 };
      if (r.status !== 200) fail(ctx, r, "email verifier");
      const d = body(ctx, r);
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
