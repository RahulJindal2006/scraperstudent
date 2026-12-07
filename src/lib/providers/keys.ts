/**
 * Storage for each user's connected accounts: a pasted key, or a sign-in on the provider's
 * own site (access and refresh tokens). Both are encrypted at rest, decrypted only here on
 * the server, and never sent back to the browser (only a "••••abcd" hint or "Signed in" is).
 */
import { decryptSecret, encryptSecret, keyHint } from "../crypto";
import { getDb, j } from "../db";
import { env } from "../env";
import { errorMessage, HttpError } from "../errors";
import { mcpClient } from "../mcp/client";
import { parseSignIn, signInToken, type SignIn } from "../mcp/oauth";
import type { SourceId } from "../plan/schema";
import { ADAPTERS, DEFAULT_SOURCE_ORDER, isSourceId, providerFetch } from "./index";
import { ProviderError, type Capability, type ConnectionInfo, type CreditInfo, type ProviderCtx, type ProviderId } from "./types";

export type ProviderState = {
  id: ProviderId;
  label: string;
  keyLabel: string;
  keyHelp: string;
  connectUrl: string | null;
  /** What the sign-in page is called, when that differs from the label ("the Claude Console"). */
  connectName: string | null;
  docsUrl: string;
  role: string;
  /** One short line for the connect list. */
  finds: string | null;
  freePlan: string | null;
  /** The account can be connected by signing in on the provider's site. */
  signIn: boolean;
  /** A key can be pasted instead. */
  keyStep: boolean;
  /** How the saved connection was made. */
  authType: "key" | "oauth" | null;
  optional: boolean;
  experimental: boolean;
  capabilities: Capability[];
  creditUnit: string;
  connected: boolean;
  keyHint: string | null;
  status: "none" | "untested" | "ok" | "error";
  plan: string | null;
  message: string | null;
  credits: CreditInfo | null;
  capabilityStatus: Partial<Record<Capability, { ok: boolean; reason?: string }>> | null;
  lastTestedAt: string | null;
};

const ANTHROPIC_META = {
  id: "anthropic" as const,
  label: "Claude (Anthropic)",
  keyLabel: "API key",
  keyHelp: "Choose Create key and copy it; the Console shows it only once. It is used to read your request and to score fit. Without it the app falls back to keyword rules.",
  connectUrl: "https://platform.claude.com/settings/keys",
  connectName: "the Claude Console",
  docsUrl: "https://platform.claude.com/docs/en/get-api-key",
  role: "Turns your plain-English request into a search plan and scores how well each recruiter fits.",
  optional: true,
  experimental: false,
  capabilities: [] as Capability[],
  creditUnit: "tokens",
};

export function callbackUrlFor(provider: string): (token: string) => string | null {
  return (token) => {
    const base = env.appUrl;
    // Providers cannot reach localhost, so a local address counts as "no public address".
    if (!base || /\/\/(localhost|127\.0\.0\.1|\[::1\])/.test(base)) return null;
    return `${base}/api/webhooks/${provider}?token=${encodeURIComponent(token)}`;
  };
}

export async function saveKey(userId: string, provider: ProviderId, apiKey: string): Promise<void> {
  const key = apiKey.trim();
  if (provider !== "anthropic" && ADAPTERS[provider].meta.keyStep === false) {
    throw new HttpError(400, `${ADAPTERS[provider].meta.label} connects by signing in on its own site. There is no key to paste.`);
  }
  if (key.length < 6) throw new HttpError(400, "That key looks too short.");
  const db = await getDb();
  await db.query(
    `insert into provider_keys (user_id, provider, enc_key, key_hint, auth_type, status, plan, message, credits, capabilities, last_tested_at, updated_at)
     values ($1, $2, $3, $4, 'key', 'untested', null, null, null, null, null, now())
     on conflict (user_id, provider) do update
       set enc_key = excluded.enc_key, key_hint = excluded.key_hint, auth_type = 'key', status = 'untested', plan = null, message = null,
           credits = null, capabilities = null, last_tested_at = null, updated_at = now()`,
    [userId, provider, encryptSecret(key), keyHint(key)],
  );
}

/** The pretend keys that demo mode accepts all start like this. No real provider issues keys that do. */
const isDemoKey = (key: string) => key.startsWith("demo-");

/** A saved connection, decrypted. */
type Secret = { kind: "key"; key: string } | { kind: "oauth"; signIn: SignIn };
type SecretRow = { enc_key: string; auth_type?: string | null };

function readSecret(row: SecretRow): Secret {
  const plain = decryptSecret(row.enc_key);
  if (row.auth_type === "oauth") {
    const signIn = parseSignIn(plain);
    if (!signIn) throw new Error("unreadable sign-in");
    return { kind: "oauth", signIn };
  }
  return { kind: "key", key: plain };
}

/**
 * Demo mode and real use can share one database (try it in demo mode, then switch it off).
 * A key or sign-in saved in one mode is useless in the other, so it is reported as not
 * working and is never sent: a pretend key never reaches a real service, and a real key
 * never leaves storage while demo mode is on. Claude is not simulated, so its key works in both.
 */
function wrongMode(provider: string, secret: Secret): string | null {
  if (provider === "anthropic") return null;
  if (secret.kind === "oauth") {
    if (env.demoMode && !secret.signIn.demo) return "Demo mode does not use real sign-ins, so this one is not used while demo mode is on. It is kept for when demo mode is switched off.";
    if (!env.demoMode && secret.signIn.demo) return "This is a pretend sign-in from demo mode. Sign in again with your real account.";
    return null;
  }
  if (env.demoMode && !isDemoKey(secret.key)) return "Demo mode only uses the pretend keys, so this key is not used while demo mode is on. It is kept for when demo mode is switched off.";
  if (!env.demoMode && isDemoKey(secret.key)) return "This is a pretend key from demo mode. Replace it with the key from your real account.";
  return null;
}

/** Why a stored connection cannot be used right now, or null when it can. Never throws. */
function storedKeyProblem(provider: string, row: SecretRow): string | null {
  let secret: Secret;
  try {
    secret = readSecret(row);
  } catch {
    return row.auth_type === "oauth"
      ? "This sign-in can no longer be read (was ENCRYPTION_KEY changed?). Sign in again."
      : "This key can no longer be read (was ENCRYPTION_KEY changed?). Connect the account again.";
  }
  return wrongMode(provider, secret);
}

export async function deleteKey(userId: string, provider: ProviderId): Promise<void> {
  const db = await getDb();
  await db.query("delete from provider_keys where user_id = $1 and provider = $2", [userId, provider]);
}

async function loadSecret(userId: string, provider: ProviderId): Promise<Secret | null> {
  const db = await getDb();
  const r = await db.query<SecretRow>("select enc_key, auth_type from provider_keys where user_id = $1 and provider = $2", [userId, provider]);
  if (!r.rows.length) return null;
  try {
    return readSecret(r.rows[0]);
  } catch {
    const what = r.rows[0].auth_type === "oauth" ? "sign-in" : "key";
    throw new HttpError(500, `The stored ${provider} ${what} could not be decrypted. Was ENCRYPTION_KEY changed? Connect the account again.`);
  }
}

/** A pasted key (null for a sign-in). Used for Claude, which only takes keys. */
export async function getKey(userId: string, provider: ProviderId): Promise<string | null> {
  const secret = await loadSecret(userId, provider);
  return secret?.kind === "key" ? secret.key : null;
}

/** Everything an adapter needs to call the provider for this user. */
async function buildCtx(userId: string, provider: SourceId, secret: Secret): Promise<ProviderCtx> {
  const fetch = await providerFetch();
  const meta = ADAPTERS[provider].meta;
  const callbackUrl = callbackUrlFor(provider);
  if (secret.kind === "oauth") {
    if (!meta.mcp) throw new HttpError(400, `${meta.label} has no sign-in.`);
    let current = secret.signIn;
    const token = async (force: boolean) => {
      const r = await signInToken(userId, provider, current, force);
      current = r.signIn;
      return r.token;
    };
    const mcp = mcpClient({
      url: meta.mcp.url,
      fetch,
      headers: async () => ({ authorization: `Bearer ${await token(false)}` }),
      reauth: async () => token(true).then(() => true, () => false),
    });
    return { apiKey: "", auth: "oauth", fetch, callbackUrl, mcp };
  }
  if (meta.mcp?.keyHeader) {
    // Prospeo: the key is sent to its MCP server, which is what its free plan includes.
    const header = meta.mcp.keyHeader;
    const mcp = mcpClient({ url: meta.mcp.url, fetch, headers: async () => ({ [header]: secret.key }) });
    return { apiKey: secret.key, auth: "key", fetch, callbackUrl, mcp };
  }
  return { apiKey: secret.key, auth: "key", fetch, callbackUrl };
}

export async function getProviderCtx(userId: string, provider: SourceId): Promise<ProviderCtx | null> {
  const secret = await loadSecret(userId, provider);
  if (!secret || wrongMode(provider, secret)) return null;
  return buildCtx(userId, provider, secret);
}

export async function listProviders(userId: string): Promise<ProviderState[]> {
  const db = await getDb();
  const rows = (
    await db.query("select provider, enc_key, auth_type, key_hint, status, plan, message, credits, capabilities, last_tested_at from provider_keys where user_id = $1", [userId])
  ).rows;
  const byId = new Map(rows.map((r) => [r.provider as string, r]));
  const metas = [...DEFAULT_SOURCE_ORDER.map((id) => ({ ...ADAPTERS[id].meta, experimental: Boolean(ADAPTERS[id].meta.experimental) })), ANTHROPIC_META];
  return metas.map((m) => {
    const row = byId.get(m.id);
    // A connection that cannot be used in this mode shows as not working, whatever its last test said.
    const problem = row ? storedKeyProblem(m.id, row as SecretRow) : null;
    const meta = m as typeof m & { finds?: string; freePlan?: string; mcp?: { signIn: boolean }; keyStep?: boolean };
    return {
      id: m.id,
      label: m.label,
      keyLabel: m.keyLabel,
      keyHelp: m.keyHelp,
      connectUrl: m.connectUrl ?? null,
      connectName: m.connectName ?? null,
      docsUrl: m.docsUrl,
      role: m.role,
      finds: meta.finds ?? null,
      freePlan: meta.freePlan ?? null,
      signIn: Boolean(meta.mcp?.signIn),
      keyStep: meta.keyStep !== false,
      authType: row ? (row.auth_type === "oauth" ? "oauth" : "key") : null,
      optional: m.optional,
      experimental: m.experimental,
      capabilities: m.capabilities,
      creditUnit: m.creditUnit,
      connected: Boolean(row),
      keyHint: row?.key_hint ?? null,
      status: problem ? "error" : row ? (row.status as ProviderState["status"]) : "none",
      plan: problem ? null : (row?.plan ?? null),
      message: problem ?? row?.message ?? null,
      credits: problem ? null : (row?.credits ?? null),
      capabilityStatus: problem ? null : (row?.capabilities ?? null),
      lastTestedAt: row?.last_tested_at ? new Date(row.last_tested_at).toISOString() : null,
    };
  });
}

async function testAnthropic(apiKey: string): Promise<ConnectionInfo> {
  try {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const client = new Anthropic({ apiKey, maxRetries: 1, timeout: 15_000 });
    await client.models.list({ limit: 1 });
    return { ok: true, message: `Connected. Requests are read with ${env.anthropicModel}.` };
  } catch (e) {
    const status = (e as { status?: number }).status;
    if (status === 401) return { ok: false, message: "Anthropic rejected this API key." };
    return { ok: false, message: `Could not reach Anthropic: ${errorMessage(e)}` };
  }
}

/** Run "Test connection" and remember what it found. */
export async function testProvider(userId: string, provider: ProviderId): Promise<ConnectionInfo> {
  const secret = await loadSecret(userId, provider);
  if (!secret) throw new HttpError(400, "Connect this account first.");
  let info: ConnectionInfo;
  const misplaced = wrongMode(provider, secret);
  const what = secret.kind === "oauth" ? "sign-in" : "key";
  try {
    if (misplaced) info = { ok: false, message: misplaced }; // nothing is sent anywhere
    else if (provider === "anthropic") info = secret.kind === "key" ? await testAnthropic(secret.key) : { ok: false, message: "Claude needs an API key." };
    else if (isSourceId(provider)) {
      info = await ADAPTERS[provider].testConnection(await buildCtx(userId, provider, secret));
    } else throw new HttpError(400, "Unknown provider.");
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const unreachable = e instanceof ProviderError && e.kind === "network";
    info = { ok: false, unreachable, message: unreachable ? `${e.message} The ${what} is saved but could not be checked. Use "Test connection" to try again.` : errorMessage(e) };
  }
  const db = await getDb();
  await db.query(
    `update provider_keys set status = $3, plan = $4, message = $5, credits = $6::jsonb, capabilities = $7::jsonb, last_tested_at = now(), updated_at = now()
     where user_id = $1 and provider = $2`,
    [userId, provider, info.ok ? "ok" : "error", info.plan ?? null, info.message, j(info.credits ?? null), j(info.capabilities ?? null)],
  );
  return info;
}

/** Fresh credit balances for the cost check. Failures are reported as "unknown", never thrown. */
export async function fetchCredits(userId: string, providers: SourceId[]): Promise<Partial<Record<SourceId, CreditInfo | null>>> {
  const out: Partial<Record<SourceId, CreditInfo | null>> = {};
  await Promise.all(
    providers.map(async (id) => {
      try {
        const ctx = await getProviderCtx(userId, id);
        out[id] = ctx ? await ADAPTERS[id].getCredits(ctx) : null;
      } catch {
        out[id] = null;
      }
      if (out[id]) {
        const db = await getDb();
        await db.query("update provider_keys set credits = $3::jsonb, updated_at = now() where user_id = $1 and provider = $2", [userId, id, j(out[id])]);
      }
    }),
  );
  return out;
}

export type UserSettings = {
  /** Order sources are tried in. Disconnected sources are skipped. */
  sourceOrder: SourceId[];
  verifyEmails: boolean;
  skipContactedCompanies: boolean;
};

export const DEFAULT_SETTINGS: UserSettings = { sourceOrder: DEFAULT_SOURCE_ORDER, verifyEmails: true, skipContactedCompanies: false };

/**
 * A saved order that predates a source gets that source at its default place (Clay, free
 * people search, goes first), not at the end.
 */
export function withNewSources(saved: SourceId[]): SourceId[] {
  const order = [...new Set(saved)];
  DEFAULT_SOURCE_ORDER.forEach((id, i) => {
    if (order.includes(id)) return;
    // Right after the furthest-down source that comes before it by default.
    const at = Math.max(-1, ...DEFAULT_SOURCE_ORDER.slice(0, i).map((x) => order.indexOf(x))) + 1;
    order.splice(at, 0, id);
  });
  return order;
}

export async function getSettings(userId: string): Promise<UserSettings> {
  const db = await getDb();
  const r = await db.query<{ settings: Partial<UserSettings> }>("select settings from user_settings where user_id = $1", [userId]);
  const s = r.rows[0]?.settings ?? {};
  const order = withNewSources((Array.isArray(s.sourceOrder) ? s.sourceOrder : []).filter((x): x is SourceId => typeof x === "string" && isSourceId(x)));
  return {
    sourceOrder: order,
    verifyEmails: typeof s.verifyEmails === "boolean" ? s.verifyEmails : DEFAULT_SETTINGS.verifyEmails,
    skipContactedCompanies: typeof s.skipContactedCompanies === "boolean" ? s.skipContactedCompanies : DEFAULT_SETTINGS.skipContactedCompanies,
  };
}

export async function saveSettings(userId: string, patch: Partial<UserSettings>): Promise<UserSettings> {
  const current = await getSettings(userId);
  const next: UserSettings = { ...current, ...patch };
  next.sourceOrder = withNewSources([...new Set((next.sourceOrder ?? []).filter(isSourceId))]);
  const db = await getDb();
  await db.query(
    `insert into user_settings (user_id, settings, updated_at) values ($1, $2::jsonb, now())
     on conflict (user_id) do update set settings = excluded.settings, updated_at = now()`,
    [userId, j(next)],
  );
  return next;
}

/** Connected sources, in the user's preferred order. */
export async function connectedSources(userId: string): Promise<SourceId[]> {
  const db = await getDb();
  const rows = (await db.query<{ provider: string; enc_key: string; auth_type: string }>("select provider, enc_key, auth_type from provider_keys where user_id = $1", [userId])).rows;
  // Connections that cannot be used in this mode do not count as connected.
  const have = new Set(rows.filter((r) => !storedKeyProblem(r.provider, r)).map((r) => r.provider));
  const settings = await getSettings(userId);
  return settings.sourceOrder.filter((id) => have.has(id));
}
