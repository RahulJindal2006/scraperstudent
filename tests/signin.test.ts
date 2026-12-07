/**
 * "Sign in with ..." (OAuth 2.1 + PKCE + Dynamic Client Registration against a provider's
 * MCP server), the MCP client, and the four sign-in adapters. A fake provider stands in for
 * the real sign-in server and MCP server; nothing leaves the test.
 */
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { DEV_USER, ensureUser, forgetKnownUsers } from "@/lib/auth";
import { getDb, resetDbForTests } from "@/lib/db";
import { mcpClient, parseToolJson, type McpCaller, type McpTool } from "@/lib/mcp/client";
import { beginSignIn, finishSignIn, signInToken, type SignIn } from "@/lib/mcp/oauth";
import { ADAPTERS, setProviderFetch } from "@/lib/providers";
import { apollo } from "@/lib/providers/apollo";
import { clay, clayQuery } from "@/lib/providers/clay";
import { hunter } from "@/lib/providers/hunter";
import { getProviderCtx, listProviders, saveKey, testProvider, withNewSources } from "@/lib/providers/keys";
import { prospeo } from "@/lib/providers/prospeo";
import { ProviderError, type ProviderCtx } from "@/lib/providers/types";
import { resetSandbox } from "@/lib/sandbox";
import { OTHER_USER } from "./helpers";

const ORIGIN = "https://scraperstudent.test";

// ---------------------------------------------------------------------------------------
// A fake provider: protected-resource metadata, sign-in server, and an MCP server.
// ---------------------------------------------------------------------------------------

type Fake = {
  fetch: (url: string | URL, init?: RequestInit) => Promise<Response>;
  registered: Array<Record<string, unknown>>;
  tokenCalls: Array<Record<string, string>>;
  valid: Set<string>;
  sse: boolean;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function fakeProvider(): Fake {
  const challenges = new Map<string, string>(); // code -> code_challenge
  let tokens = 0;
  const fake: Fake = {
    registered: [],
    tokenCalls: [],
    valid: new Set(),
    sse: false,
    calls: [],
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const where = `${url.origin}${url.pathname}`;
      if (where === "https://api.clay.com/.well-known/oauth-protected-resource/v3/mcp") {
        return json(200, { resource: "https://api.clay.com/v3/mcp", authorization_servers: ["https://auth.test"], scopes_supported: ["mcp"] });
      }
      if (where === "https://auth.test/.well-known/oauth-authorization-server") {
        return json(200, {
          issuer: "https://auth.test",
          authorization_endpoint: "https://auth.test/authorize",
          token_endpoint: "https://auth.test/token",
          registration_endpoint: "https://auth.test/register",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      if (where === "https://auth.test/register") {
        const body = JSON.parse(String(init?.body));
        fake.registered.push(body);
        return json(201, { ...body, client_id: `client-${fake.registered.length}`, client_id_issued_at: 1 });
      }
      if (where === "https://auth.test/token") {
        const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
        fake.tokenCalls.push(form);
        if (form.grant_type === "authorization_code") {
          const challenge = challenges.get(form.code);
          const expected = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
          if (!challenge || challenge !== expected) return json(400, { error: "invalid_grant", error_description: "PKCE check failed" });
        } else if (form.grant_type === "refresh_token") {
          if (!form.refresh_token?.startsWith("refresh-")) return json(400, { error: "invalid_grant" });
        }
        tokens += 1;
        const access = `access-${tokens}`;
        fake.valid.add(access);
        return json(200, { access_token: access, token_type: "Bearer", expires_in: 3600, refresh_token: `refresh-${tokens}` });
      }
      if (where === "https://api.clay.com/v3/mcp") {
        const auth = new Headers(init?.headers).get("authorization") ?? "";
        if (!fake.valid.has(auth.replace(/^Bearer /, ""))) return json(401, { error: "invalid_token" });
        const msg = JSON.parse(String(init?.body));
        if (msg.method === "initialize") return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { "mcp-session-id": "s-1" });
        if (msg.id === undefined) return new Response(null, { status: 202 });
        if (new Headers(init?.headers).get("mcp-session-id") !== "s-1") return json(400, { error: "missing session" });
        let result: unknown;
        if (msg.method === "tools/list") {
          result = { tools: [{ name: "get-current-workspace", inputSchema: { type: "object", properties: {} } }, { name: "search-contacts", inputSchema: { type: "object", properties: { companyIdentifiers: {}, companyTenure: {}, dslQuery: {} } } }] };
        } else {
          fake.calls.push({ name: msg.params.name, args: msg.params.arguments });
          const body =
            msg.params.name === "get-current-workspace"
              ? { workspaceName: "Rahul's workspace" }
              : {
                  taskId: "mcp-task_1",
                  contacts: [
                    { name: "Ada Park", profile_id: 11, latest_experience_company: "Stripe", latest_experience_title: "University Recruiter", url: "https://www.linkedin.com/in/ada-park", location_name: "San Francisco, California, United States", entityId: "e1" },
                    { name: "Ben Ito", profile_id: 12, latest_experience_company: "Stripe", latest_experience_title: "Campus Recruiting Lead", url: "https://www.linkedin.com/in/ben-ito", location_name: "Toronto, Ontario, Canada", entityId: "e2" },
                  ],
                };
          result = { content: [{ type: "text", text: JSON.stringify(body) }] };
        }
        const rpc = { jsonrpc: "2.0", id: msg.id, result };
        if (fake.sse) return new Response(`event: message\ndata: ${JSON.stringify(rpc)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
        return json(200, rpc);
      }
      if (url.searchParams.has("code_challenge")) return json(404, {});
      return json(404, { error: `fake provider has no ${where}` });
    },
  };
  // The authorize step happens in the user's browser; the test plays the browser.
  (fake as Fake & { authorize: (u: string) => string }).authorize = (u: string) => {
    const at = new URL(u);
    const code = `code-${challenges.size + 1}`;
    challenges.set(code, at.searchParams.get("code_challenge") ?? "");
    return code;
  };
  return fake;
}

let saved: string | undefined;
beforeEach(async () => {
  saved = process.env.DEMO_MODE;
  await resetDbForTests();
  forgetKnownUsers();
  resetSandbox();
  await ensureUser(DEV_USER);
  await ensureUser(OTHER_USER);
});
afterEach(() => {
  setProviderFetch(null);
  if (saved === undefined) delete process.env.DEMO_MODE;
  else process.env.DEMO_MODE = saved;
});

function realMode(fake: Fake) {
  delete process.env.DEMO_MODE;
  setProviderFetch(fake.fetch as never);
}

describe("sign-in (OAuth with PKCE and client registration)", () => {
  test("a full sign-in: register, send to the provider, swap the code, store encrypted, search", async () => {
    const fake = fakeProvider();
    realMode(fake);
    const go = await beginSignIn(DEV_USER.id, "clay", ORIGIN);
    const u = new URL(go);
    expect(u.origin + u.pathname).toBe("https://auth.test/authorize");
    expect(u.searchParams.get("client_id")).toBe("client-1");
    expect(u.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/connect/clay/callback`);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toBe("mcp");
    expect(u.searchParams.get("resource")).toBe("https://api.clay.com/v3/mcp");
    expect(fake.registered[0]).toMatchObject({ client_name: "ScraperStudent", redirect_uris: [`${ORIGIN}/api/connect/clay/callback`], token_endpoint_auth_method: "none" });

    const code = (fake as Fake & { authorize: (u: string) => string }).authorize(go);
    await finishSignIn(DEV_USER.id, "clay", u.searchParams.get("state")!, code);

    // Stored encrypted, never in the clear.
    const db = await getDb();
    const row = (await db.query("select enc_key, auth_type, key_hint from provider_keys where user_id = $1 and provider = 'clay'", [DEV_USER.id])).rows[0];
    expect(row.auth_type).toBe("oauth");
    expect(row.key_hint).toBe("Signed in");
    expect(row.enc_key).not.toContain("access-1");
    expect(row.enc_key).not.toContain("refresh-1");

    const info = await testProvider(DEV_USER.id, "clay");
    expect(info.ok).toBe(true);
    expect(info.plan).toBe("Workspace: Rahul's workspace");
    const state = (await listProviders(DEV_USER.id)).find((p) => p.id === "clay")!;
    expect(state).toMatchObject({ connected: true, authType: "oauth", status: "ok", signIn: true, keyStep: false });

    const ctx = (await getProviderCtx(DEV_USER.id, "clay"))!;
    const res = await clay.searchPeople!(ctx, { company: { name: "Stripe", domain: "stripe.com" }, titles: ["University Recruiter"], countries: ["United States"], states: [], cities: [], limit: 5 });
    expect(res.creditsUsed).toBe(0);
    expect(res.people).toHaveLength(2);
    expect(res.people[0]).toMatchObject({ firstName: "Ada", lastName: "Park", title: "University Recruiter", linkedinUrl: "https://www.linkedin.com/in/ada-park", country: "United States", state: "California", city: "San Francisco" });
    expect(fake.calls.at(-1)).toMatchObject({ name: "search-contacts", args: { companyIdentifiers: ["stripe.com"], companyTenure: "current" } });
    expect(String(fake.calls.at(-1)!.args.dslQuery)).toContain('job_title is_similar_to ("University Recruiter")');
  });

  test("the app registers once per return address and reuses it", async () => {
    const fake = fakeProvider();
    realMode(fake);
    await beginSignIn(DEV_USER.id, "clay", ORIGIN);
    await beginSignIn(OTHER_USER.id, "clay", ORIGIN);
    expect(fake.registered).toHaveLength(1);
    await beginSignIn(DEV_USER.id, "clay", "https://preview.scraperstudent.test");
    expect(fake.registered).toHaveLength(2);
  });

  test("a sign-in link works once, only for the account that started it", async () => {
    const fake = fakeProvider();
    realMode(fake);
    const go = await beginSignIn(DEV_USER.id, "clay", ORIGIN);
    const state = new URL(go).searchParams.get("state")!;
    const code = (fake as Fake & { authorize: (u: string) => string }).authorize(go);
    await expect(finishSignIn(OTHER_USER.id, "clay", state, code)).rejects.toThrow(/different ScraperStudent account/);
    // The attempt used up the link.
    await expect(finishSignIn(DEV_USER.id, "clay", state, code)).rejects.toThrow(/already been used or has expired/);
  });

  test("a code that does not match the PKCE challenge is refused", async () => {
    const fake = fakeProvider();
    realMode(fake);
    const go = await beginSignIn(DEV_USER.id, "clay", ORIGIN);
    const state = new URL(go).searchParams.get("state")!;
    await expect(finishSignIn(DEV_USER.id, "clay", state, "made-up-code")).rejects.toThrow(/did not finish the sign-in/);
    const db = await getDb();
    expect((await db.query("select 1 from provider_keys where provider = 'clay'")).rows).toHaveLength(0);
  });

  test("an expiring token is refreshed and the new one stored", async () => {
    const fake = fakeProvider();
    realMode(fake);
    const go = await beginSignIn(DEV_USER.id, "clay", ORIGIN);
    await finishSignIn(DEV_USER.id, "clay", new URL(go).searchParams.get("state")!, (fake as Fake & { authorize: (u: string) => string }).authorize(go));
    const old: SignIn = { kind: "oauth", access_token: "access-1", refresh_token: "refresh-1", expires_at: Date.now() - 1000, redirect_uri: `${ORIGIN}/api/connect/clay/callback` };
    const out = await signInToken(DEV_USER.id, "clay", old);
    expect(out.token).toBe("access-2");
    expect(fake.tokenCalls.at(-1)).toMatchObject({ grant_type: "refresh_token", refresh_token: "refresh-1" });
  });

  test("when the provider refuses the token, the client renews it once and retries", async () => {
    const fake = fakeProvider();
    realMode(fake);
    const go = await beginSignIn(DEV_USER.id, "clay", ORIGIN);
    await finishSignIn(DEV_USER.id, "clay", new URL(go).searchParams.get("state")!, (fake as Fake & { authorize: (u: string) => string }).authorize(go));
    fake.valid.clear(); // the provider revoked access-1 early
    fake.sse = true; // and answers as a stream this time
    const info = await testProvider(DEV_USER.id, "clay");
    expect(info.ok).toBe(true);
    expect(fake.tokenCalls.filter((c) => c.grant_type === "refresh_token")).toHaveLength(1);
  });

  test("a refused sign-in with no way to renew it reads as 'sign in again'", async () => {
    const fake = fakeProvider();
    realMode(fake);
    const go = await beginSignIn(DEV_USER.id, "clay", ORIGIN);
    await finishSignIn(DEV_USER.id, "clay", new URL(go).searchParams.get("state")!, (fake as Fake & { authorize: (u: string) => string }).authorize(go));
    fake.valid.clear();
    const realFetch = fake.fetch;
    // The sign-in server now refuses the refresh token too.
    setProviderFetch((async (u: string, i?: RequestInit) => (String(u).endsWith("/token") ? json(400, { error: "invalid_grant" }) : realFetch(u, i))) as never);
    const info = await testProvider(DEV_USER.id, "clay");
    expect(info.ok).toBe(false);
    expect(info.message).toMatch(/Sign in to Clay again/);
  });

  test("Clay cannot be given a key; sites with no sign-in cannot start one", async () => {
    await expect(saveKey(DEV_USER.id, "clay", "some-long-key")).rejects.toThrow(/connects by signing in/);
    await expect(beginSignIn(DEV_USER.id, "signalhire", ORIGIN)).rejects.toThrow(/does not offer a sign-in/);
  });
});

describe("demo mode sign-in", () => {
  test("a pretend sign-in page, then Clay and Prospeo answer from the demo data", async () => {
    process.env.DEMO_MODE = "1";
    for (const id of ["clay", "prospeo", "apollo", "hunter"] as const) {
      const go = await beginSignIn(DEV_USER.id, id, ORIGIN);
      expect(go).toMatch(new RegExp(`^${ORIGIN}/connect/demo-sign-in\\?provider=${id}&state=`));
      await finishSignIn(DEV_USER.id, id, new URL(go).searchParams.get("state")!, "demo");
      const info = await testProvider(DEV_USER.id, id);
      expect(info.ok, `${id}: ${info.message}`).toBe(true);
    }
    const states = await listProviders(DEV_USER.id);
    expect(states.filter((p) => p.authType === "oauth").map((p) => p.id).sort()).toEqual(["apollo", "clay", "hunter", "prospeo"]);

    // Demo sign-ins are never used once demo mode is off, and say so.
    delete process.env.DEMO_MODE;
    expect(await getProviderCtx(DEV_USER.id, "clay")).toBeNull();
    const clayRow = (await listProviders(DEV_USER.id)).find((p) => p.id === "clay")!;
    expect(clayRow.status).toBe("error");
    expect(clayRow.message).toMatch(/pretend sign-in from demo mode/);
  });
});

// ---------------------------------------------------------------------------------------
// Adapters over MCP, with a scripted server.
// ---------------------------------------------------------------------------------------

function scripted(tools: McpTool[], answer: (name: string, args: Record<string, unknown>) => { text: string; isError?: boolean }): McpCaller & { calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    calls,
    listTools: async () => tools,
    call: async (name, args) => {
      calls.push({ name, args });
      const a = answer(name, args);
      return { text: a.text, json: parseToolJson(a.text), isError: Boolean(a.isError) };
    },
  };
}
const ctxWith = (mcp: McpCaller, auth: "oauth" | "key" = "oauth"): ProviderCtx => ({ apiKey: "", auth, fetch: async () => new Response(null, { status: 599 }), mcp });
const tool = (name: string, props: string[] = []): McpTool => ({ name, inputSchema: { type: "object", properties: Object.fromEntries(props.map((p) => [p, {}])) } });

describe("Apollo through its sign-in", () => {
  test("a free plan's refusal is reported as a plan limit in Apollo's own words", async () => {
    const mcp = scripted([tool("apollo_mixed_people_api_search", ["person_titles", "per_page", "page", "q_organization_domains_list"]), tool("apollo_usage_stats_credit_usage_stats")], (name) =>
      name === "apollo_mixed_people_api_search"
        ? { text: "The api/v1/mixed_people/api_search API is not included in your Free plan and is not accessible.", isError: true }
        : { text: JSON.stringify({ credit_usage_stats: { lead_credit: { limit: 220, consumed: 89, left_over: 131 } }, current_credit_cycle: { end_date: "2026-12-16T00:00:01.000-08:00" } }) },
    );
    const info = await apollo.testConnection(ctxWith(mcp));
    expect(info.ok).toBe(true);
    expect(info.capabilities?.people).toMatchObject({ ok: false });
    expect(info.capabilities?.people?.reason).toContain("not included in your Free plan");
    expect(info.credits).toMatchObject({ remaining: 131 });
    const err = await apollo.searchPeople!(ctxWith(mcp), { company: { name: "Stripe", domain: "stripe.com" }, titles: ["recruiter"], countries: [], states: [], cities: [], limit: 5 }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.kind).toBe("plan");
    // Arguments go by Apollo's tool names, without the REST "[]" suffix, and empty lists are left out.
    expect(mcp.calls.at(-1)!.args).toEqual({ q_organization_domains_list: ["stripe.com"], person_titles: ["recruiter"], page: 1, per_page: 5 });
  });

  test("an email reveal goes through apollo_people_match and keeps Apollo's credit count", async () => {
    const mcp = scripted([tool("apollo_people_match", ["first_name", "last_name", "domain", "organization_name", "reveal_personal_emails", "reveal_phone_number"])], () => ({
      text: JSON.stringify({ person: { id: "abc", first_name: "Ada", last_name: "Park", email: "ada@stripe.com", email_status: "verified" }, mcp_credits: { spent: { credits: 1 } } }),
    }));
    const r = await apollo.findEmail!(ctxWith(mcp), { firstName: "Ada", lastName: "Park", companyDomain: "stripe.com", companyName: "Stripe" });
    expect(r).toMatchObject({ email: "ada@stripe.com", creditsUsed: 1, inferred: false });
    expect(mcp.calls[0].args).toMatchObject({ reveal_personal_emails: false, reveal_phone_number: false, domain: "stripe.com" });
  });
});

describe("Hunter through its sign-in", () => {
  test("tool and argument names are matched loosely, and a full-name-only finder is handled", async () => {
    const mcp = scripted([tool("email_finder", ["domain", "full_name"]), tool("account_information")], (name, args) =>
      name === "email_finder"
        ? { text: JSON.stringify({ data: { email: `ada@${args.domain}`, sources: [{ uri: "x" }], verification: { status: "valid" } } }) }
        : { text: JSON.stringify({ data: { plan_name: "Free", requests: { credits: { used: 3, available: 50 } } } }) },
    );
    const r = await hunter.findEmail!(ctxWith(mcp), { firstName: "Ada", lastName: "Park", companyDomain: "stripe.com" });
    expect(r).toMatchObject({ email: "ada@stripe.com", inferred: false, creditsUsed: 1 });
    expect(mcp.calls[0]).toEqual({ name: "email_finder", args: { domain: "stripe.com", full_name: "Ada Park" } });
    expect(await hunter.getCredits(ctxWith(mcp))).toMatchObject({ remaining: 47 });
  });

  test("used-up credits are a credits error, not a rate limit", async () => {
    const mcp = scripted([tool("Email-Finder", ["domain", "first_name", "last_name"])], () => ({ text: "You have insufficient credits to perform this request.", isError: true }));
    const err = await hunter.findEmail!(ctxWith(mcp), { firstName: "Ada", lastName: "Park", companyDomain: "stripe.com" }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.kind).toBe("credits");
  });
});

describe("Prospeo", () => {
  const tools = [tool("get_account_info"), tool("search_person", ["filters", "page"]), tool("enrich_person", ["person_id", "linkedin_url", "first_name", "last_name", "full_name", "company_name", "company_website", "only_verified_email", "enrich_mobile"])];

  test("search maps people and never takes the hidden email preview as an address", async () => {
    const mcp = scripted(tools, () => ({
      text: JSON.stringify({
        success: true,
        data: {
          results: [{ person: { person_id: "p1", first_name: "Ada", last_name: "Park", current_job_title: "University Recruiter", linkedin_url: "https://www.linkedin.com/in/ada-park", location: { city: "Austin", state: "Texas", country: "United States" }, email: { status: "VERIFIED", revealed: false, email: "a***@stripe.com" } }, company: { name: "Stripe" } }],
          pagination: { total_count: 1 },
        },
      }),
    }));
    const res = await prospeo.searchPeople!(ctxWith(mcp), { company: { name: "Stripe", domain: "www.stripe.com" }, titles: ["University Recruiter", "x"], countries: ["United States"], states: [], cities: [], limit: 5 });
    expect(res.creditsUsed).toBe(1);
    expect(res.people[0]).toMatchObject({ providerPersonId: "p1", fullName: "Ada Park", hasEmail: true, country: "United States" });
    expect(res.people[0].email).toBeUndefined();
    expect(mcp.calls[0].args).toEqual({
      filters: { company: { websites: { include: ["stripe.com"] } }, person_job_title: { include: ["University Recruiter"], match_mode: "CONTAINS" }, person_location_search: { include: ["United States"] } },
      page: 1,
    });
  });

  test("an email is kept only when it is at the company being looked up", async () => {
    let address = "ada@stripe.com";
    const mcp = scripted(tools, () => ({ text: JSON.stringify({ success: true, data: { found: true, free_enrichment: false, person: { first_name: "Ada", last_name: "Park", email: { email: address, status: "VERIFIED", revealed: true } } } }) }));
    const ok = await prospeo.findEmail!(ctxWith(mcp), { providerPersonId: "p1", companyDomain: "stripe.com", firstName: "Ada", lastName: "Park" });
    expect(ok).toMatchObject({ email: "ada@stripe.com", providerStatus: "verified", creditsUsed: 1 });
    address = "ada.park@gmail.com";
    const other = await prospeo.findEmail!(ctxWith(mcp), { providerPersonId: "p1", companyDomain: "stripe.com" });
    expect(other.email).toBeNull();
    expect(other.reason).toMatch(/not at stripe.com/);
  });

  test("no match costs nothing; no credits is a credits error", async () => {
    let reply = { success: false, error: { code: "NO_MATCH", message: "No record could be matched" } };
    const mcp = scripted(tools, () => ({ text: JSON.stringify(reply) }));
    expect(await prospeo.findEmail!(ctxWith(mcp), { linkedinUrl: "https://www.linkedin.com/in/x", companyDomain: "stripe.com" })).toMatchObject({ email: null, creditsUsed: 0 });
    reply = { success: false, error: { code: "INSUFFICIENT_CREDITS", message: "Your Prospeo account has insufficient credits." } };
    const err = await prospeo.findEmail!(ctxWith(mcp), { linkedinUrl: "https://www.linkedin.com/in/x", companyDomain: "stripe.com" }).catch((e) => e);
    expect(err.kind).toBe("credits");
  });

  test("a pasted Prospeo key is sent to its MCP server in the X-KEY header", async () => {
    process.env.DEMO_MODE = "1";
    await saveKey(DEV_USER.id, "prospeo", "demo-prospeo");
    const info = await testProvider(DEV_USER.id, "prospeo");
    expect(info).toMatchObject({ ok: true, credits: { remaining: 100 } });
    const ctx = (await getProviderCtx(DEV_USER.id, "prospeo"))!;
    expect(ctx.auth).toBe("key");
    expect(ctx.mcp).toBeDefined();
  });
});

describe("Clay's search query", () => {
  test("titles, the most specific place and a limit; quotes are escaped", () => {
    expect(clayQuery({ titles: ["University Recruiter", 'Talent "Early Careers"'], countries: ["US"], states: [], cities: [], limit: 80 })).toBe(
      'select from people where experiences.any(is_current = true and job_title is_similar_to ("University Recruiter", "Talent \\"Early Careers\\"")) and location_country in ("United States") limit 50',
    );
    expect(clayQuery({ titles: [], countries: ["Canada"], states: [], cities: ["Toronto"], limit: 5 })).toBe('select from people where experiences.any(is_current = true) and location_city in ("Toronto") limit 5');
  });
});

describe("the MCP client", () => {
  test("reads an answer from an event stream and ignores unrelated events", async () => {
    let n = 0;
    const client = mcpClient({
      url: "https://mcp.test/mcp",
      headers: async () => ({}),
      fetch: async (_u, init) => {
        const msg = JSON.parse(String(init?.body));
        if (msg.method === "initialize") return json(200, { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-03-26" } });
        if (msg.id === undefined) return new Response(null, { status: 202 });
        n++;
        expect(new Headers(init?.headers).get("mcp-protocol-version")).toBe("2025-03-26");
        const body = `event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}\n\nevent: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "```json\n{\"ok\":1}\n```" }] } })}\n\n`;
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      },
    });
    const r = await client.call("x", {});
    expect(r).toEqual({ text: '```json\n{"ok":1}\n```', json: { ok: 1 }, isError: false });
    expect(n).toBe(1);
  });
});

describe("source order", () => {
  test("a saved order from before gets the new sources at their default place", () => {
    expect(withNewSources(["apollo", "hunter", "signalhire", "pdl", "zoominfo", "outscraper"])).toEqual(["clay", "apollo", "hunter", "prospeo", "signalhire", "pdl", "zoominfo", "outscraper"]);
    expect(withNewSources(["hunter", "apollo"]).slice(0, 4)).toEqual(["clay", "hunter", "apollo", "prospeo"]);
    expect(Object.keys(ADAPTERS)).toContain("clay");
  });
});

describe("a whole search with only sign-in sites (demo mode)", () => {
  test("Clay finds the companies and recruiters, Prospeo finds the emails, within the caps", async () => {
    process.env.DEMO_MODE = "1";
    const { upsertH1bRows } = await import("@/lib/h1b");
    const { demoH1bRows } = await import("@/lib/sandbox/data");
    const { runContacts } = await import("@/lib/runs");
    const { sandboxCalls } = await import("@/lib/sandbox");
    const { runSearch, EXAMPLE } = await import("./helpers");
    const db = await getDb();
    await upsertH1bRows(db, demoH1bRows().map((r) => ({ ...r, source: "DEMO" as const })));
    for (const id of ["clay", "prospeo"] as const) {
      const go = await beginSignIn(DEV_USER.id, id, ORIGIN);
      await finishSignIn(DEV_USER.id, id, new URL(go).searchParams.get("state")!, "demo");
      expect((await testProvider(DEV_USER.id, id)).ok).toBe(true);
    }

    const { run, estimate, caps } = await runSearch(DEV_USER, EXAMPLE.replace("200 contacts", "30 contacts"));
    expect(run.status).toBe("completed");
    // The cost check only charges Prospeo; Clay's searches are free.
    expect(estimate.blockers).toEqual([]);
    expect(estimate.providers.filter((p) => p.expected > 0).map((p) => p.provider)).toEqual(["prospeo"]);
    expect(estimate.lines.filter((l) => l.provider === "clay").every((l) => l.max === 0)).toBe(true);
    const contacts = await runContacts(DEV_USER.id, run.id);
    const found = contacts.filter((c) => c.status === "found");
    expect(found.length).toBeGreaterThan(10);
    expect(new Set(found.map((c) => c.emailSource))).toEqual(new Set(["prospeo"]));
    // Every address is at the person's own company.
    for (const c of found) expect(c.email!.endsWith(`@${c.companyDomain}`)).toBe(true);
    // Nothing went to Apollo or Hunter, and Prospeo stayed within its cap.
    expect(sandboxCalls().filter((c) => /apollo|hunter/.test(c.host))).toHaveLength(0);
    const spent = (await db.query<{ total: number }>("select coalesce(sum(credits), 0)::float8 as total from credit_ledger where run_id = $1 and provider = 'prospeo'", [run.id])).rows[0].total;
    expect(spent).toBeGreaterThan(0);
    expect(spent).toBeLessThanOrEqual(caps.prospeo);
  });
});
