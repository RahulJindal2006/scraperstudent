/**
 * Outscraper — official API (https://app.outscraper.com/api-docs). Optional source.
 *
 * Used only for shared recruiting inboxes (careers@, universityrecruiting@...) found on a
 * company's own website. Everything it returns is labelled "Generic inbox" and flagged.
 */
import { isRoleLocal, normalizeEmail, sameCompanyDomain } from "../normalize";
import { rateLimited, request, type HttpResult } from "./http";
import { ProviderError, type ConnectionInfo, type CreditInfo, type InboxResult, type ProviderAdapter, type ProviderCtx } from "./types";

const BASE = "https://api.app.outscraper.com";
const NAME = "Outscraper";

function headers(ctx: ProviderCtx) {
  return { "x-api-key": ctx.apiKey };
}

function fail(r: HttpResult, what: string): never {
  if (r.status === 401 || r.status === 403) throw new ProviderError("outscraper", "auth", "Outscraper rejected the API key. Check it in Settings.", { status: r.status });
  if (r.status === 402) throw new ProviderError("outscraper", "credits", "Outscraper says this account has no balance left.", { status: 402 });
  if (r.status === 429) throw rateLimited("outscraper", NAME, r);
  if (r.status === 422 || r.status === 400) throw new ProviderError("outscraper", "bad_request", `Outscraper did not accept the request (${what}).`, { status: r.status });
  throw new ProviderError("outscraper", "server", `Outscraper returned an error (${r.status}) for ${what}.`, { status: r.status });
}

const RECRUITING_INBOX = /(career|job|recruit|talent|campus|universit|student|intern|grad|hiring|people|^hr$|humanresources|staffing|resume|apply)/;

export const outscraper: ProviderAdapter = {
  meta: {
    id: "outscraper",
    label: "Outscraper",
    keyLabel: "API key",
    keyHelp: "Your API token is on the Profile page. Copy it.",
    connectUrl: "https://app.outscraper.com/profile",
    docsUrl: "https://app.outscraper.com/api-docs",
    role: "Optional. Finds shared recruiting inboxes on company websites. Always labelled as generic.",
    finds: "Shared recruiting inboxes (careers@, jobs@) on company websites",
    freePlan: "Free tier each month",
    optional: true,
    capabilities: ["inbox"],
    creditUnit: "domains",
    maxCost: { inbox: 1 },
  },

  async testConnection(ctx): Promise<ConnectionInfo> {
    const r = await request("outscraper", ctx.fetch, `${BASE}/profile/balance`, { headers: headers(ctx), retries: 1 });
    if (r.status === 401 || r.status === 403) return { ok: false, message: "Outscraper rejected this API key." };
    if (r.status !== 200) return { ok: false, message: `Outscraper answered ${r.status}.` };
    return {
      ok: true,
      message: "Connected. Outscraper bills per domain with contacts found, in dollars rather than credits.",
      credits: { remaining: null, unit: "domains", detail: { balance_usd: typeof r.data?.balance === "number" ? r.data.balance : null } },
      capabilities: { inbox: { ok: true } },
    };
  },

  async getCredits(ctx): Promise<CreditInfo | null> {
    const r = await request("outscraper", ctx.fetch, `${BASE}/profile/balance`, { headers: headers(ctx), retries: 1 });
    if (r.status !== 200) return null;
    return { remaining: null, unit: "domains", detail: { balance_usd: typeof r.data?.balance === "number" ? r.data.balance : null } };
  },

  async findInboxes(ctx, domain: string): Promise<InboxResult> {
    const r = await request("outscraper", ctx.fetch, `${BASE}/emails-and-contacts`, {
      headers: headers(ctx),
      query: { query: domain, async: "false" },
      timeoutMs: 45_000,
      retries: 1,
    });
    if (r.status !== 200) fail(r, "inbox lookup");
    const rows: Array<Record<string, any>> = Array.isArray(r.data?.data) ? r.data.data.flat() : []; // eslint-disable-line @typescript-eslint/no-explicit-any
    const seen = new Set<string>();
    const inboxes = [];
    for (const row of rows) {
      for (const e of Array.isArray(row?.emails) ? row.emails : []) {
        const email = normalizeEmail(typeof e === "string" ? e : e?.value);
        if (!email || seen.has(email)) continue;
        const [local, host] = email.split("@");
        if (!sameCompanyDomain(host, domain)) continue;
        // Named people are left to the people sources; only shared recruiting inboxes are kept.
        if (!isRoleLocal(local) || !RECRUITING_INBOX.test(local.replace(/[^a-z]/g, ""))) continue;
        seen.add(email);
        inboxes.push({ email, label: "Recruiting inbox" });
      }
    }
    return { inboxes, creditsUsed: rows.some((row) => Array.isArray(row?.emails) && row.emails.length) ? 1 : 0 };
  },
};
