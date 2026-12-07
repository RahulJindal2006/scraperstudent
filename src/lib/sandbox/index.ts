/**
 * A local stand-in for the Apollo and Hunter APIs, used in demo mode and by the tests.
 *
 * It answers the same URLs with the same response shapes the real services document
 * (including Apollo's obfuscated surnames, plan errors and per-call credit costs), so the
 * real adapters and the whole pipeline run unchanged against it. The data is invented:
 * see ./data.ts.
 *
 * Demo keys:  demo-apollo, demo-apollo-free (search blocked by plan), demo-apollo-low (30 credits),
 *             demo-hunter, demo-hunter-free (25 credits).
 */
import { demoData, type DemoCompany, type DemoPerson } from "./data";
import { MCP_HOSTS, resetMcpSandbox, sandboxMcp } from "./mcp";

type Account = { limit: number; used: number };
type State = { accounts: Map<string, Account>; calls: Array<{ host: string; path: string; key: string }> };

const g = globalThis as unknown as { __scraperstudentSandbox?: State };
const state: State = (g.__scraperstudentSandbox ??= { accounts: new Map(), calls: [] });

const LIMITS: Record<string, number> = {
  "demo-apollo": 10_000,
  "demo-apollo-free": 100,
  "demo-apollo-low": 30,
  "demo-hunter": 5000,
  "demo-hunter-free": 25,
};

function account(key: string): Account {
  let a = state.accounts.get(key);
  if (!a) {
    a = { limit: LIMITS[key] ?? 1000, used: 0 };
    state.accounts.set(key, a);
  }
  return a;
}

/** Tests: forget all usage and recorded calls. */
export function resetSandbox(): void {
  state.accounts.clear();
  state.calls.length = 0;
  resetMcpSandbox();
}

/** Tests: every call made so far, e.g. to prove no email lookup was made for a skipped person. */
export function sandboxCalls(): ReadonlyArray<{ host: string; path: string; key: string }> {
  return state.calls;
}

export function sandboxCreditsUsed(key: string): number {
  return account(key).used;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

const validKey = (key: string | null) => Boolean(key && key.startsWith("demo"));

function obfuscate(last: string): string {
  return last.length <= 3 ? `${last[0]}***` : `${last.slice(0, 2)}***${last.slice(-1)}`;
}

const STOP = new Set(["of", "and", "the", "senior", "manager", "lead", "head", "program", "partner"]);
const stem = (w: string) => w.replace(/^recruit\w*$/, "recruit").replace(/s$/, "");
const tokens = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter((w) => w && !STOP.has(w)).map(stem);

function titleMatches(title: string, wanted: string[]): boolean {
  if (!wanted.length) return true;
  const have = new Set(tokens(title));
  return wanted.some((w) => tokens(w).some((t) => have.has(t)));
}

function locationMatches(p: DemoPerson, wanted: string[]): boolean {
  if (!wanted.length) return true;
  const hay = [p.city, p.state, p.country].map((s) => s.toLowerCase());
  return wanted.some((w) => {
    const parts = w.toLowerCase().split(",").map((x) => x.trim()).filter(Boolean);
    return parts.every((part) => hay.includes(part) || (part === "us" && p.country === "United States") || (part === "usa" && p.country === "United States"));
  });
}

function apolloPersonFull(p: DemoPerson, c: DemoCompany) {
  return {
    id: p.id,
    first_name: p.first,
    last_name: p.last,
    name: `${p.first} ${p.last}`,
    linkedin_url: p.linkedin,
    title: p.title,
    headline: `${p.title} at ${c.name}`,
    email: p.apolloEmail,
    email_status: p.apolloEmail ? p.apolloStatus : "unavailable",
    city: p.city,
    state: p.state,
    country: p.country,
    organization: { id: c.id, name: c.name, primary_domain: c.domain, website_url: `https://${c.domain}`, estimated_num_employees: c.headcount, industry: c.industry, country: c.country },
  };
}

async function apollo(url: URL, init: RequestInit | undefined): Promise<Response> {
  const key = new Headers(init?.headers).get("x-api-key");
  const { companies, people } = demoData();
  const q = url.searchParams;

  if (url.pathname === "/v1/auth/health") return json(200, { healthy: true, is_logged_in: validKey(key) });
  if (!validKey(key)) return json(401, { error_details: { code: "AUTH.AUTHENTICATION.API_KEY_INVALID", message: "Invalid access credentials." } });
  const acct = account(key!);

  if (url.pathname === "/api/v1/usage_stats/credit_usage_stats") {
    return json(200, {
      credit_usage_stats: { lead_credit: { limit: acct.limit, consumed: acct.used, left_over: Math.max(0, acct.limit - acct.used) } },
      current_credit_cycle: { start_date: "2026-12-01T00:00:00Z", end_date: "2026-12-31T23:59:59Z" },
    });
  }

  const planBlocked = key === "demo-apollo-free";
  const denied = () =>
    json(403, { error: `${url.pathname.slice(1)} is not accessible with this api_key`, error_code: "API_INACCESSIBLE", error_details: { code: "AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED", message: "This endpoint is only available to Apollo users on paid plans." } });

  if (url.pathname === "/api/v1/mixed_people/api_search") {
    if (planBlocked) return denied();
    const domains = q.getAll("q_organization_domains_list[]");
    const titles = q.getAll("person_titles[]");
    const locations = q.getAll("person_locations[]");
    const perPage = Math.min(100, Number(q.get("per_page") ?? 10));
    const orgIds = new Map(companies.filter((c) => !domains.length || domains.includes(c.domain)).map((c) => [c.id, c]));
    const hits = people.filter((p) => orgIds.has(p.companyId) && titleMatches(p.title, titles) && locationMatches(p, locations));
    return json(200, {
      total_entries: hits.length,
      people: hits.slice(0, perPage).map((p) => ({
        id: p.id,
        first_name: p.first,
        last_name_obfuscated: obfuscate(p.last),
        title: p.title,
        last_refreshed_at: "2026-11-20T00:00:00.000Z",
        has_email: Boolean(p.apolloEmail),
        has_city: true,
        has_state: true,
        has_country: true,
        organization: { name: orgIds.get(p.companyId)!.name, has_industry: true, has_employee_count: true },
      })),
    });
  }

  if (url.pathname === "/api/v1/people/match") {
    if (planBlocked) return denied();
    if (acct.used + 1 > acct.limit) return json(422, { error: "You have insufficient credits to complete this request." });
    const id = q.get("id");
    const li = q.get("linkedin_url");
    const first = (q.get("first_name") ?? "").toLowerCase();
    const last = (q.get("last_name") ?? "").toLowerCase();
    const domain = q.get("domain");
    const p = people.find((x) => {
      if (id) return x.id === id;
      if (li) return x.linkedin.toLowerCase() === li.toLowerCase();
      const c = companies.find((cc) => cc.id === x.companyId)!;
      return x.first.toLowerCase() === first && x.last.toLowerCase() === last && c.domain === domain;
    });
    if (!p) return json(200, { person: null });
    acct.used += 1;
    return json(200, { person: apolloPersonFull(p, companies.find((c) => c.id === p.companyId)!) });
  }

  if (url.pathname === "/api/v1/mixed_companies/search") {
    if (planBlocked) return denied();
    if (acct.used + 1 > acct.limit) return json(422, { error: "You have insufficient credits to complete this request." });
    acct.used += 1;
    const ranges = q.getAll("organization_num_employees_ranges[]").map((r) => r.split(",").map(Number));
    const locs = q.getAll("organization_locations[]").map((s) => s.toLowerCase());
    const tags = q.getAll("q_organization_keyword_tags[]").map((s) => s.toLowerCase());
    const page = Number(q.get("page") ?? 1);
    const perPage = Math.min(100, Number(q.get("per_page") ?? 25));
    const hits = companies.filter(
      (c) =>
        (!ranges.length || ranges.some(([lo, hi]) => c.headcount >= lo && c.headcount <= hi)) &&
        (!locs.length || locs.includes(c.country.toLowerCase())) &&
        (!tags.length || tags.some((t) => c.tags.includes(t))),
    );
    const slice = hits.slice((page - 1) * perPage, page * perPage);
    return json(200, {
      pagination: { page, per_page: perPage, total_entries: hits.length, total_pages: Math.ceil(hits.length / perPage) },
      accounts: [],
      organizations: slice.map((c) => ({ id: c.id, name: c.name, website_url: `https://www.${c.domain}`, primary_domain: c.domain, estimated_num_employees: c.headcount, industry: c.industry, country: c.country })),
    });
  }

  return json(404, { error: "sandbox: unknown Apollo endpoint" });
}

async function hunter(url: URL, init: RequestInit | undefined): Promise<Response> {
  const key = new Headers(init?.headers).get("x-api-key") ?? url.searchParams.get("api_key");
  const { companies, people } = demoData();
  const q = url.searchParams;
  if (!validKey(key)) return json(401, { errors: [{ id: "authentication_failed", code: 401, details: "No user found for the API key supplied" }] });
  const acct = account(key!);
  const free = key === "demo-hunter-free";
  const quota = () => json(429, { errors: [{ id: "too_many_requests", code: 429, details: "You have reached your usage limit. Upgrade your plan if necessary." }] });

  if (url.pathname === "/v2/account") {
    return json(200, {
      data: {
        first_name: "Demo",
        last_name: "User",
        email: "demo@scraperstudent.example",
        plan_name: free ? "Free" : "Starter",
        plan_level: free ? 0 : 1,
        reset_date: "2026-12-31",
        requests: { credits: { used: acct.used, available: acct.limit, remaining: Math.max(0, acct.limit - acct.used) } },
      },
    });
  }

  if (url.pathname === "/v2/discover") {
    const body = JSON.parse(String(init?.body ?? "{}"));
    const text = String(body.query ?? "").toLowerCase();
    const type: DemoCompany["type"] | null = /startup/.test(text) ? "startup" : /large technology|big tech/.test(text) ? "big_tech" : /bank|financial/.test(text) ? "bank" : /consult/.test(text) ? "consulting" : null;
    const wantCa = /canada/.test(text);
    const wantUs = /united states|\bus\b|usa/.test(text);
    const hits = companies.filter((c) => (!type || c.type === type) && ((!wantCa && !wantUs) || (wantCa && c.country === "Canada") || (wantUs && c.country === "United States")));
    return json(200, {
      data: hits.slice(0, 100).map((c) => ({ domain: c.domain, organization: c.name, emails_count: { personal: 12, generic: 3, total: 15 } })),
      meta: { results: hits.length, limit: 100, offset: 0, params: { query: body.query } },
    });
  }

  if (url.pathname === "/v2/domain-search") {
    const limit = Number(q.get("limit") ?? 10);
    const offset = Number(q.get("offset") ?? 0);
    if (free && limit + offset > 10) return json(400, { errors: [{ id: "pagination_error", code: 400, details: "You're limited to the first 10 email addresses on the free plan." }] });
    const c = companies.find((x) => x.domain === q.get("domain"));
    if (!c) return json(200, { data: { domain: q.get("domain"), organization: null, emails: [] }, meta: { results: 0, limit, offset } });
    const hr = people.filter((p) => p.companyId === c.id && p.hunterListed && p.hunterEmail && !p.hunterInferred);
    const emails = hr.slice(offset, offset + limit);
    const cost = emails.length ? Math.ceil(emails.length / 10) : 0;
    if (acct.used + cost > acct.limit) return quota();
    acct.used += cost;
    return json(
      200,
      {
        data: {
          domain: c.domain,
          organization: c.name,
          pattern: "{first}.{last}",
          accept_all: c.catchAll,
          emails: emails.map((p) => ({
            value: p.hunterEmail,
            type: "personal",
            confidence: 92,
            first_name: p.first,
            last_name: p.last,
            position: p.title,
            seniority: "senior",
            department: "hr",
            linkedin: p.linkedin,
            verification: { date: "2026-11-01", status: p.verify === "unknown" ? null : p.verify },
            sources: [{ domain: c.domain, uri: `https://${c.domain}/team`, extracted_on: "2026-09-01" }],
          })),
        },
        meta: { results: hr.length, limit, offset },
      },
      { "x-credits-used": String(cost) },
    );
  }

  if (url.pathname === "/v2/email-finder") {
    const c = companies.find((x) => x.domain === q.get("domain"));
    const first = (q.get("first_name") ?? "").toLowerCase();
    const last = (q.get("last_name") ?? "").toLowerCase();
    const p = c ? people.find((x) => x.companyId === c.id && x.first.toLowerCase() === first && x.last.toLowerCase() === last) : undefined;
    if (!p || !p.hunterEmail) return json(200, { data: { first_name: q.get("first_name"), last_name: q.get("last_name"), email: null, score: null, domain: q.get("domain"), sources: [], verification: { date: null, status: null } } });
    if (acct.used + 1 > acct.limit) return quota();
    acct.used += 1;
    return json(200, {
      data: {
        first_name: p.first,
        last_name: p.last,
        email: p.hunterEmail,
        score: p.hunterInferred ? 71 : 94,
        domain: c!.domain,
        accept_all: c!.catchAll,
        position: p.title,
        linkedin_url: p.linkedin,
        provenance: p.hunterInferred ? "inferred" : "found",
        sources: p.hunterInferred ? [] : [{ domain: c!.domain, uri: `https://${c!.domain}/team`, extracted_on: "2026-09-01" }],
        verification: { date: null, status: null },
      },
    });
  }

  if (url.pathname === "/v2/email-verifier") {
    const email = (q.get("email") ?? "").toLowerCase();
    if (acct.used + 0.5 > acct.limit) return quota();
    acct.used += 0.5;
    const p = people.find((x) => x.apolloEmail === email || x.hunterEmail === email);
    const status = p ? p.verify : "invalid";
    return json(200, { data: { status, result: status === "valid" ? "deliverable" : status === "invalid" ? "undeliverable" : "risky", score: status === "valid" ? 96 : 40, email, accept_all: status === "accept_all" } });
  }

  return json(404, { errors: [{ id: "not_found", code: 404, details: "sandbox: unknown Hunter endpoint" }] });
}

/** Demo mode answers a little slowly on purpose, so the progress screen can be watched. Tests set it to 0. */
function latencyMs(): number {
  const n = Number(process.env.DEMO_LATENCY_MS);
  if (Number.isFinite(n) && n >= 0 && process.env.DEMO_LATENCY_MS !== undefined && process.env.DEMO_LATENCY_MS !== "") return n;
  return process.env.VITEST ? 0 : 45;
}

export async function sandboxFetch(input: string, init?: RequestInit): Promise<Response> {
  const wait = latencyMs();
  if (wait) await new Promise((r) => setTimeout(r, wait));
  const url = new URL(input);
  const h = new Headers(init?.headers);
  const key = h.get("x-api-key") ?? h.get("x-key") ?? (h.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (MCP_HOSTS.has(url.hostname)) {
    // The MCP stand-ins forward Apollo and Hunter tools to the REST stand-ins below.
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
    if (body?.method === "tools/call") state.calls.push({ host: url.hostname, path: `tool:${body.params?.name}`, key });
    return sandboxMcp(url, init, (u, i) => sandboxFetch(u, i));
  }
  state.calls.push({ host: url.hostname, path: url.pathname + url.search, key });
  if (url.hostname === "api.apollo.io") return apollo(url, init);
  if (url.hostname === "api.hunter.io") return hunter(url, init);
  return json(503, { error: `Demo mode has no stand-in for ${url.hostname}. Only Apollo, Hunter, Clay and Prospeo are simulated.` });
}
