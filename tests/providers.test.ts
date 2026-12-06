import { describe, expect, test } from "vitest";
import { estimateRun, type ProviderSnapshot } from "@/lib/estimate";
import { parseRequest } from "@/lib/plan/parse";
import { apollo } from "@/lib/providers/apollo";
import { discoverQuery, hunter } from "@/lib/providers/hunter";
import { pdl } from "@/lib/providers/pdl";
import { pickWorkEmail, signalhire } from "@/lib/providers/signalhire";
import { ProviderError, type FetchLike, type ProviderCtx } from "@/lib/providers/types";
import { sandboxFetch } from "@/lib/sandbox";
import { EXAMPLE } from "./helpers";

type Call = { url: URL; method: string; headers: Headers; body: unknown };

/** A fetch that records each request and answers from a queue of canned responses. */
function stub(...responses: Array<{ status?: number; body?: unknown; headers?: Record<string, string> }>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url: new URL(url), method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) : null });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)] ?? {};
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200, headers: r.headers });
  };
  return { calls, ctx: { apiKey: "KEY-123", fetch } satisfies ProviderCtx };
}

const kind = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e instanceof ProviderError ? e : null;
  }
  return null;
};

describe("Apollo adapter", () => {
  test("people search: free endpoint, documented parameters, obfuscated surnames kept as such", async () => {
    const { calls, ctx } = stub({
      body: { total_entries: 2, people: [{ id: "p1", first_name: "Ana", last_name_obfuscated: "Hu***n", title: "University Recruiter", has_email: true, organization: { name: "Acme" } }] },
    });
    const res = await apollo.searchPeople!(ctx, { company: { name: "Acme", domain: "acme.com" }, titles: ["university recruiter", "campus recruiter"], countries: ["United States", "Canada"], states: [], cities: ["Toronto"], limit: 16 });
    const c = calls[0];
    expect(c.method).toBe("POST");
    expect(c.url.origin + c.url.pathname).toBe("https://api.apollo.io/api/v1/mixed_people/api_search");
    expect(c.headers.get("x-api-key")).toBe("KEY-123");
    expect(c.url.searchParams.getAll("q_organization_domains_list[]")).toEqual(["acme.com"]);
    expect(c.url.searchParams.getAll("person_titles[]")).toEqual(["university recruiter", "campus recruiter"]);
    expect(c.url.searchParams.getAll("person_locations[]")).toEqual(["Toronto"]); // the most specific level only
    expect(c.url.searchParams.get("include_similar_titles")).toBe("true");
    expect(c.url.searchParams.get("per_page")).toBe("16");
    expect(c.url.toString()).not.toContain("KEY-123"); // the key travels in a header, never in the URL
    expect(res.creditsUsed).toBe(0);
    expect(res.people[0]).toMatchObject({ providerPersonId: "p1", firstName: "Ana", lastName: null, lastNameObfuscated: "Hu***n", hasEmail: true, linkedinUrl: null });
  });

  test("email reveal: by id, work email only, one credit when a person comes back", async () => {
    const { calls, ctx } = stub({
      body: { person: { id: "p1", first_name: "Ana", last_name: "Huffman", linkedin_url: "http://www.linkedin.com/in/ana-huffman", title: "University Recruiter", email: "ana.huffman@acme.com", email_status: "verified", city: "Austin", state: "Texas", country: "United States", organization: { name: "Acme" } } },
    });
    const res = await apollo.findEmail!(ctx, { providerPersonId: "p1", companyDomain: "acme.com" });
    expect(calls[0].url.pathname).toBe("/api/v1/people/match");
    expect(calls[0].url.searchParams.get("id")).toBe("p1");
    expect(calls[0].url.searchParams.get("reveal_personal_emails")).toBe("false");
    expect(calls[0].url.searchParams.get("reveal_phone_number")).toBe("false");
    expect(res).toMatchObject({ email: "ana.huffman@acme.com", providerStatus: "verified", inferred: false, creditsUsed: 1 });
    expect(res.person).toMatchObject({ lastName: "Huffman", country: "United States", linkedinUrl: "http://www.linkedin.com/in/ana-huffman" });
  });

  test("email reveal: nothing found costs nothing; a locked address is not passed off as an email", async () => {
    expect(await apollo.findEmail!(stub({ body: { person: null } }).ctx, { providerPersonId: "p9", companyDomain: "acme.com" })).toMatchObject({ email: null, creditsUsed: 0 });
    const locked = await apollo.findEmail!(stub({ body: { person: { id: "p1", first_name: "A", last_name: "B", email: "email_not_unlocked@domain.com" } } }).ctx, { providerPersonId: "p1", companyDomain: "acme.com" });
    expect(locked.email).toBeNull();
    expect(locked.reason).toContain("did not unlock");
    const guessed = await apollo.findEmail!(stub({ body: { person: { id: "p1", first_name: "A", last_name: "B", email: "a.b@acme.com", email_status: "extrapolated" } } }).ctx, { providerPersonId: "p1", companyDomain: "acme.com" });
    expect(guessed.inferred).toBe(true);
  });

  test("a plan restriction becomes a plain-English reason, not a crash", async () => {
    const e = await kind(apollo.searchPeople!(stub({ status: 403, body: { error: "api/v1/mixed_people/api_search is not accessible with this api_key", error_code: "API_INACCESSIBLE" } }).ctx, { company: { name: "A", domain: "a.com" }, titles: ["recruiter"], countries: [], states: [], cities: [], limit: 5 }));
    expect(e).toMatchObject({ kind: "plan", permanent: true });
    expect(e!.message).toMatch(/must be a master key .* paid plans, or free accounts registered with a work email/);
    expect(await kind(apollo.findEmail!(stub({ status: 401, body: {} }).ctx, { providerPersonId: "p", companyDomain: "a.com" }))).toMatchObject({ kind: "auth" });
    expect(await kind(apollo.findEmail!(stub({ status: 422, body: { error: "You have insufficient credits" } }).ctx, { providerPersonId: "p", companyDomain: "a.com" }))).toMatchObject({ kind: "credits" });
  });

  test("rate limits are retried with backoff, then reported with the wait Apollo asked for", async () => {
    const { calls, ctx } = stub({ status: 429, headers: { "retry-after": "0" } }, { status: 429, headers: { "retry-after": "0" } }, { status: 429, headers: { "retry-after": "120" } });
    const e = await kind(apollo.findEmail!(ctx, { providerPersonId: "p", companyDomain: "a.com" }));
    expect(calls).toHaveLength(3);
    expect(e).toMatchObject({ kind: "rate_limit", permanent: false, retryAfterMs: 120_000 });
  });

  test("test connection explains a blocked plan (sandbox key that mimics a free account)", async () => {
    const info = await apollo.testConnection({ apiKey: "demo-apollo-free", fetch: sandboxFetch });
    expect(info.ok).toBe(true);
    expect(info.capabilities?.people).toMatchObject({ ok: false });
    expect(info.message).toMatch(/people search is blocked/);
    expect((await apollo.testConnection({ apiKey: "wrong", fetch: sandboxFetch })).ok).toBe(false);
    const good = await apollo.testConnection({ apiKey: "demo-apollo", fetch: sandboxFetch });
    expect(good.capabilities?.people).toEqual({ ok: true });
    expect(good.credits?.remaining).toBe(10_000);
  });
});

describe("Hunter adapter", () => {
  test("account: both the single credit pool and the older split pools", async () => {
    const single = await hunter.testConnection(stub({ body: { data: { plan_name: "Starter", requests: { credits: { used: 550, available: 10000, remaining: 9450 }, searches: { used: 1, available: 2 }, verifications: { used: 1, available: 2 } } } } }).ctx);
    expect(single).toMatchObject({ ok: true, plan: "Starter" });
    expect(single.credits?.remaining).toBe(9450);
    const split = await hunter.getCredits(stub({ body: { data: { plan_name: "Free", requests: { searches: { used: 5, available: 25 }, verifications: { used: 10, available: 50 } } } } }).ctx);
    expect(split).toMatchObject({ remaining: 20, detail: { searches_left: 20, verifications_left: 40 } });
  });

  test("domain search: HR department, never more than 10 (free-plan ceiling), emails come with the search", async () => {
    const { calls, ctx } = stub({
      headers: { "x-credits-used": "1" },
      body: { data: { organization: "Acme", accept_all: false, emails: [{ value: "jane.doe@acme.com", first_name: "Jane", last_name: "Doe", position: "Campus Recruiter", linkedin: "https://www.linkedin.com/in/jane-doe", verification: { status: "valid" }, sources: [{}] }, { value: "careers@acme.com", first_name: null, last_name: null }] }, meta: { results: 2 } },
    });
    const res = await hunter.searchPeople!(ctx, { company: { name: "Acme", domain: "acme.com" }, titles: [], countries: [], states: [], cities: [], limit: 50 });
    expect(calls[0].url.pathname).toBe("/v2/domain-search");
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({ domain: "acme.com", type: "personal", department: "hr", limit: "10" });
    expect(calls[0].headers.get("x-api-key")).toBe("KEY-123");
    expect(res.creditsUsed).toBe(1);
    expect(res.people).toHaveLength(1);
    expect(res.people[0]).toMatchObject({ email: "jane.doe@acme.com", emailStatus: "valid", title: "Campus Recruiter" });
  });

  test("email finder: marks pattern-derived addresses as inferred", async () => {
    const found = await hunter.findEmail!(stub({ body: { data: { email: "j.doe@acme.com", score: 70, sources: [], verification: { status: null } } } }).ctx, { firstName: "Jane", lastName: "Doe", companyDomain: "acme.com" });
    expect(found).toMatchObject({ email: "j.doe@acme.com", inferred: true, creditsUsed: 1 });
    const seen = await hunter.findEmail!(stub({ body: { data: { email: "j.doe@acme.com", provenance: "found", sources: [{}] } } }).ctx, { firstName: "Jane", lastName: "Doe", companyDomain: "acme.com" });
    expect(seen.inferred).toBe(false);
    expect(await hunter.findEmail!(stub({ body: { data: { email: null } } }).ctx, { firstName: "Jane", lastName: "Doe", companyDomain: "acme.com" })).toMatchObject({ email: null, creditsUsed: 0 });
    expect(hunter.canFindEmail!({ firstName: "Jane", lastName: null, companyDomain: "acme.com" })).toBe(false);
  });

  test("verifier: statuses, half a credit, and Hunter's two kinds of limit", async () => {
    expect(await hunter.verifyEmail!(stub({ body: { data: { status: "accept_all", score: 60 } } }).ctx, "a@acme.com")).toEqual({ status: "accept_all", score: 60, creditsUsed: 0.5 });
    expect(await kind(hunter.verifyEmail!(stub({ status: 429, body: { errors: [{ id: "too_many_requests" }] } }).ctx, "a@acme.com"))).toMatchObject({ kind: "credits" });
    expect(await kind(hunter.verifyEmail!(stub({ status: 403, body: {} }).ctx, "a@acme.com"))).toMatchObject({ kind: "rate_limit" });
  });

  test("discover: a plain-English query built from the plan's criteria", () => {
    expect(discoverQuery({ type: "startup", industries: ["artificial intelligence"], fundingStages: ["Series A"], headcountMin: null, headcountMax: 500, hqCountries: ["Canada"], limit: 20, page: 1 })).toBe(
      "artificial intelligence startups headquartered in Canada at Series A stage with fewer than 500 employees",
    );
  });
});

describe("SignalHire adapter", () => {
  test("needs a public callback address", async () => {
    const e = await kind(signalhire.submitEmailBatch!({ apiKey: "k", fetch: stub().ctx.fetch, callbackUrl: () => null }, [{ key: "https://www.linkedin.com/in/x", lookup: { companyDomain: "acme.com" } }], "tok"));
    expect(e).toMatchObject({ kind: "unsupported" });
    const { calls, ctx } = stub({ status: 201, body: { requestId: 1748 } });
    const out = await signalhire.submitEmailBatch!({ ...ctx, callbackUrl: (t) => `https://app.example.org/api/webhooks/signalhire?token=${t}` }, [{ key: "https://www.linkedin.com/in/x", lookup: { companyDomain: "acme.com" } }], "tok");
    expect(calls[0].url.toString()).toBe("https://www.signalhire.com/api/v1/candidate/search");
    expect(calls[0].headers.get("apikey")).toBe("KEY-123");
    expect(calls[0].body).toEqual({ items: ["https://www.linkedin.com/in/x"], callbackUrl: "https://app.example.org/api/webhooks/signalhire?token=tok" });
    expect(out).toEqual({ requestId: "1748", creditsReserved: 1 });
  });

  test("callback: keeps the work address at the company, never a personal one", () => {
    const candidate = { fullName: "Jane Doe", contacts: [{ type: "email", value: "jane@gmail.com", subType: "personal", rating: "100" }, { type: "email", value: "Jane.Doe@acme.com", subType: "work", rating: "90" }, { type: "email", value: "jane@oldjob.com", subType: "work", rating: "95" }, { type: "phone", value: "+1" }] };
    expect(pickWorkEmail(candidate, "acme.com")).toBe("jane.doe@acme.com");
    expect(pickWorkEmail({ contacts: [{ type: "email", value: "jane@gmail.com", subType: "personal" }] }, "acme.com")).toBeNull();
    const parsed = signalhire.parseCallback!([{ item: "li-1", status: "success", candidate }, { item: "li-2", status: "failed" }, { item: "li-3", status: "credits_are_over" }], () => "acme.com");
    expect(parsed[0]).toMatchObject({ item: "li-1", result: { email: "jane.doe@acme.com", creditsUsed: 1 } });
    expect(parsed[1].result).toMatchObject({ email: null, creditsUsed: 0 });
    expect(parsed[2].result.reason).toMatch(/ran out of credits/i);
  });
});

test("People Data Labs: a true/false in place of the address is not an email", async () => {
  const res = await pdl.searchPeople!(stub({ body: { status: 200, total: 1, data: [{ id: "x", full_name: "jane doe", first_name: "jane", last_name: "doe", job_title: "campus recruiter", work_email: true, linkedin_url: "linkedin.com/in/jane-doe", location_country: "canada" }] } }).ctx, { company: { name: "Acme", domain: "acme.com" }, titles: ["campus recruiter"], countries: ["Canada"], states: [], cities: [], limit: 4 });
  expect(res.creditsUsed).toBe(1);
  expect(res.people[0]).toMatchObject({ fullName: "Jane Doe", email: null, hasEmail: true, country: "Canada", linkedinUrl: "https://www.linkedin.com/in/jane-doe" });
  expect((await pdl.searchPeople!(stub({ status: 404, body: {} }).ctx, { company: { name: "Acme", domain: "acme.com" }, titles: ["x"], countries: [], states: [], cities: [], limit: 4 })).people).toEqual([]);
});

describe("cost check", () => {
  const snap = (id: "apollo" | "hunter", remaining: number | null, extra: Partial<ProviderSnapshot> = {}): ProviderSnapshot => ({ id, connected: true, capabilityStatus: null, credits: remaining === null ? null : { remaining, unit: "credits" }, ...extra });

  test("the example request with Apollo then Hunter", async () => {
    const { plan } = await parseRequest(EXAMPLE, null, { sourceOrder: ["apollo", "hunter"], verifyEmails: true, skipContactedCompanies: false });
    const est = estimateRun(plan, [snap("apollo", 10_000), snap("hunter", 5000)], { hasAi: false, h1bLoaded: true });
    expect(est.blockers).toEqual([]);
    const by = Object.fromEntries(est.lines.map((l) => [`${l.provider}:${l.action}`, l]));
    expect(by["apollo:company_search"]).toMatchObject({ expected: 4, max: 4 }); // 2 company types x 2 countries, 1 credit a page
    expect(by["apollo:people_search"]).toMatchObject({ expected: 0, max: 0 }); // free
    expect(by["apollo:email"]).toMatchObject({ expected: 200, max: 260 });
    expect(by["hunter:people_search"]).toMatchObject({ max: 75 }); // 1 credit per company, only as a fallback
    expect(by["hunter:email"]).toMatchObject({ expected: 30, max: 260 });
    expect(by["hunter:verify"]).toMatchObject({ expected: 100, max: 130 });
    const apolloTotal = est.providers.find((p) => p.provider === "apollo")!;
    expect(apolloTotal).toMatchObject({ expected: 204, max: 264, available: 10_000, suggestedCap: 264, warning: null });
  });

  test("credits on hand limit the suggested cap and raise a warning", async () => {
    const { plan } = await parseRequest(EXAMPLE, null, { sourceOrder: ["apollo", "hunter"], verifyEmails: true, skipContactedCompanies: false });
    const est = estimateRun(plan, [snap("apollo", 50), snap("hunter", 25)], { hasAi: false, h1bLoaded: false });
    const a = est.providers.find((p) => p.provider === "apollo")!;
    expect(a.suggestedCap).toBe(50);
    expect(a.warning).toMatch(/You have 50 credits left on Apollo.io; this plan expects about 204/);
    expect(est.warnings.join(" ")).toMatch(/H-1B dataset is not loaded/);
  });

  test("nothing can start without a usable source", async () => {
    const { plan } = await parseRequest(EXAMPLE, null, { sourceOrder: [], verifyEmails: true, skipContactedCompanies: false });
    expect(estimateRun(plan, [], { hasAi: false, h1bLoaded: true }).blockers[0]).toMatch(/No data source is connected/);
    const blockedPlan = { ...plan, sources: { ...plan.sources, order: ["apollo" as const] } };
    const est = estimateRun(blockedPlan, [snap("apollo", 100, { capabilityStatus: { people: { ok: false, reason: "plan" }, companies: { ok: false }, email: { ok: false } } })], { hasAi: false, h1bLoaded: true });
    expect(est.blockers.join(" ")).toMatch(/can search for companies|can search for recruiters/);
  });
});
