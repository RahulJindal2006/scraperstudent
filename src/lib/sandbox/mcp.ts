/**
 * Demo mode stand-ins for the four sign-in providers' MCP servers. They speak the same
 * protocol as the real ones (initialize, tools/list, tools/call) so the real client code
 * runs end to end. Apollo and Hunter tools are answered by the existing REST stand-ins;
 * Clay and Prospeo answer from the invented demo data. Pretend tokens start with "demo".
 */
import { demoData, type DemoCompany, type DemoPerson } from "./data";

type Rest = (url: string, init?: RequestInit) => Promise<Response>;

const g = globalThis as unknown as { __scraperstudentMcpSandbox?: { credits: Map<string, number> } };
const state = (g.__scraperstudentMcpSandbox ??= { credits: new Map() });

export function resetMcpSandbox(): void {
  state.credits.clear();
}

const PROSPEO_LIMIT = 100;

const STOP = new Set(["of", "and", "the", "senior", "manager", "lead", "head", "program", "partner"]);
const stem = (w: string) => w.replace(/^recruit\w*$/, "recruit").replace(/s$/, "");
const tokens = (s: string) => s.toLowerCase().split(/[^a-z]+/).filter((w) => w && !STOP.has(w)).map(stem);
function titleMatches(title: string, wanted: string[]): boolean {
  if (!wanted.length) return true;
  const have = new Set(tokens(title));
  return wanted.some((w) => tokens(w).some((t) => have.has(t)));
}

const reply = (id: unknown, result: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200, headers: { "content-type": "application/json", ...headers } });
const rpcError = (id: unknown, code: number, message: string) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { status: 200, headers: { "content-type": "application/json" } });
const toolText = (id: unknown, body: unknown, isError = false) => reply(id, { content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }], isError });

const schema = (props: string[], required: string[] = []) => ({
  type: "object",
  properties: Object.fromEntries(props.map((p) => [p, {}])),
  required,
});

const TOOLS: Record<string, Array<{ name: string; inputSchema: ReturnType<typeof schema> }>> = {
  "mcp.apollo.io": [
    { name: "apollo_mixed_people_api_search", inputSchema: schema(["q_organization_domains_list", "person_titles", "include_similar_titles", "person_locations", "page", "per_page"]) },
    { name: "apollo_people_match", inputSchema: schema(["id", "first_name", "last_name", "name", "domain", "organization_name", "linkedin_url", "reveal_personal_emails", "reveal_phone_number"]) },
    { name: "apollo_mixed_companies_search", inputSchema: schema(["organization_num_employees_ranges", "organization_locations", "q_organization_keyword_tags", "page", "per_page"]) },
    { name: "apollo_usage_stats_credit_usage_stats", inputSchema: schema([]) },
  ],
  "mcp.hunter.io": [
    { name: "Get-Account-Details", inputSchema: schema([]) },
    { name: "Find-Companies", inputSchema: schema(["query"]) },
    { name: "Domain-Search", inputSchema: schema(["domain", "type", "department", "limit"], ["domain"]) },
    { name: "Email-Finder", inputSchema: schema(["domain", "first_name", "last_name", "full_name"], ["domain"]) },
    { name: "Email-Verifier", inputSchema: schema(["email"], ["email"]) },
  ],
  "api.clay.com": [
    { name: "get-current-workspace", inputSchema: schema([]) },
    { name: "search-contacts", inputSchema: schema(["companyIdentifiers", "companyTenure", "dslQuery"], ["companyIdentifiers", "dslQuery"]) },
    { name: "search-companies", inputSchema: schema(["dslQuery"], ["dslQuery"]) },
  ],
  "mcp.prospeo.io": [
    { name: "get_account_info", inputSchema: schema([]) },
    { name: "search_person", inputSchema: schema(["filters", "page"], ["filters"]) },
    { name: "enrich_person", inputSchema: schema(["person_id", "linkedin_url", "first_name", "last_name", "full_name", "company_name", "company_website", "only_verified_email", "enrich_mobile"]) },
  ],
};

export const MCP_HOSTS = new Set(Object.keys(TOOLS));

/** Forward a tool call to the REST stand-in and wrap its answer as a tool result. */
async function viaRest(id: unknown, rest: Rest, key: string, method: "GET" | "POST", url: string, args: Record<string, unknown>): Promise<Response> {
  const u = new URL(url);
  // Hunter's POST endpoints take a JSON body; everything else here reads the query string.
  const jsonBody = method === "POST" && u.hostname === "api.hunter.io";
  if (!jsonBody) {
    for (const [k, v] of Object.entries(args)) {
      if (v === undefined || v === null) continue;
      if (Array.isArray(v)) for (const item of v) u.searchParams.append(u.hostname === "api.apollo.io" ? `${k}[]` : k, String(item));
      else u.searchParams.append(k, String(v));
    }
  }
  const init: RequestInit = { method, headers: { "x-api-key": key }, body: jsonBody ? JSON.stringify(args) : undefined };
  let res = await rest(u.toString(), init);
  for (let i = 0; i < 3 && res.status === 202; i++) res = await rest(u.toString(), init);
  const text = await res.text();
  if (res.status >= 400) return toolText(id, text || `HTTP ${res.status}`, true);
  return toolText(id, text);
}

function companyByDomain(domain: string): DemoCompany | undefined {
  const d = domain.toLowerCase().replace(/^www\./, "");
  return demoData().companies.find((c) => c.domain === d);
}

const locationName = (p: DemoPerson) => `${p.city}, ${p.state}, ${p.country}`;
const prospeoEmail = (p: DemoPerson) => p.apolloEmail ?? (p.hunterInferred ? null : p.hunterEmail);

function clay(id: unknown, tool: string, args: Record<string, any>): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (tool === "get-current-workspace") return toolText(id, { workspaceName: "Demo workspace", workspaceId: "demo", workspaceUrl: "https://app.clay.com" });
  if (tool === "search-companies") {
    const dsl = String(args.dslQuery ?? "");
    const quotedIn = (re: RegExp) => [...(dsl.match(re)?.[1] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
    const countries = quotedIn(/country_name in \(([^)]*)\)/);
    const sizes = quotedIn(/company_size in \(([^)]*)\)/);
    const industries = quotedIn(/industry in \(([^)]*)\)/);
    const limit = Number(dsl.match(/limit (\d+)\s*$/)?.[1] ?? 25);
    const bucket = (n: number) => (n <= 10 ? "2-10" : n <= 50 ? "11-50" : n <= 200 ? "51-200" : n <= 500 ? "201-500" : n <= 1000 ? "501-1,000" : n <= 5000 ? "1,001-5,000" : n <= 10000 ? "5,001-10,000" : "10,001+");
    const kind: Record<string, string[]> = { big_tech: ["Software Development"], bank: ["Banking", "Financial Services"], consulting: ["Business Consulting and Services"], startup: [] };
    const hits = demoData()
      .companies.filter((c) => (!countries.length || countries.includes(c.country)) && (!sizes.length || sizes.includes(bucket(c.headcount))) && (!industries.length || (kind[c.type] ?? []).some((i) => industries.includes(i))))
      .slice(0, limit);
    const companies = Object.fromEntries(hits.map((c, i) => [c.id, { name: c.name, domain: c.domain, size: bucket(c.headcount), country: c.country, industry: c.industry, employee_count: c.headcount, order: i, entityId: c.id }]));
    return toolText(id, { taskId: `mcp-task_demo_${Date.now()}`, companies, contacts: [], hasMore: false });
  }
  const domains: string[] = Array.isArray(args.companyIdentifiers) ? args.companyIdentifiers : [];
  const dsl = String(args.dslQuery ?? "");
  const quoted = (re: RegExp) => [...(dsl.match(re)?.[1] ?? "").matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]);
  const titles = quoted(/job_title is_similar_to \(([^)]*)\)/);
  const countries = quoted(/location_country in \(([^)]*)\)/);
  const limit = Number(dsl.match(/limit (\d+)\s*$/)?.[1] ?? 20);
  const { people } = demoData();
  const contacts = domains
    .map(companyByDomain)
    .filter((c): c is DemoCompany => Boolean(c))
    .flatMap((c) =>
      people
        .filter((p) => p.companyId === c.id && titleMatches(p.title, titles) && (!countries.length || countries.includes(p.country)))
        .map((p) => ({
          name: `${p.first} ${p.last}`,
          profile_id: `clay-${p.id}`,
          latest_experience_company: c.name,
          latest_experience_title: p.title,
          url: p.linkedin,
          location_name: locationName(p),
          domain: c.domain,
          entityId: `ent-${p.id}`,
          enrichments: [],
        })),
    )
    .slice(0, limit);
  return toolText(id, { taskId: `mcp-task_demo_${Date.now()}`, contacts, page: 1, hasMore: false });
}

function prospeo(id: unknown, key: string, tool: string, args: Record<string, any>): Response { // eslint-disable-line @typescript-eslint/no-explicit-any
  const used = state.credits.get(key) ?? 0;
  if (tool === "get_account_info") {
    return toolText(id, { success: true, data: { current_plan: "FREE", remaining_credits: Math.max(0, PROSPEO_LIMIT - used), used_credits: used } });
  }
  const charge = () => {
    if (used + 1 > PROSPEO_LIMIT) return false;
    state.credits.set(key, used + 1);
    return true;
  };
  const noCredits = () => toolText(id, { success: false, error: { code: "INSUFFICIENT_CREDITS", message: "Your Prospeo account has insufficient credits." } });
  const { people, companies } = demoData();
  if (tool === "search_person") {
    const sites: string[] = args.filters?.company?.websites?.include ?? [];
    const titles: string[] = args.filters?.person_job_title?.include ?? [];
    const countries: string[] = args.filters?.person_location_search?.include ?? [];
    const results = sites
      .map(companyByDomain)
      .filter((c): c is DemoCompany => Boolean(c))
      .flatMap((c) =>
        people
          .filter((p) => p.companyId === c.id && titleMatches(p.title, titles) && (!countries.length || countries.includes(p.country)))
          .map((p) => ({
            person: {
              person_id: `pp-${p.id}`,
              first_name: p.first,
              last_name: p.last,
              full_name: `${p.first} ${p.last}`,
              linkedin_url: p.linkedin,
              current_job_title: p.title,
              location: { city: p.city, state: p.state, country: p.country },
              email: { status: prospeoEmail(p) ? "VERIFIED" : null, revealed: false, email: prospeoEmail(p) ? `${p.first[0].toLowerCase()}***@${c.domain}` : null },
            },
            company: { name: c.name, domain: c.domain, website: `https://${c.domain}` },
          })),
      )
      .slice(0, 25);
    if (!results.length) return toolText(id, { success: false, error: { code: "NO_RESULTS", message: "No results matched the provided search filters." } });
    if (!charge()) return noCredits();
    return toolText(id, { success: true, data: { results, pagination: { current_page: 1, total_count: results.length } } });
  }
  if (tool === "enrich_person") {
    const site = String(args.company_website ?? "").toLowerCase();
    const p =
      people.find((x) => args.person_id && `pp-${x.id}` === args.person_id) ??
      people.find((x) => args.linkedin_url && x.linkedin === args.linkedin_url) ??
      people.find((x) => {
        const c = companies.find((y) => y.id === x.companyId);
        const full = `${x.first} ${x.last}`.toLowerCase();
        const named = args.full_name ? String(args.full_name).toLowerCase() === full : `${args.first_name} ${args.last_name}`.toLowerCase() === full;
        return c?.domain === site && named;
      });
    const email = p ? prospeoEmail(p) : null;
    if (!p || !email) return toolText(id, { success: false, error: { code: "NO_MATCH", message: "No record could be matched for the provided input." } });
    if (!charge()) return noCredits();
    const c = companies.find((y) => y.id === p.companyId)!;
    return toolText(id, {
      success: true,
      data: {
        found: true,
        free_enrichment: false,
        person: {
          person_id: `pp-${p.id}`,
          first_name: p.first,
          last_name: p.last,
          full_name: `${p.first} ${p.last}`,
          linkedin_url: p.linkedin,
          current_job_title: p.title,
          location: { city: p.city, state: p.state, country: p.country },
          email: { status: "VERIFIED", revealed: true, email },
        },
        company: { name: c.name, domain: c.domain },
      },
    });
  }
  return toolText(id, `Unknown tool: ${tool}`, true);
}

/** Answer one MCP request to a demo stand-in server. */
export async function sandboxMcp(url: URL, init: RequestInit | undefined, rest: Rest): Promise<Response> {
  const headers = new Headers(init?.headers);
  const key = (headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "") || headers.get("x-key") || headers.get("x-api-key") || "";
  if (!key.startsWith("demo")) return new Response(JSON.stringify({ error: "invalid_token" }), { status: 401, headers: { "content-type": "application/json" } });
  if (init?.method !== "POST") return new Response(null, { status: 405 });
  const msg = JSON.parse(String(init.body ?? "{}"));
  const host = url.hostname;
  if (msg.method === "initialize") {
    return reply(msg.id, { protocolVersion: msg.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: `demo ${host}`, version: "1" } }, { "mcp-session-id": `demo-${host}` });
  }
  if (msg.id === undefined) return new Response(null, { status: 202 });
  if (msg.method === "tools/list") return reply(msg.id, { tools: TOOLS[host] ?? [] });
  if (msg.method !== "tools/call") return rpcError(msg.id, -32601, "Method not found");
  const tool = String(msg.params?.name ?? "");
  const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;

  if (host === "mcp.apollo.io") {
    const paths: Record<string, string> = {
      apollo_mixed_people_api_search: "/api/v1/mixed_people/api_search",
      apollo_people_match: "/api/v1/people/match",
      apollo_mixed_companies_search: "/api/v1/mixed_companies/search",
      apollo_usage_stats_credit_usage_stats: "/api/v1/usage_stats/credit_usage_stats",
    };
    if (!paths[tool]) return toolText(msg.id, `Unknown tool: ${tool}`, true);
    return viaRest(msg.id, rest, key, "POST", `https://api.apollo.io${paths[tool]}`, args);
  }
  if (host === "mcp.hunter.io") {
    const paths: Record<string, [string, "GET" | "POST"]> = {
      "Get-Account-Details": ["/v2/account", "GET"],
      "Find-Companies": ["/v2/discover", "POST"],
      "Domain-Search": ["/v2/domain-search", "GET"],
      "Email-Finder": ["/v2/email-finder", "GET"],
      "Email-Verifier": ["/v2/email-verifier", "GET"],
    };
    const hit = paths[tool];
    if (!hit) return toolText(msg.id, `Unknown tool: ${tool}`, true);
    return viaRest(msg.id, rest, key, hit[1], `https://api.hunter.io${hit[0]}`, args);
  }
  if (host === "api.clay.com") return clay(msg.id, tool, args);
  if (host === "mcp.prospeo.io") return prospeo(msg.id, key, tool, args);
  return rpcError(msg.id, -32601, "Unknown demo server");
}
