/**
 * Calling a provider's official MCP server from an adapter.
 *
 * Tool names and argument names are read from the server's own tool list at run time, so a
 * small rename on the provider's side ("Email-Finder" vs "email_finder") does not break a
 * run. The answer is turned into the same { status, data } shape a REST call gives, so the
 * adapters handle errors the same way for a key and for a sign-in.
 */
import { McpHttpError, McpRpcError, type McpTool } from "../mcp/client";
import type { HttpResult } from "./http";
import { ProviderError, type ProviderCtx } from "./types";

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Find the first tool whose name matches one of the candidates (ignoring case, dashes and underscores). */
export async function findTool(ctx: ProviderCtx, provider: string, label: string, candidates: string[]): Promise<McpTool> {
  if (!ctx.mcp) throw new ProviderError(provider, "unsupported", `${label} is not connected through its sign-in.`);
  const tools = await listTools(ctx, provider, label);
  const byName = new Map(tools.map((t) => [norm(t.name), t]));
  for (const c of candidates) {
    const hit = byName.get(norm(c));
    if (hit) return hit;
  }
  throw new ProviderError(provider, "unsupported", `${label}'s server does not offer ${candidates[0]} to this account.`);
}

export async function hasTool(ctx: ProviderCtx, provider: string, label: string, candidates: string[]): Promise<boolean> {
  try {
    await findTool(ctx, provider, label, candidates);
    return true;
  } catch (e) {
    if (e instanceof ProviderError && e.kind === "unsupported") return false;
    throw e;
  }
}

async function listTools(ctx: ProviderCtx, provider: string, label: string): Promise<McpTool[]> {
  try {
    return await ctx.mcp!.listTools();
  } catch (e) {
    throw transportError(e, provider, label);
  }
}

/**
 * Keep only the arguments the tool accepts, renamed to the tool's own spelling. A value can
 * offer alternatives: { full_name: ["name", "full_name"] } is sent as whichever the tool has.
 * When the tool publishes no argument list, everything is sent as given.
 */
export function fitArgs(tool: McpTool, wanted: Record<string, unknown>, aliases: Record<string, string[]> = {}): Record<string, unknown> {
  const props = tool.inputSchema?.properties;
  const clean = Object.fromEntries(Object.entries(wanted).filter(([, v]) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0)));
  if (!props || !Object.keys(props).length) return clean;
  const have = new Map(Object.keys(props).map((k) => [norm(k), k]));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(clean)) {
    for (const option of [key, ...(aliases[key] ?? [])]) {
      const real = have.get(norm(option));
      if (real) {
        out[real] = value;
        break;
      }
    }
  }
  return out;
}

export function acceptsArg(tool: McpTool, ...names: string[]): boolean {
  const props = tool.inputSchema?.properties;
  if (!props) return true;
  const have = new Set(Object.keys(props).map(norm));
  return names.some((n) => have.has(norm(n)));
}

/** A transport failure (before any tool ran) as an error written for the user. */
export function transportError(e: unknown, provider: string, label: string): ProviderError {
  if (e instanceof ProviderError) return e;
  if (e instanceof McpHttpError) {
    if (e.status === 401 || e.status === 403) {
      return new ProviderError(provider, "auth", `${label} did not accept the saved sign-in. Sign in to ${label} again on the Connect page.`, { status: e.status });
    }
    if (e.status === 429) return new ProviderError(provider, "rate_limit", `${label} is rate-limiting requests. The run will slow down and try again.`, { status: 429, retryAfterMs: 30_000 });
    return new ProviderError(provider, e.status >= 500 ? "server" : "bad_request", `${label} returned an error (${e.status}). ${e.message}`.trim(), { status: e.status });
  }
  if (e instanceof McpRpcError) return new ProviderError(provider, "bad_request", `${label} did not accept the request: ${e.message}`);
  const why = e instanceof Error ? (e.name === "AbortError" ? "the request timed out" : e.message) : "network error";
  return new ProviderError(provider, "network", `Could not reach ${label}: ${why}.`);
}

/** Guess the HTTP status an MCP error message stands for, so adapters can reuse their REST error mapping. */
export function statusFromText(text: string): number {
  const t = text.toLowerCase();
  if (/not included in your|not accessible|api_inaccessible|plan_required|requires? a (higher|paid)|upgrade (your|the) plan|paid plan/.test(t)) return 403;
  if (/insufficient.credits|out of credits|not enough credits|no credits|quota (is )?(used|exceeded)/.test(t)) return 402;
  if (/rate.?limit|too many requests/.test(t)) return 429;
  if (/unauthori[sz]ed|invalid (api )?key|invalid.api.key|invalid token|token (has )?expired|not authenticated/.test(t)) return 401;
  if (/no_match|no_results|no match|no record|not.found|no result/.test(t)) return 404;
  return 400;
}

/**
 * Call a tool and return it the way a REST call would come back: status 200 with the parsed
 * JSON on success, or a 4xx guessed from the error text.
 */
export async function callTool(
  ctx: ProviderCtx,
  provider: string,
  label: string,
  candidates: string[],
  args: Record<string, unknown>,
  aliases: Record<string, string[]> = {},
): Promise<HttpResult> {
  const tool = await findTool(ctx, provider, label, candidates);
  let result;
  try {
    result = await ctx.mcp!.call(tool.name, fitArgs(tool, args, aliases));
  } catch (e) {
    throw transportError(e, provider, label);
  }
  const data = result.json as Record<string, unknown> | null;
  const failed =
    result.isError ||
    (data !== null && typeof data === "object" && !Array.isArray(data) && (data.success === false || (data.error !== undefined && data.error !== null && data.error !== false && Object.keys(data).length <= 3)));
  if (failed) {
    const detail = data?.error && typeof data.error === "object" ? JSON.stringify(data.error) : "";
    const text = `${result.text} ${detail}`.trim();
    return { status: statusFromText(text), headers: new Headers(), data: data ?? { message: result.text }, text: result.text };
  }
  return { status: 200, headers: new Headers(), data, text: result.text };
}

/** The readable part of a failed tool answer, for messages. */
export function mcpMessage(r: HttpResult): string {
  const d = r.data ?? {};
  const inner = typeof d.error === "object" && d.error ? (d.error.message ?? d.error.code) : d.error;
  return String(inner ?? d.message ?? r.text ?? "").replace(/\s+/g, " ").slice(0, 220);
}
