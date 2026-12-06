/**
 * Storage for each user's own provider keys. Keys are encrypted at rest, decrypted only
 * here on the server, and never sent back to the browser (only a "••••abcd" hint is).
 */
import { decryptSecret, encryptSecret, keyHint } from "../crypto";
import { getDb, j } from "../db";
import { env } from "../env";
import { errorMessage, HttpError } from "../errors";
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
  if (key.length < 6) throw new HttpError(400, "That key looks too short.");
  const db = await getDb();
  await db.query(
    `insert into provider_keys (user_id, provider, enc_key, key_hint, status, plan, message, credits, capabilities, last_tested_at, updated_at)
     values ($1, $2, $3, $4, 'untested', null, null, null, null, null, now())
     on conflict (user_id, provider) do update
       set enc_key = excluded.enc_key, key_hint = excluded.key_hint, status = 'untested', plan = null, message = null,
           credits = null, capabilities = null, last_tested_at = null, updated_at = now()`,
    [userId, provider, encryptSecret(key), keyHint(key)],
  );
}

/** The pretend keys that demo mode accepts all start like this. No real provider issues keys that do. */
const isDemoKey = (key: string) => key.startsWith("demo-");

/**
 * Demo mode and real use can share one database (try it in demo mode, then switch it off).
 * A key saved in one mode is useless in the other, so it is reported as not working and is
 * never sent: a pretend key never reaches a real service, and a real key never leaves storage
 * while demo mode is on. Claude is not simulated, so its key works in both.
 */
function wrongMode(provider: string, key: string): string | null {
  if (provider === "anthropic") return null;
  if (env.demoMode && !isDemoKey(key)) return "Demo mode only uses the pretend keys, so this key is not used while demo mode is on. It is kept for when demo mode is switched off.";
  if (!env.demoMode && isDemoKey(key)) return "This is a pretend key from demo mode. Replace it with the key from your real account.";
  return null;
}

/** Why a stored key cannot be used right now, or null when it can. Never throws. */
function storedKeyProblem(provider: string, encKey: string): string | null {
  let key: string;
  try {
    key = decryptSecret(encKey);
  } catch {
    return "This key can no longer be read (was ENCRYPTION_KEY changed?). Connect the account again.";
  }
  return wrongMode(provider, key);
}

export async function deleteKey(userId: string, provider: ProviderId): Promise<void> {
  const db = await getDb();
  await db.query("delete from provider_keys where user_id = $1 and provider = $2", [userId, provider]);
}

export async function getKey(userId: string, provider: ProviderId): Promise<string | null> {
  const db = await getDb();
  const r = await db.query<{ enc_key: string }>("select enc_key from provider_keys where user_id = $1 and provider = $2", [userId, provider]);
  if (!r.rows.length) return null;
  try {
    return decryptSecret(r.rows[0].enc_key);
  } catch {
    throw new HttpError(500, `The stored ${provider} key could not be decrypted. Was ENCRYPTION_KEY changed? Re-enter the key in Settings.`);
  }
}

export async function getProviderCtx(userId: string, provider: SourceId): Promise<ProviderCtx | null> {
  const apiKey = await getKey(userId, provider);
  if (!apiKey || wrongMode(provider, apiKey)) return null;
  return { apiKey, fetch: await providerFetch(), callbackUrl: callbackUrlFor(provider) };
}

export async function listProviders(userId: string): Promise<ProviderState[]> {
  const db = await getDb();
  const rows = (await db.query("select provider, enc_key, key_hint, status, plan, message, credits, capabilities, last_tested_at from provider_keys where user_id = $1", [userId])).rows;
  const byId = new Map(rows.map((r) => [r.provider as string, r]));
  const metas = [...DEFAULT_SOURCE_ORDER.map((id) => ({ ...ADAPTERS[id].meta, experimental: Boolean(ADAPTERS[id].meta.experimental) })), ANTHROPIC_META];
  return metas.map((m) => {
    const row = byId.get(m.id);
    // A key that cannot be used in this mode shows as not working, whatever its last test said.
    const problem = row ? storedKeyProblem(m.id, row.enc_key as string) : null;
    return {
      id: m.id,
      label: m.label,
      keyLabel: m.keyLabel,
      keyHelp: m.keyHelp,
      connectUrl: m.connectUrl ?? null,
      connectName: m.connectName ?? null,
      docsUrl: m.docsUrl,
      role: m.role,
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
  const apiKey = await getKey(userId, provider);
  if (!apiKey) throw new HttpError(400, "Add a key first.");
  let info: ConnectionInfo;
  const misplaced = wrongMode(provider, apiKey);
  try {
    if (misplaced) info = { ok: false, message: misplaced }; // nothing is sent anywhere
    else if (provider === "anthropic") info = await testAnthropic(apiKey);
    else if (isSourceId(provider)) {
      info = await ADAPTERS[provider].testConnection({ apiKey, fetch: await providerFetch(), callbackUrl: callbackUrlFor(provider) });
    } else throw new HttpError(400, "Unknown provider.");
  } catch (e) {
    if (e instanceof HttpError) throw e;
    const unreachable = e instanceof ProviderError && e.kind === "network";
    info = { ok: false, unreachable, message: unreachable ? `${e.message} The key is saved but could not be checked. Use "Test connection" to try again.` : errorMessage(e) };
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

export async function getSettings(userId: string): Promise<UserSettings> {
  const db = await getDb();
  const r = await db.query<{ settings: Partial<UserSettings> }>("select settings from user_settings where user_id = $1", [userId]);
  const s = r.rows[0]?.settings ?? {};
  const order = (Array.isArray(s.sourceOrder) ? s.sourceOrder : []).filter((x): x is SourceId => typeof x === "string" && isSourceId(x));
  for (const id of DEFAULT_SOURCE_ORDER) if (!order.includes(id)) order.push(id);
  return {
    sourceOrder: order,
    verifyEmails: typeof s.verifyEmails === "boolean" ? s.verifyEmails : DEFAULT_SETTINGS.verifyEmails,
    skipContactedCompanies: typeof s.skipContactedCompanies === "boolean" ? s.skipContactedCompanies : DEFAULT_SETTINGS.skipContactedCompanies,
  };
}

export async function saveSettings(userId: string, patch: Partial<UserSettings>): Promise<UserSettings> {
  const current = await getSettings(userId);
  const next: UserSettings = { ...current, ...patch };
  next.sourceOrder = [...new Set((next.sourceOrder ?? []).filter(isSourceId))];
  for (const id of DEFAULT_SOURCE_ORDER) if (!next.sourceOrder.includes(id)) next.sourceOrder.push(id);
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
  const rows = (await db.query<{ provider: string; enc_key: string }>("select provider, enc_key from provider_keys where user_id = $1", [userId])).rows;
  // Keys that cannot be used in this mode do not count as connected.
  const have = new Set(rows.filter((r) => !storedKeyProblem(r.provider, r.enc_key)).map((r) => r.provider));
  const settings = await getSettings(userId);
  return settings.sourceOrder.filter((id) => have.has(id));
}
