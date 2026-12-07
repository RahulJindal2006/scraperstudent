/**
 * "Sign in with Apollo / Hunter / Clay / Prospeo".
 *
 * Each provider runs an official MCP server protected by standard OAuth 2.1 sign-in. The
 * flow is the one every MCP app uses:
 *
 *   1. Find the provider's sign-in server from the MCP server's published metadata.
 *   2. Register this app with it (Dynamic Client Registration), once per return address.
 *   3. Send the user to the provider's own sign-in page with a one-time PKCE challenge.
 *   4. The provider sends the user back with a code, which is swapped for an access token
 *      and a refresh token. Both are stored encrypted, like a pasted key.
 *
 * The user's password is only ever typed on the provider's site. This app never sees it.
 * Demo mode replaces steps 1-4 with a pretend sign-in page and pretend tokens.
 */
import { randomBytes } from "node:crypto";
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
  type OAuthServerInfo,
} from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { decryptSecret, encryptSecret } from "../crypto";
import { getDb } from "../db";
import { env } from "../env";
import { errorMessage, HttpError } from "../errors";
import type { SourceId } from "../plan/schema";
import { ADAPTERS, providerFetch } from "../providers";
import { ProviderError, type FetchLike } from "../providers/types";

/** What is stored (encrypted) in provider_keys.enc_key for a sign-in. */
export type SignIn = {
  kind: "oauth";
  access_token: string;
  refresh_token?: string | null;
  /** Milliseconds since 1970, or null when the provider gave no expiry. */
  expires_at?: number | null;
  scope?: string | null;
  /** The return address the app was registered with, to find the registration again for refreshes. */
  redirect_uri: string;
  /** Made in demo mode: pretend tokens that only the demo sandbox accepts. */
  demo?: boolean;
};

/** A sign-in started longer ago than this cannot be finished. */
const PENDING_TTL_MS = 30 * 60_000;

export function parseSignIn(plain: string): SignIn | null {
  try {
    const v = JSON.parse(plain);
    return v && v.kind === "oauth" && typeof v.access_token === "string" ? (v as SignIn) : null;
  } catch {
    return null;
  }
}

export function canSignIn(provider: string): provider is SourceId {
  return provider in ADAPTERS && Boolean(ADAPTERS[provider as SourceId].meta.mcp?.signIn);
}

function label(provider: SourceId): string {
  return ADAPTERS[provider].meta.label;
}

export function redirectUriFor(origin: string, provider: SourceId): string {
  return `${origin.replace(/\/$/, "")}/api/connect/${provider}/callback`;
}

async function signInFetch(): Promise<FetchLike> {
  return providerFetch();
}

/** The scopes to ask for: the ones the MCP server says it needs. */
function scopeFor(info: OAuthServerInfo): string | undefined {
  const scopes = info.resourceMetadata?.scopes_supported ?? info.authorizationServerMetadata?.scopes_supported;
  return scopes?.length ? scopes.join(" ") : undefined;
}

function resourceFor(info: OAuthServerInfo): URL | undefined {
  return info.resourceMetadata?.resource ? new URL(info.resourceMetadata.resource) : undefined;
}

async function discover(provider: SourceId, fetchFn: FetchLike): Promise<OAuthServerInfo> {
  let info: OAuthServerInfo;
  try {
    info = await discoverOAuthServerInfo(ADAPTERS[provider].meta.mcp!.url, { fetchFn: fetchFn as never });
  } catch (e) {
    throw new HttpError(502, `Could not reach ${label(provider)}'s sign-in service: ${errorMessage(e)}. Try again in a minute.`);
  }
  // Without published metadata the library would guess addresses; better to stop and say so.
  if (!info.authorizationServerMetadata) {
    throw new HttpError(502, `Could not reach ${label(provider)}'s sign-in service (it did not publish its sign-in details). Try again in a minute.`);
  }
  return info;
}

/** "You can paste a key instead" only for sites that issue keys. */
function keyHint(provider: SourceId): string {
  return ADAPTERS[provider].meta.keyStep === false ? "" : ` You can paste a ${label(provider)} key instead.`;
}

/** This app's registration with the provider's sign-in server, made on first use and then reused. */
async function clientFor(provider: SourceId, redirectUri: string, info: OAuthServerInfo, fetchFn: FetchLike): Promise<OAuthClientInformationMixed> {
  const db = await getDb();
  const row = (await db.query<{ enc_client: string }>("select enc_client from oauth_clients where provider = $1 and redirect_uri = $2", [provider, redirectUri])).rows[0];
  if (row) {
    try {
      const saved = JSON.parse(decryptSecret(row.enc_client)) as OAuthClientInformationMixed & { client_secret_expires_at?: number };
      const expires = saved.client_secret_expires_at;
      if (!expires || expires * 1000 > Date.now() + 60_000) return saved;
    } catch {
      /* unreadable (ENCRYPTION_KEY changed): register again */
    }
  }
  const metadata = info.authorizationServerMetadata;
  const methods = metadata?.token_endpoint_auth_methods_supported;
  const authMethod = !methods || methods.includes("none") ? "none" : methods.includes("client_secret_post") ? "client_secret_post" : methods[0];
  let client: OAuthClientInformationMixed;
  try {
    client = await registerClient(info.authorizationServerUrl, {
      metadata,
      clientMetadata: {
        client_name: "ScraperStudent",
        client_uri: new URL(redirectUri).origin,
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: authMethod,
        scope: scopeFor(info),
      },
      fetchFn: fetchFn as never,
    });
  } catch (e) {
    throw new HttpError(502, `${label(provider)} would not register this app for sign-in: ${errorMessage(e)}.${keyHint(provider)}`);
  }
  await db.query(
    `insert into oauth_clients (provider, redirect_uri, enc_client) values ($1, $2, $3)
     on conflict (provider, redirect_uri) do update set enc_client = excluded.enc_client, created_at = now()`,
    [provider, redirectUri, encryptSecret(JSON.stringify(client))],
  );
  return client;
}

/**
 * Step 1-3. Returns the address of the provider's sign-in page (or, in demo mode, the
 * pretend one) for the browser to open.
 */
export async function beginSignIn(userId: string, provider: SourceId, origin: string): Promise<string> {
  if (!canSignIn(provider)) throw new HttpError(400, `${label(provider)} does not offer a sign-in. Paste a key instead.`);
  const redirectUri = redirectUriFor(origin, provider);
  const db = await getDb();
  await db.query("delete from oauth_pending where created_at < $1", [new Date(Date.now() - 2 * PENDING_TTL_MS)]);
  const state = randomBytes(24).toString("base64url");

  if (env.demoMode) {
    await db.query("insert into oauth_pending (state, user_id, provider, redirect_uri, enc_verifier) values ($1, $2, $3, $4, $5)", [
      state,
      userId,
      provider,
      redirectUri,
      encryptSecret("demo"),
    ]);
    return `${origin.replace(/\/$/, "")}/connect/demo-sign-in?provider=${provider}&state=${encodeURIComponent(state)}`;
  }

  const fetchFn = await signInFetch();
  const info = await discover(provider, fetchFn);
  const client = await clientFor(provider, redirectUri, info, fetchFn);
  let started: { authorizationUrl: URL; codeVerifier: string };
  try {
    started = await startAuthorization(info.authorizationServerUrl, {
      metadata: info.authorizationServerMetadata,
      clientInformation: client,
      redirectUrl: redirectUri,
      scope: scopeFor(info),
      state,
      resource: resourceFor(info),
    });
  } catch (e) {
    throw new HttpError(502, `Could not start the ${label(provider)} sign-in: ${errorMessage(e)}`);
  }
  await db.query("insert into oauth_pending (state, user_id, provider, redirect_uri, enc_verifier) values ($1, $2, $3, $4, $5)", [
    state,
    userId,
    provider,
    redirectUri,
    encryptSecret(started.codeVerifier),
  ]);
  return started.authorizationUrl.toString();
}

function fromTokens(tokens: OAuthTokens, redirectUri: string, previous?: SignIn): SignIn {
  return {
    kind: "oauth",
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? previous?.refresh_token ?? null,
    expires_at: typeof tokens.expires_in === "number" ? Date.now() + tokens.expires_in * 1000 : null,
    scope: tokens.scope ?? previous?.scope ?? null,
    redirect_uri: redirectUri,
  };
}

/** Store a sign-in in place of a key. */
export async function saveSignIn(userId: string, provider: SourceId, signIn: SignIn): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into provider_keys (user_id, provider, enc_key, key_hint, auth_type, status, plan, message, credits, capabilities, last_tested_at, updated_at)
     values ($1, $2, $3, 'Signed in', 'oauth', 'untested', null, null, null, null, null, now())
     on conflict (user_id, provider) do update
       set enc_key = excluded.enc_key, key_hint = excluded.key_hint, auth_type = 'oauth', status = 'untested', plan = null, message = null,
           credits = null, capabilities = null, last_tested_at = null, updated_at = now()`,
    [userId, provider, encryptSecret(JSON.stringify(signIn))],
  );
}

/** Step 4: the provider sent the user back. Swap the code for tokens and store them. */
export async function finishSignIn(userId: string, provider: SourceId, state: string, code: string): Promise<void> {
  const db = await getDb();
  const row = (
    await db.query<{ user_id: string; provider: string; redirect_uri: string; enc_verifier: string; created_at: Date }>(
      "delete from oauth_pending where state = $1 returning user_id, provider, redirect_uri, enc_verifier, created_at",
      [state],
    )
  ).rows[0];
  if (!row) throw new HttpError(400, "This sign-in link has already been used or has expired. Start the sign-in again.");
  if (row.user_id !== userId || row.provider !== provider) {
    throw new HttpError(400, "This sign-in was started from a different ScraperStudent account. Start it again from the Connect page.");
  }
  if (Date.now() - new Date(row.created_at).getTime() > PENDING_TTL_MS) throw new HttpError(400, "This sign-in took too long and has expired. Start it again.");
  const verifier = decryptSecret(row.enc_verifier);

  if (env.demoMode) {
    if (verifier !== "demo" || code !== "demo") throw new HttpError(400, "This pretend sign-in could not be finished. Start it again.");
    await saveSignIn(userId, provider, { kind: "oauth", access_token: `demo-${provider}`, redirect_uri: row.redirect_uri, demo: true });
    return;
  }

  const fetchFn = await signInFetch();
  const info = await discover(provider, fetchFn);
  const client = await clientFor(provider, row.redirect_uri, info, fetchFn);
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(info.authorizationServerUrl, {
      metadata: info.authorizationServerMetadata,
      clientInformation: client,
      authorizationCode: code,
      codeVerifier: verifier,
      redirectUri: row.redirect_uri,
      resource: resourceFor(info),
      fetchFn: fetchFn as never,
    });
  } catch (e) {
    throw new HttpError(502, `${label(provider)} did not finish the sign-in: ${errorMessage(e)}. Try signing in again.`);
  }
  await saveSignIn(userId, provider, fromTokens(tokens, row.redirect_uri));
}

/**
 * A usable access token. Refreshes it (and stores the new one) when it has expired or is
 * about to, or when `force` is set because the provider just refused it.
 */
export async function signInToken(userId: string, provider: SourceId, signIn: SignIn, force = false): Promise<{ token: string; signIn: SignIn }> {
  const expiring = typeof signIn.expires_at === "number" && signIn.expires_at - 60_000 < Date.now();
  if (signIn.demo || (!force && !expiring)) return { token: signIn.access_token, signIn };
  const expired = new ProviderError(provider, "auth", `Your ${label(provider)} sign-in has expired. Sign in to ${label(provider)} again on the Connect page.`);
  if (!signIn.refresh_token) throw expired;

  const fetchFn = await signInFetch();
  let next: SignIn;
  try {
    const info = await discover(provider, fetchFn);
    const client = await clientFor(provider, signIn.redirect_uri, info, fetchFn);
    const tokens = await refreshAuthorization(info.authorizationServerUrl, {
      metadata: info.authorizationServerMetadata,
      clientInformation: client,
      refreshToken: signIn.refresh_token,
      resource: resourceFor(info),
      fetchFn: fetchFn as never,
    });
    next = fromTokens(tokens, signIn.redirect_uri, signIn);
  } catch (e) {
    if (e instanceof TypeError || /fetch failed|ECONN|ETIMEDOUT|network|Could not reach/i.test(errorMessage(e))) {
      throw new ProviderError(provider, "network", `Could not reach ${label(provider)} to renew the sign-in: ${errorMessage(e)}.`);
    }
    throw expired;
  }
  const db = await getDb();
  await db.query("update provider_keys set enc_key = $3, updated_at = now() where user_id = $1 and provider = $2 and auth_type = 'oauth'", [
    userId,
    provider,
    encryptSecret(JSON.stringify(next)),
  ]);
  return { token: next.access_token, signIn: next };
}
