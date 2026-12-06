/**
 * Connection-state helpers with no server dependencies, so the browser and the tests
 * can both use them.
 */
import type { ProviderState } from "./keys";

type Connection = Pick<ProviderState, "connected" | "status" | "capabilities" | "capabilityStatus">;

/**
 * Can this source find recruiters right now? Searching can start once one source can.
 * A source counts only if it is connected, its last test did not fail, it offers people
 * search at all, and the provider has not said the user's plan blocks it.
 */
export function canFindPeople(p: Connection): boolean {
  if (!p.connected || p.status === "error") return false;
  if (!p.capabilities.includes("people")) return false;
  return p.capabilityStatus?.people?.ok !== false;
}

/** True when at least one connected source can find recruiters. */
export function readyToSearch(providers: Connection[]): boolean {
  return providers.some(canFindPeople);
}
