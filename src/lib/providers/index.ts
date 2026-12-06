import { env } from "../env";
import { SOURCE_IDS, type SourceId } from "../plan/schema";
import { apollo } from "./apollo";
import { hunter } from "./hunter";
import { outscraper } from "./outscraper";
import { pdl } from "./pdl";
import { signalhire } from "./signalhire";
import type { FetchLike, ProviderAdapter } from "./types";
import { zoominfo } from "./zoominfo";

/**
 * Every data source the app can use. Clay is deliberately absent from v1: it has no
 * simple official REST API for this job (the spec allows skipping it). Outreach.io is an
 * export target for a later phase, not a data source.
 */
export const ADAPTERS: Record<SourceId, ProviderAdapter> = { apollo, hunter, signalhire, pdl, outscraper, zoominfo };

export const DEFAULT_SOURCE_ORDER: SourceId[] = ["apollo", "hunter", "signalhire", "pdl", "zoominfo", "outscraper"];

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
