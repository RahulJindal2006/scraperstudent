import { NextRequest } from "next/server";
import { beforeEach, describe, expect, test } from "vitest";
import { POST as signalhireWebhook } from "@/app/api/webhooks/signalhire/route";
import type { User } from "@/lib/auth";
import { getDb } from "@/lib/db";
import { setLlmForTests, type JsonCall, type Llm } from "@/lib/llm";
import { parseRequest, suggestCompanies } from "@/lib/plan/parse";
import { saveKey } from "@/lib/providers/keys";
import { advanceRun } from "@/lib/pipeline/runner";
import { runContacts, runLogs, toSummary } from "@/lib/runs";
import { EXAMPLE, freshWorld, runSearch } from "./helpers";

function fakeLlm(answer: (call: JsonCall) => unknown): Llm & { calls: JsonCall[] } {
  const calls: JsonCall[] = [];
  return {
    model: "test-model",
    calls,
    async json<T>(call: JsonCall) {
      calls.push(call);
      return answer(call) as T;
    },
  };
}

const defaults = { sourceOrder: ["apollo" as const, "hunter" as const], verifyEmails: true, skipContactedCompanies: false };

describe("reading the request with Claude", () => {
  test("the model's structured answer becomes an editable plan, with its notes", async () => {
    const llm = fakeLlm(() => ({
      plan_name: "Shopify & Stripe: early careers!",
      company_mode: "named",
      named_companies: [{ name: "Shopify", domain: "https://www.shopify.com/careers", hq_country: "CA" }, { name: "Stripe", domain: "", hq_country: "usa" }],
      company_types: [],
      industries: [],
      funding_stages: [],
      headcount_min: null,
      headcount_max: null,
      hq_countries: [],
      exclude_companies: ["Scotiabank"],
      recruiter_types: ["early_talent"],
      role_focus: ["Product Management"],
      countries: ["US", "Canada"],
      states: [],
      cities: [],
      sponsorship: "any",
      target_contacts: null,
      max_per_company: 5,
      notes: ["I could not confirm Stripe's website domain."],
    }));
    const { plan, notes, usedAi } = await parseRequest("Early-careers recruiters at Shopify and Stripe. Max 5 per company. Not Scotiabank.", llm, defaults);
    expect(usedAi).toBe(true);
    expect(notes).toEqual(["I could not confirm Stripe's website domain."]);
    expect(plan.name).toBe("Shopify and Stripe early careers"); // safe for a file name
    expect(plan.companies.mode).toBe("named");
    expect(plan.companies.named).toEqual([
      { name: "Shopify", domain: "shopify.com", hqCountry: "Canada", type: "", suggested: false },
      { name: "Stripe", domain: "", hqCountry: "United States", type: "", suggested: false },
    ]);
    expect(plan.companies.exclude).toEqual(["Scotiabank"]);
    expect(plan.recruiterTypes).toMatchObject({ earlyTalent: true, university: false, hiringManagers: false });
    expect(plan.locations.countries).toEqual(["United States", "Canada"]);
    expect(plan.maxPerCompany).toBe(5);
    expect(plan.targetContacts).toBe(10); // 2 companies x 5, since no number was given
    expect(plan.sources.order).toEqual(["apollo", "hunter"]);
    // The request is passed as data, and the answer is constrained by a schema.
    expect(llm.calls[0].user).toContain("Not Scotiabank");
    expect((llm.calls[0].schema as { required: string[] }).required).toContain("sponsorship");
  });

  test("if Claude fails or answers badly, the keyword rules take over and say so", async () => {
    const broken = fakeLlm(() => ({ nonsense: true }));
    const out = await parseRequest(EXAMPLE, broken, defaults);
    expect(out.usedAi).toBe(false);
    expect(out.notes[0]).toBe("Claude's answer could not be used, so this plan was filled in with keyword rules. Check every field before running.");
    const down = await parseRequest(EXAMPLE, fakeLlm(() => { throw new Error("connect ETIMEDOUT"); }), defaults);
    expect(down.notes[0]).toMatch(/^Claude could not be reached \(connect ETIMEDOUT\), so this plan was filled in with keyword rules/);
    expect(out.plan.targetContacts).toBe(200);
    expect(out.plan.maxPerCompany).toBe(4);
    expect(out.plan.sponsorship).toBe("required");
  });

  test("keyword rules on the other example requests", async () => {
    const banks = (await parseRequest("Campus recruiters at the big Canadian banks and at consulting firms in Toronto. 60 contacts, max 3 per company.", null, defaults)).plan;
    expect(banks.companies.criteria.types).toEqual(["bank", "consulting"]);
    expect(banks.locations).toMatchObject({ countries: ["Canada"], cities: ["Toronto"] });
    expect(banks).toMatchObject({ targetContacts: 60, maxPerCompany: 3, sponsorship: "any" });
    expect(banks.recruiterTypes).toMatchObject({ university: true, earlyTalent: false });

    const startups = (await parseRequest("Technical recruiters at Series A to C AI startups in San Francisco and New York hiring machine learning interns. 80 contacts, max 2 per company.", null, defaults)).plan;
    expect(startups.companies.criteria).toMatchObject({ types: ["startup"], industries: ["artificial intelligence"], fundingStages: ["Series A", "Series B", "Series C"] });
    expect(startups.recruiterTypes).toMatchObject({ technicalRecruiter: true, university: false });
    expect(startups.locations.cities).toEqual(["New York", "San Francisco"]);
    expect(startups.roleFocus).toContain("machine learning");

    const named = await parseRequest("Early-careers recruiters at Shopify, Stripe, Databricks, Figma and Notion. Max 5 per company.", null, defaults);
    expect(named.plan.companies.mode).toBe("named");
    expect(named.plan.companies.named.map((c) => c.name)).toEqual(["Shopify", "Stripe", "Databricks", "Figma", "Notion"]);
    expect(named.plan.companies.named.every((c) => c.domain === "")).toBe(true); // never guessed
    expect(named.notes.join(" ")).toMatch(/website domains are needed/);
  });

  test("company suggestions are marked as suggestions and never include a guessed domain", async () => {
    const llm = fakeLlm(() => ({ companies: [{ name: "Databricks", domain: "databricks.com", hq_country: "United States", type: "big_tech" }, { name: "Mystery Labs", domain: "not a domain", hq_country: "", type: "other" }, { name: "databricks", domain: "databricks.com", hq_country: "US", type: "startup" }] }));
    const { plan } = await parseRequest(EXAMPLE, null, defaults);
    const out = await suggestCompanies(llm, { request: EXAMPLE, plan, count: 10 });
    expect(out).toEqual([
      { name: "Databricks", domain: "databricks.com", hqCountry: "United States", type: "big_tech", suggested: true },
      { name: "Mystery Labs", domain: "", hqCountry: "", type: "", suggested: true },
    ]);
  });
});

describe("fit scoring with Claude", () => {
  let user: User;
  beforeEach(async () => {
    user = await freshWorld();
  });

  test("Claude's scores are stored with their source; anyone it misses gets the rule-based score", async () => {
    const llm = fakeLlm((call) => {
      const people = (JSON.parse(call.user) as { people: Array<{ n: number; title: string }> }).people;
      // Score every other person, to prove the fallback fills the gaps.
      return { scores: people.filter((p) => p.n % 2 === 1).map((p) => ({ n: p.n, fit: "Medium", reason: `Title is ${p.title}.` })) };
    });
    setLlmForTests(llm);
    const { run } = await runSearch(user, "University recruiters at consulting firms in Canada. 8 contacts, max 2 per company.");
    setLlmForTests(null);
    const contacts = (await runContacts(user.id, run.id)).filter((c) => c.status === "found" || c.status === "no_email");
    expect(contacts.length).toBeGreaterThan(0);
    const byClaude = contacts.filter((c) => c.fitSource === "claude");
    const byRules = contacts.filter((c) => c.fitSource === "rules");
    expect(byClaude.length).toBeGreaterThan(0);
    expect(byRules.length).toBeGreaterThan(0);
    for (const c of byClaude) expect(c).toMatchObject({ fit: "Medium", fitReason: `Title is ${c.title}.` });
    for (const c of byRules) expect(c.fit).toBe("High");
    const fitCalls = llm.calls.filter((c) => c.fast);
    expect(fitCalls.length).toBeGreaterThan(0);
    expect(fitCalls[0].user).not.toMatch(/@/); // no email addresses are sent to the model
  });

  test("a failing model does not fail the run", async () => {
    setLlmForTests(fakeLlm(() => { throw new Error("529 overloaded"); }));
    const { run } = await runSearch(user, "University recruiters at consulting firms in Canada. 6 contacts, max 2 per company.");
    setLlmForTests(null);
    expect(run.status).toBe("completed");
    const contacts = (await runContacts(user.id, run.id)).filter((c) => c.status === "found");
    expect(contacts.every((c) => c.fitSource === "rules" && c.fit)).toBe(true);
    expect((await runLogs(user.id, run.id)).some((l) => /could not score fit .*529 overloaded/.test(l.message))).toBe(true);
  });
});

test("SignalHire: a callback delivers the address, a personal one is refused, and unused credits go back", async () => {
  const user = await freshWorld();
  const { run } = await runSearch(user, "University recruiters at consulting firms in Canada. 6 contacts, max 2 per company.");
  const db = await getDb();
  await saveKey(user.id, "signalhire", "signalhire-test-key");

  // Put three finished people back into "waiting for SignalHire", as the email stage would.
  const three = (await runContacts(user.id, run.id)).filter((c) => c.status === "found").slice(0, 3);
  const token = "tok_abcdefghijklmnopqrstuvwxyz012345";
  const items = three.map((c) => ({ item: c.linkedin!, contactId: c.id, personId: c.personId, domain: c.companyDomain }));
  await db.query("update people set email = null, email_check = null where id = any($1::uuid[])", [three.map((c) => c.personId)]);
  await db.query("update run_contacts set status = 'waiting', checked = false where id = any($1::uuid[])", [three.map((c) => c.id)]);
  await db.query("insert into provider_callbacks (user_id, run_id, provider, token, request_id, items) values ($1, $2, 'signalhire', $3, '1748', $4::jsonb)", [user.id, run.id, token, JSON.stringify(items)]);
  await db.query("insert into credit_ledger (user_id, run_id, provider, action, credits, detail) values ($1, $2, 'signalhire', 'email', 3, 'set aside for a pending lookup')", [user.id, run.id]);
  const plan = (await toSummary(run)).plan;
  plan.sources.order = ["apollo", "hunter", "signalhire"];
  await db.query("update runs set status = 'running', stage = 'emails', plan = $2::jsonb, caps = caps || '{\"signalhire\": 10}'::jsonb, finished_at = null where id = $1", [run.id, JSON.stringify(plan)]);

  // While nothing has arrived, the run waits instead of finishing.
  expect(await advanceRun(run.id)).toMatchObject({ done: false, waitMs: 5000 });

  const post = (t: string, body: unknown) => signalhireWebhook(new NextRequest(`http://localhost/api/webhooks/signalhire?token=${t}`, { method: "POST", body: JSON.stringify(body) }));
  expect((await post("wrong-token-wrong-token-wrong", [])).status).toBe(200);
  expect(await (await post("wrong-token-wrong-token-wrong", [])).json()).toMatchObject({ accepted: false });
  expect((await post("short", [])).status).toBe(404);

  const [a, b, c] = three;
  const payload = [
    { item: a.linkedin, status: "success", candidate: { fullName: a.name, contacts: [{ type: "email", value: a.email!.toUpperCase(), subType: "work", rating: "100" }, { type: "email", value: "old@previous-employer.example", subType: "work", rating: "100" }] } },
    { item: b.linkedin, status: "success", candidate: { fullName: b.name, contacts: [{ type: "email", value: "someone@gmail.com", subType: "personal", rating: "100" }] } },
    { item: c.linkedin, status: "failed" },
  ];
  expect(await (await post(token, payload)).json()).toMatchObject({ accepted: true });
  expect(await (await post(token, payload)).json()).toMatchObject({ accepted: false }); // a repeat delivery is ignored

  let guard = 0;
  while (!(await advanceRun(run.id)).done && guard++ < 50);
  const after = await runContacts(user.id, run.id);
  // The address at this employer is kept (not the one from a previous job), and its source is recorded.
  expect(after.find((x) => x.id === a.id)).toMatchObject({ status: "found", email: a.email, emailSource: "signalhire" });
  expect(after.find((x) => x.id === b.id)).toMatchObject({ status: "no_email", email: null });
  // Only a personal Gmail address came back: it is never stored.
  expect(after.find((x) => x.id === b.id)!.noEmailReason).toMatch(/SignalHire: no work email for this person/);
  expect((await db.query("select 1 from people where email like '%gmail.com'")).rows).toHaveLength(0);
  expect(after.find((x) => x.id === c.id)).toMatchObject({ status: "no_email" });
  expect(after.find((x) => x.id === c.id)!.noEmailReason).toMatch(/SignalHire: no profile found/);
  // Three credits were set aside; SignalHire charged for the two profiles it found.
  const spent = (await db.query<{ total: number }>("select sum(credits)::float8 as total from credit_ledger where run_id = $1 and provider = 'signalhire'", [run.id])).rows[0].total;
  expect(spent).toBe(2);
});
