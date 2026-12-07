/**
 * SignalHire — official API (https://docs.signalhire.com).
 *
 *  - Person API  POST /api/v1/candidate/search         up to 100 items per request. Results are
 *    POSTed later to a callback URL, so this source needs a public APP_URL.
 *  - Search API  POST /api/v1/candidate/searchByQuery  no credits, but a daily quota shared with
 *    the website and at most 3 searches at once.
 *  - Credits     GET  /api/v1/credits
 */
import { normalizeCountry, sameCompanyDomain, WEBMAIL_DOMAINS } from "../normalize";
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

const BASE = "https://www.signalhire.com/api/v1";
const NAME = "SignalHire";

function headers(ctx: ProviderCtx) {
  return { apikey: ctx.apiKey };
}

function fail(r: HttpResult, what: string): never {
  if (r.status === 401) throw new ProviderError("signalhire", "auth", "SignalHire rejected the API key. Check it in Settings.", { status: 401 });
  if (r.status === 402) {
    throw new ProviderError("signalhire", "credits", `SignalHire says the ${what === "people search" ? "daily search quota" : "credit balance"} is used up.`, { status: 402 });
  }
  if (r.status === 403) {
    throw new ProviderError("signalhire", "plan", `SignalHire does not allow ${what} with this key. The Search API has to be enabled by SignalHire support.`, { status: 403 });
  }
  if (r.status === 429) throw rateLimited("signalhire", NAME, r);
  if (r.status === 422 || r.status === 400) {
    throw new ProviderError("signalhire", "bad_request", `SignalHire did not accept the request (${what}): ${String(r.text).slice(0, 160)}`, { status: r.status });
  }
  throw new ProviderError("signalhire", "server", `SignalHire returned an error (${r.status}) for ${what}.`, { status: r.status });
}

const quote = (s: string) => (/\s/.test(s) ? `(${s.split(/\s+/).join(" AND ")})` : s);

type Candidate = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Pick a work address from a SignalHire candidate. Personal addresses are never kept. */
export function pickWorkEmail(candidate: Candidate, companyDomain: string | null): string | null {
  const contacts: Array<Record<string, unknown>> = Array.isArray(candidate?.contacts) ? candidate.contacts : [];
  const emails = contacts
    .filter((c) => String(c.type ?? "").toLowerCase() === "email" && typeof c.value === "string")
    .map((c) => ({ value: String(c.value).toLowerCase(), subType: String(c.subType ?? "").toLowerCase(), rating: Number(c.rating ?? 0) }))
    .filter((c) => !WEBMAIL_DOMAINS.has(c.value.slice(c.value.lastIndexOf("@") + 1)));
  const atCompany = emails.filter((c) => companyDomain && sameCompanyDomain(c.value.slice(c.value.lastIndexOf("@") + 1), companyDomain));
  const pool = atCompany.length ? atCompany : emails.filter((c) => c.subType === "work");
  pool.sort((a, b) => b.rating - a.rating);
  return pool[0]?.value ?? null;
}

function candidateToHit(c: Candidate): PersonHit {
  const current = (Array.isArray(c.experience) ? c.experience : []).find((e: Candidate) => e?.current) ?? c.experience?.[0] ?? {};
  const li = (Array.isArray(c.social) ? c.social : []).find((s: Candidate) => /linkedin|^li$/i.test(String(s?.type ?? "")) || /linkedin\.com/i.test(String(s?.link ?? "")));
  const location = typeof c.location === "string" ? c.location : (c.locations?.[0]?.name ?? null);
  const parts = String(location ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  return {
    providerPersonId: c.uid ?? null,
    fullName: c.fullName ?? null,
    title: current.position ?? current.title ?? c.headLine ?? null,
    companyName: current.company ?? null,
    linkedinUrl: li?.link ?? null,
    location,
    country: parts.length ? normalizeCountry(parts[parts.length - 1]) : null,
  };
}

export const signalhire: ProviderAdapter = {
  meta: {
    id: "signalhire",
    label: "SignalHire",
    keyLabel: "API key",
    keyHelp: "After signing in, open Integrations & API and copy your API key. Email lookups answer through a callback, so APP_URL must be a public address.",
    connectUrl: "https://www.signalhire.com/",
    docsUrl: "https://docs.signalhire.com/overview",
    role: "Email lookup from a LinkedIn URL (1 credit per person found). People search if SignalHire has enabled the Search API for you.",
    finds: "Emails and phone numbers from LinkedIn profiles",
    freePlan: "Free account comes with trial credits",
    optional: true,
    capabilities: ["people", "email"],
    creditUnit: "credits",
    maxCost: { peopleSearch: () => 0, email: 1 },
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    const r = await request("signalhire", ctx.fetch, `${BASE}/credits`, { headers: headers(ctx), retries: 1 });
    if (r.status === 401 || r.status === 403) return { ok: false, message: "SignalHire rejected this API key." };
    if (r.status !== 200) return { ok: false, message: `SignalHire answered ${r.status}.` };
    const hasCallback = Boolean(ctx.callbackUrl?.("test"));
    return {
      ok: true,
      message: hasCallback
        ? "Connected. People search also needs the Search API, which SignalHire support enables on request."
        : "Connected, but email lookups need a public APP_URL for SignalHire's callback. Until that is set, runs will skip SignalHire.",
      credits: { remaining: typeof r.data?.credits === "number" ? r.data.credits : null, unit: "credits" },
      capabilities: {
        email: hasCallback ? { ok: true } : { ok: false, reason: "SignalHire sends results to a callback URL. Set APP_URL to this app's public address." },
        people: { ok: true },
      },
    };
  },

  async getCredits(ctx): Promise<CreditInfo | null> {
    const r = await request("signalhire", ctx.fetch, `${BASE}/credits`, { headers: headers(ctx), retries: 1 });
    if (r.status !== 200) return null;
    return { remaining: typeof r.data?.credits === "number" ? r.data.credits : null, unit: "credits" };
  },

  async searchPeople(ctx, q: PeopleQuery) {
    const location = q.cities.length ? q.cities : q.states.length ? q.states : q.countries;
    const r = await request("signalhire", ctx.fetch, `${BASE}/candidate/searchByQuery`, {
      method: "POST",
      headers: headers(ctx),
      body: {
        currentTitle: q.titles.map(quote).join(" OR "),
        currentCompany: quote(q.company.name),
        ...(location.length ? { location } : {}),
        size: Math.min(100, Math.max(1, q.limit)),
      },
    });
    if (r.status !== 200) fail(r, "people search");
    const profiles: Candidate[] = r.data?.profiles ?? [];
    const people = profiles.map((p) => {
      const hit = candidateToHit(p);
      return { ...hit, companyName: hit.companyName ?? q.company.name, hasEmail: null };
    });
    return { people, creditsUsed: 0, total: typeof r.data?.total === "number" ? r.data.total : null };
  },

  canFindEmail(p: EmailLookup) {
    return Boolean(p.linkedinUrl || p.providerPersonId);
  },

  async submitEmailBatch(ctx, items, token) {
    const callbackUrl = ctx.callbackUrl?.(token) ?? null;
    if (!callbackUrl) {
      throw new ProviderError("signalhire", "unsupported", "SignalHire sends results to a callback URL, and this app has no public address. Set APP_URL to use SignalHire.");
    }
    const r = await request("signalhire", ctx.fetch, `${BASE}/candidate/search`, {
      method: "POST",
      headers: headers(ctx),
      body: { items: items.slice(0, 100).map((i) => i.key), callbackUrl },
    });
    if (r.status !== 201 && r.status !== 200) fail(r, "email lookup");
    const requestId = r.data?.requestId ?? headerNumber(r.headers, "request-id");
    return { requestId: requestId === null || requestId === undefined ? null : String(requestId), creditsReserved: Math.min(items.length, 100) };
  },

  parseCallback(payload: unknown, domainOf: (item: string) => string | null) {
    const rows: Candidate[] = Array.isArray(payload) ? payload : [];
    return rows.map((row) => {
      const status = String(row?.status ?? "failed");
      const candidate: Candidate | null = row?.candidate ?? null;
      if (status !== "success" || !candidate) {
        const reason =
          status === "credits_are_over"
            ? "Ran out of credits."
            : status === "timeout_exceeded"
              ? "Timed out looking this person up."
              : "No profile found for this person.";
        return { item: String(row?.item ?? ""), status, result: { email: null, creditsUsed: 0, reason } satisfies EmailResult };
      }
      const hit = candidateToHit(candidate);
      return {
        item: String(row.item ?? ""),
        status,
        result: { email: pickWorkEmail(candidate, domainOf(String(row.item ?? ""))), providerStatus: null, inferred: false, person: hit, creditsUsed: 1, reason: "No work email for this person." } satisfies EmailResult,
      };
    });
  },
};
