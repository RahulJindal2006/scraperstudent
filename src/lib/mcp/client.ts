/**
 * A small client for a provider's official MCP server (Model Context Protocol, the
 * "Streamable HTTP" transport). It only does what this app needs: start a session, list the
 * tools and call one. Every request is a plain POST that ends when the answer arrives, so
 * nothing is left running in the background of a serverless function.
 */
import type { FetchLike } from "../providers/types";

export type McpTool = {
  name: string;
  description?: string;
  inputSchema?: { type?: string; properties?: Record<string, unknown>; required?: string[] };
};

export type McpResult = {
  /** All text the tool returned, joined. */
  text: string;
  /** structuredContent when the server sends it, otherwise the text parsed as JSON (or null). */
  json: unknown;
  /** The server marked the result as an error. */
  isError: boolean;
};

export interface McpCaller {
  listTools(): Promise<McpTool[]>;
  call(name: string, args: Record<string, unknown>): Promise<McpResult>;
}

/** The server answered with an HTTP error before any tool ran (401 = sign-in refused). */
export class McpHttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** The server answered with a JSON-RPC error (unknown tool, bad arguments...). */
export class McpRpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export const PROTOCOL_VERSION = "2025-06-18";

type Options = {
  url: string;
  fetch: FetchLike;
  /** Headers for every request, e.g. the sign-in token. Called each time so a refreshed token is used. */
  headers: () => Promise<Record<string, string>>;
  /** Called once after a 401. Return true when a new token is ready and the request should be retried. */
  reauth?: () => Promise<boolean>;
  timeoutMs?: number;
};

type RpcMessage = { jsonrpc: "2.0"; id?: number | string | null; method?: string; params?: unknown; result?: any; error?: { code: number; message: string } }; // eslint-disable-line @typescript-eslint/no-explicit-any

/** Pull JSON out of a tool's text: the whole text, or the first ```json block in it. */
export function parseToolJson(text: string): unknown {
  const t = text.trim();
  if (!t) return null;
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.parse(t);
    } catch {
      /* fall through */
    }
  }
  const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try {
      return JSON.parse(fenced[1]);
    } catch {
      /* not JSON */
    }
  }
  return null;
}

/** Read Server-Sent Events until the message answering `id` arrives, then stop reading. */
async function readSse(res: Response, id: number): Promise<RpcMessage | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (value) buffer += decoder.decode(value, { stream: true });
      let cut: number;
      while ((cut = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const event = buffer.slice(0, cut);
        buffer = buffer.slice(cut).replace(/^\r?\n\r?\n/, "");
        const data = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""))
          .join("\n");
        if (!data) continue;
        try {
          const msg = JSON.parse(data) as RpcMessage | RpcMessage[];
          const hit = (Array.isArray(msg) ? msg : [msg]).find((m) => m.id === id && (m.result !== undefined || m.error));
          if (hit) return hit;
        } catch {
          /* ignore a malformed event */
        }
      }
      if (done) return null;
    }
  } finally {
    reader.cancel().catch(() => {});
  }
}

export function mcpClient(opts: Options): McpCaller {
  let sessionId: string | null = null;
  let protocol: string | null = null;
  let ready: Promise<void> | null = null;
  let tools: McpTool[] | null = null;
  let nextId = 1;

  async function post(message: RpcMessage, retried = false): Promise<RpcMessage | null> {
    const headers: Record<string, string> = {
      ...(await opts.headers()),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    if (protocol) headers["mcp-protocol-version"] = protocol;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
    let res: Response;
    try {
      res = await opts.fetch(opts.url, { method: "POST", headers, body: JSON.stringify(message), signal: controller.signal, cache: "no-store" });
    } catch (e) {
      clearTimeout(timer);
      throw e;
    }
    try {
      if (res.status === 401 && !retried && opts.reauth && (await opts.reauth())) {
        await res.body?.cancel().catch(() => {});
        return post(message, true);
      }
      // The server forgot our session (it restarted). Start a new one and try once more.
      if (res.status === 404 && sessionId && message.method !== "initialize" && !retried) {
        await res.body?.cancel().catch(() => {});
        sessionId = null;
        protocol = null;
        ready = null;
        await ensureReady();
        return post(message, true);
      }
      if (!res.ok) {
        const text = (await res.text().catch(() => "")).slice(0, 300);
        throw new McpHttpError(res.status, text || `HTTP ${res.status}`);
      }
      const sid = res.headers.get("mcp-session-id");
      if (sid) sessionId = sid;
      if (message.id === undefined) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const type = res.headers.get("content-type") ?? "";
      if (type.includes("text/event-stream")) return await readSse(res, message.id as number);
      const text = await res.text();
      if (!text) return null;
      const parsed = JSON.parse(text) as RpcMessage | RpcMessage[];
      return (Array.isArray(parsed) ? parsed : [parsed]).find((m) => m.id === message.id) ?? null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function rpc(method: string, params: unknown): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
    if (method !== "initialize") await ensureReady();
    const id = nextId++;
    const reply = await post({ jsonrpc: "2.0", id, method, params });
    if (!reply) throw new McpRpcError(-32603, "The server sent no answer.");
    if (reply.error) throw new McpRpcError(reply.error.code, reply.error.message);
    return reply.result;
  }

  function ensureReady(): Promise<void> {
    ready ??= (async () => {
      const result = await rpc("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "ScraperStudent", version: "1.0.0" },
      });
      protocol = typeof result?.protocolVersion === "string" ? result.protocolVersion : PROTOCOL_VERSION;
      await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    })().catch((e) => {
      ready = null;
      throw e;
    });
    return ready;
  }

  return {
    async listTools() {
      if (tools) return tools;
      const all: McpTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await rpc("tools/list", cursor ? { cursor } : {});
        all.push(...((r?.tools ?? []) as McpTool[]));
        cursor = r?.nextCursor;
        if (!cursor) break;
      }
      tools = all;
      return all;
    },
    async call(name, args) {
      const r = await rpc("tools/call", { name, arguments: args });
      const text = ((r?.content ?? []) as Array<{ type: string; text?: string }>)
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text)
        .join("\n");
      const json = r?.structuredContent ?? parseToolJson(text);
      return { text, json, isError: Boolean(r?.isError) };
    },
  };
}
