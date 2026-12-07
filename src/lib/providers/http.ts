import { ProviderError, type FetchLike } from "./types";

export type HttpResult = { status: number; headers: Headers; data: any; text: string }; // eslint-disable-line @typescript-eslint/no-explicit-any

type Options = {
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  /** Query parameters. Arrays are sent as repeated `key[]=` entries when the key ends in []. */
  query?: Record<string, string | number | boolean | null | undefined | Array<string | number>>;
  body?: unknown;
  timeoutMs?: number;
  /** Extra attempts on 429 / 5xx / network errors. */
  retries?: number;
  /** Longest total time to spend waiting between retries. */
  maxWaitMs?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Display names for messages. Kept here (not read from the adapters) because the adapters import this file. */
const NAMES: Record<string, string> = { apollo: "Apollo", hunter: "Hunter", clay: "Clay", prospeo: "Prospeo", signalhire: "SignalHire", pdl: "People Data Labs", outscraper: "Outscraper", zoominfo: "ZoomInfo" };

export function buildUrl(base: string, query?: Options["query"]): string {
  if (!query) return base;
  const u = new URL(base);
  for (const [k, v] of Object.entries(query)) {
    if (v === null || v === undefined || v === "") continue;
    if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, String(item));
    else u.searchParams.append(k, String(v));
  }
  return u.toString();
}

function retryAfterMs(headers: Headers): number | null {
  const h = headers.get("retry-after");
  if (!h) return null;
  const n = Number(h);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
}

/**
 * One provider API call with a timeout and polite retries (exponential backoff, honouring
 * Retry-After). Returns the final response whatever its status; the adapter decides what
 * a 4xx means. Network failures after all retries throw a ProviderError.
 */
export async function request(provider: string, fetchImpl: FetchLike, url: string, opts: Options = {}): Promise<HttpResult> {
  const retries = opts.retries ?? 2;
  const maxWait = opts.maxWaitMs ?? 6000;
  const full = buildUrl(url, opts.query);
  let waited = 0;
  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
    try {
      const res = await fetchImpl(full, {
        method: opts.method ?? "GET",
        headers: {
          accept: "application/json",
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          ...opts.headers,
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
        cache: "no-store",
      });
      clearTimeout(timer);
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      const retryable = res.status === 429 || res.status >= 500;
      if (retryable && attempt < retries) {
        const wait = Math.min(retryAfterMs(res.headers) ?? 800 * 2 ** attempt, 15_000);
        if (waited + wait <= maxWait) {
          waited += wait;
          await sleep(wait);
          continue;
        }
      }
      return { status: res.status, headers: res.headers, data, text };
    } catch (e) {
      clearTimeout(timer);
      lastError = e;
      if (attempt < retries) {
        const wait = 500 * 2 ** attempt;
        if (waited + wait <= maxWait) {
          waited += wait;
          await sleep(wait);
          continue;
        }
      }
      break;
    }
  }
  const why = lastError instanceof Error ? (lastError.name === "AbortError" ? "the request timed out" : lastError.message) : "network error";
  throw new ProviderError(provider, "network", `Could not reach ${NAMES[provider] ?? provider}: ${why}.`);
}

/** Shared mapping from an HTTP failure to a rate-limit error the pipeline can wait on. */
export function rateLimited(provider: string, label: string, r: HttpResult): ProviderError {
  return new ProviderError(provider, "rate_limit", `${label} is rate-limiting requests. The run will slow down and try again.`, {
    status: r.status,
    retryAfterMs: retryAfterMs(r.headers) ?? 30_000,
  });
}

export function headerNumber(headers: Headers, name: string): number | null {
  const v = headers.get(name);
  if (v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
