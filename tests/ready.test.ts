import { describe, expect, it } from "vitest";
import { canFindPeople, readyToSearch } from "@/lib/providers/ready";
import type { ProviderState } from "@/lib/providers/keys";

type Conn = Pick<ProviderState, "connected" | "status" | "capabilities" | "capabilityStatus">;

const apollo: Conn = { connected: true, status: "ok", capabilities: ["companies", "people", "email"], capabilityStatus: { people: { ok: true }, email: { ok: true } } };

describe("when searching can start", () => {
  it("needs a connected source", () => {
    expect(canFindPeople(apollo)).toBe(true);
    expect(canFindPeople({ ...apollo, connected: false, status: "none", capabilityStatus: null })).toBe(false);
    expect(readyToSearch([])).toBe(false);
  });

  it("does not count a key that failed its test", () => {
    expect(canFindPeople({ ...apollo, status: "error" })).toBe(false);
  });

  it("does not count a source whose plan blocks people search", () => {
    const blocked: Conn = { ...apollo, capabilityStatus: { people: { ok: false, reason: "Apollo refused this for your key." }, email: { ok: true } } };
    expect(canFindPeople(blocked)).toBe(false);
    // ...but a second source that can search is enough.
    const hunter: Conn = { connected: true, status: "ok", capabilities: ["companies", "people", "email", "verify"], capabilityStatus: { people: { ok: true } } };
    expect(readyToSearch([blocked, hunter])).toBe(true);
  });

  it("does not count sources that cannot search for people at all", () => {
    const outscraper: Conn = { connected: true, status: "ok", capabilities: ["inbox"], capabilityStatus: { inbox: { ok: true } } };
    const claude: Conn = { connected: true, status: "ok", capabilities: [], capabilityStatus: null };
    expect(readyToSearch([outscraper, claude])).toBe(false);
  });

  it("counts a saved key that has not been tested yet", () => {
    expect(canFindPeople({ ...apollo, status: "untested", capabilityStatus: null })).toBe(true);
  });
});

describe("when a service cannot be reached", () => {
  it("names the service and reports a network failure, not a bad key", async () => {
    const { request } = await import("@/lib/providers/http");
    const { ProviderError } = await import("@/lib/providers/types");
    const down = async () => {
      throw new TypeError("fetch failed");
    };
    const err = await request("hunter", down, "https://api.hunter.io/v2/account", { retries: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: "network", message: "Could not reach Hunter: fetch failed." });
  });
});
