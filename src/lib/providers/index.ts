import { env } from "../env";
import { SOURCE_IDS, type SourceId } from "../plan/schema";
import { apollo } from "./apollo";
import { clay } from "./clay";
import { hunter } from "./hunter";
import { outscraper } from "./outscraper";
import { pdl } from "./pdl";
import { prospeo } from "./prospeo";
import { signalhire } from "./signalhire";
import type { FetchLike, ProviderAdapter } from "./types";
import { zoominfo } from "./zoominfo";

/**
 * Every data source the app can use. Apollo, Hunter, Clay and Prospeo can be connected by
 * signing in on their own sites (their official MCP servers); the rest take a pasted key.
 * Outreach.io is an export target for a later phase, not a data source.
 */
export const ADAPTERS: Record<SourceId, ProviderAdapter> = { apollo, hunter, clay, prospeo, signalhire, pdl, outscraper, zoominfo };

/**
 * The order sources are tried in. Clay comes first because its people search is free;
 * Hunter and Prospeo then find the emails; Apollo follows because its free plan blocks
 * search through apps.
 */
export const DEFAULT_SOURCE_ORDER: SourceId[] = ["clay", "apollo", "hunter", "prospeo", "signalhire", "pdl", "zoominfo", "outscraper"];

/** Sources that can be connected by signing in on the provider's own site. */
export const SIGN_IN_SOURCES: SourceId[] = DEFAULT_SOURCE_ORDER.filter((id) => ADAPTERS[id].meta.mcp?.signIn);

export function isSourceId(x: string): x is SourceId {
  return (SOURCE_IDS as readonly string[]).includes(x);
}

let override: FetchLike | null = null;

/** Tests: route provider calls somewhere else. Pass null to restore. */
export function setProviderFetch(f: FetchLike | null): void {
  override = f;
}

/** The fetch used for provider calls: the local sandbox in demo mode, the network otherwise. */
export async function providerFetch(): Promise<FetchLike> {
  if (override) return override;
  if (env.demoMode) {
    const { sandboxFetch } = await import("../sandbox");
    return sandboxFetch;
  }
  return (url, init) => fetch(url, init);
}
