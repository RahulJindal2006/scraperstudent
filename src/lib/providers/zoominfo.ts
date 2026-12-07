/**
 * ZoomInfo — official Enterprise API (https://api-docs.zoominfo.com). Off unless a key is added.
 *
 *  - POST /authenticate     username + password -> JWT, valid about an hour
 *  - POST /search/contact   no credits
 *  - POST /enrich/contact   1 credit the first time a contact is enriched
 *
 * NOT TESTED against a live ZoomInfo account: it was written from ZoomInfo's public
 * documentation, and ZoomInfo also has a newer OAuth API with a different request shape.
 * Treat it as experimental until "Test connection" passes with your own credentials.
 */
import { normalizeCountry } from "../normalize";
import { rateLimited, request, type HttpResult } from "./http";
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

const BASE = "https://api.zoominfo.com";
const NAME = "ZoomInfo";

const tokens = new Map<string, { jwt: string; expires: number }>();

function fail(r: HttpResult, what: string): never {
  if (r.status === 401) throw new ProviderError("zoominfo", "auth", "ZoomInfo rejected the credentials. Check them in Settings.", { status: 401 });
  if (r.status === 403) throw new ProviderError("zoominfo", "plan", `ZoomInfo does not allow ${what} on this account.`, { status: 403 });
  if (r.status === 429) throw rateLimited("zoominfo", NAME, r);
  if (r.status === 400) throw new ProviderError("zoominfo", "bad_request", `ZoomInfo did not accept the request (${what}): ${String(r.text).slice(0, 160)}`, { status: 400 });
  throw new ProviderError("zoominfo", "server", `ZoomInfo returned an error (${r.status}) for ${what}.`, { status: r.status });
}

async function jwt(ctx: ProviderCtx): Promise<string> {
  const cached = tokens.get(ctx.apiKey);
  if (cached && cached.expires > Date.now()) return cached.jwt;
  const sep = ctx.apiKey.indexOf(":");
  if (sep < 1) {
    throw new ProviderError("zoominfo", "auth", "Enter ZoomInfo credentials as username:password (the API user's login).");
  }
  const r = await request("zoominfo", ctx.fetch, `${BASE}/authenticate`, {
    method: "POST",
    body: { username: ctx.apiKey.slice(0, sep), password: ctx.apiKey.slice(sep + 1) },
    retries: 1,
  });
  if (r.status !== 200 || !r.data?.jwt) fail(r.status === 200 ? { ...r, status: 401 } : r, "sign-in");
  tokens.set(ctx.apiKey, { jwt: r.data.jwt, expires: Date.now() + 50 * 60_000 });
  return r.data.jwt;
}

async function authed(ctx: ProviderCtx) {
  return { authorization: `Bearer ${await jwt(ctx)}` };
}

function mapContact(c: Record<string, any>): PersonHit { // eslint-disable-line @typescript-eslint/no-explicit-any
  const li = Array.isArray(c.externalUrls) ? c.externalUrls.find((u: Record<string, string>) => /linkedin/i.test(u?.type ?? u?.url ?? "")) : null;
  return {
    providerPersonId: c.id !== undefined ? String(c.id) : null,
    firstName: c.firstName ?? null,
    lastName: c.lastName ?? null,
    fullName: [c.firstName, c.lastName].filter(Boolean).join(" ") || null,
    title: c.jobTitle ?? null,
    linkedinUrl: li?.url ?? null,
    city: c.city ?? null,
    state: c.state ?? null,
    country: normalizeCountry(c.country),
    location: [c.city, c.state, c.country].filter(Boolean).join(", ") || null,
    companyName: c.company?.name ?? c.companyName ?? null,
    hasEmail: typeof c.hasEmail === "boolean" ? c.hasEmail : null,
  };
}

export const zoominfo: ProviderAdapter = {
  meta: {
    id: "zoominfo",
    label: "ZoomInfo",
    keyLabel: "username:password",
    keyHelp: "ZoomInfo's API has no key: it signs in with an API user's name and password, so that is what goes here, written as username:password. Needs a ZoomInfo plan with API access.",
    docsUrl: "https://api-docs.zoominfo.com/",
    role: "Optional people search and email lookup. Built from ZoomInfo's docs and not yet tested against a live account.",
    finds: "People, work emails and phone numbers",
    freePlan: "Paid plans only",
    optional: true,
    experimental: true,
    capabilities: ["people", "email"],
    creditUnit: "credits",
    maxCost: { peopleSearch: () => 0, email: 1 },
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    try {
      await jwt(ctx);
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : "ZoomInfo sign-in failed." };
    }
    return {
      ok: true,
      message: "Signed in. This adapter is experimental: run a small search first and check the results.",
      credits: { remaining: null, unit: "credits", note: "ZoomInfo's API does not report the balance here." },
      capabilities: { people: { ok: true }, email: { ok: true } },
    };
  },

  async getCredits(): Promise<CreditInfo | null> {
    return { remaining: null, unit: "credits", note: "ZoomInfo's API does not report the balance here." };
  },

  async searchPeople(ctx, q: PeopleQuery) {
    const r = await request("zoominfo", ctx.fetch, `${BASE}/search/contact`, {
      method: "POST",
      headers: await authed(ctx),
      body: {
        companyWebsite: q.company.domain,
        jobTitle: q.titles.join(" OR "),
        ...(q.countries.length ? { country: q.countries.join(",") } : {}),
        rpp: Math.min(100, Math.max(1, q.limit)),
        page: 1,
      },
    });
    if (r.status !== 200) fail(r, "people search");
    const rows: Array<Record<string, unknown>> = r.data?.data ?? [];
    return {
      people: rows.map((c) => ({ ...mapContact(c), companyName: (c.company as { name?: string } | undefined)?.name ?? q.company.name })),
      creditsUsed: 0,
      total: typeof r.data?.totalResults === "number" ? r.data.totalResults : null,
    };
  },

  canFindEmail(p: EmailLookup) {
    return Boolean(p.providerPersonId || (p.firstName && p.lastName && p.companyDomain));
  },

  async findEmail(ctx, p: EmailLookup): Promise<EmailResult> {
    const match = p.providerPersonId
      ? { personId: p.providerPersonId }
      : { firstName: p.firstName, lastName: p.lastName, companyWebsite: p.companyDomain };
    const r = await request("zoominfo", ctx.fetch, `${BASE}/enrich/contact`, {
      method: "POST",
      headers: await authed(ctx),
      body: {
        matchPersonInput: [match],
        outputFields: ["id", "firstName", "lastName", "email", "jobTitle", "externalUrls", "city", "state", "country", "companyName"],
      },
    });
    if (r.status !== 200) fail(r, "email lookup");
    const result = r.data?.data?.result?.[0];
    const row = result?.data?.[0];
    if (!row) return { email: null, creditsUsed: 0, reason: "No record for this person." };
    const hit = mapContact(row);
    const email = typeof row.email === "string" && row.email.includes("@") ? row.email : null;
    return email
      ? { email, providerStatus: null, inferred: false, person: hit, creditsUsed: 1 }
      : { email: null, person: hit, creditsUsed: 1, reason: "No business email for this person." };
  },
};
