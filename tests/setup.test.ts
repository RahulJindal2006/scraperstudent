/**
 * Deployment setup: a missing or wrong setting is reported in words the person deploying
 * can act on, and data made in demo mode never counts in a real run on the same database.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cacheGet, cachePut } from "@/lib/cache";
import { decryptSecret, encryptionReady, encryptSecret } from "@/lib/crypto";
import { getDb, resetDbForTests } from "@/lib/db";
import { env } from "@/lib/env";
import { HttpError } from "@/lib/errors";
import { h1bDatasetLoaded, h1bDatasetSummary, lookupSponsor, upsertH1bRows } from "@/lib/h1b";
import { connectedSources, getProviderCtx, listProviders, saveKey, testProvider } from "@/lib/providers/keys";
import { readyToSearch } from "@/lib/providers/ready";
import { sandboxCalls } from "@/lib/sandbox";
import { demoH1bRows } from "@/lib/sandbox/data";
import { freshWorld } from "./helpers";

const KEYS = ["DEMO_MODE", "DATABASE_URL", "VERCEL", "VITEST", "AUTH_MODE", "ENCRYPTION_KEY", "INNGEST_EVENT_KEY", "INNGEST_DEV", "RUN_MODE"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));

afterEach(async () => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await resetDbForTests();
});

describe("demo data stays out of real runs", () => {
  it("ignores the invented H-1B employers once demo mode is off", async () => {
    await freshWorld(); // loads the demo employers, as demo mode does on first use
    const db = await getDb();
    const demoEmployer = demoH1bRows().find((r) => r.approvals > 0)!.name;
    expect(await h1bDatasetLoaded(db)).toBe(true);
    expect((await lookupSponsor(db, demoEmployer)).kind).toBe("yes");

    delete process.env.DEMO_MODE;
    // Same database, now used for real: the data counts as "not loaded", so US employers are
    // labelled "Verify" instead of being wrongly dropped as non-sponsors.
    expect(await h1bDatasetLoaded(db)).toBe(false);
    expect(await h1bDatasetSummary(db)).toEqual([]);
    expect((await lookupSponsor(db, demoEmployer)).kind).toBe("none");

    await upsertH1bRows(db, [{ name: "Real Employer Inc", fiscalYear: 2025, approvals: 12, source: "USCIS" }]);
    expect(await h1bDatasetLoaded(db)).toBe(true);
    expect((await lookupSponsor(db, "Real Employer Inc")).kind).toBe("yes");
    expect((await h1bDatasetSummary(db)).map((s) => s.source)).toEqual(["USCIS"]);
  });

  it("keeps demo answers and real answers on separate cache shelves", async () => {
    const user = await freshWorld();
    const db = await getDb();
    await cachePut(db, user.id, "apollo", "companies", "same-question", { from: "demo" });

    delete process.env.DEMO_MODE;
    expect(await cacheGet(db, user.id, "apollo", "companies", "same-question", 30)).toBeNull();
    await cachePut(db, user.id, "apollo", "companies", "same-question", { from: "real" });
    expect(await cacheGet(db, user.id, "apollo", "companies", "same-question", 30)).toEqual({ from: "real" });

    process.env.DEMO_MODE = "1";
    expect(await cacheGet(db, user.id, "apollo", "companies", "same-question", 30)).toEqual({ from: "demo" });
  });
});

describe("keys saved in demo mode", () => {
  it("stop counting, and are never sent, once demo mode is off", async () => {
    const user = await freshWorld(); // demo-apollo and demo-hunter, both tested fine
    expect(readyToSearch(await listProviders(user.id))).toBe(true);
    expect(await connectedSources(user.id)).toEqual(["apollo", "hunter"]);

    delete process.env.DEMO_MODE;
    const real = await listProviders(user.id);
    const apollo = real.find((p) => p.id === "apollo")!;
    expect(apollo).toMatchObject({ connected: true, status: "error", credits: null, capabilityStatus: null });
    expect(apollo.message).toMatch(/pretend key from demo mode/);
    expect(readyToSearch(real)).toBe(false); // so the app opens on "Connect your accounts" again
    expect(await connectedSources(user.id)).toEqual([]);
    expect(await getProviderCtx(user.id, "apollo")).toBeNull();

    // Back in demo mode nothing was lost.
    process.env.DEMO_MODE = "1";
    expect(readyToSearch(await listProviders(user.id))).toBe(true);
    expect(await getProviderCtx(user.id, "apollo")).not.toBeNull();
  });

  it("are refused on the spot when pasted into a real copy, without calling the service", async () => {
    const user = await freshWorld();
    delete process.env.DEMO_MODE;
    const before = sandboxCalls().length;
    await saveKey(user.id, "hunter", "demo-hunter");
    const result = await testProvider(user.id, "hunter"); // would hang on the network if it tried
    expect(result).toMatchObject({ ok: false });
    expect(result.message).toMatch(/pretend key from demo mode/);
    expect(sandboxCalls().length).toBe(before);
  });

  it("a real key is kept but not used while demo mode is on", async () => {
    const user = await freshWorld();
    const before = sandboxCalls().length;
    await saveKey(user.id, "apollo", "a-real-looking-apollo-key-123");
    const result = await testProvider(user.id, "apollo");
    expect(result).toMatchObject({ ok: false });
    expect(result.message).toMatch(/Demo mode only uses the pretend keys/);
    expect(sandboxCalls().length).toBe(before);
    expect(await connectedSources(user.id)).toEqual(["hunter"]);
  });
});

describe("setup problems are explained", () => {
  it("says the database setting is missing on a serverless host", async () => {
    await resetDbForTests();
    process.env.VERCEL = "1";
    delete process.env.DATABASE_URL;
    const err = await getDb().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 503 });
    expect((err as Error).message).toMatch(/DATABASE_URL is not set.*Transaction pooler/);
  });

  it("says why a database could not be opened, without repeating the password", async () => {
    await resetDbForTests();
    process.env.DATABASE_URL = "postgres://postgres:secret-pw@127.0.0.1:9/postgres"; // nothing listens there
    const err = await getDb().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).toMatchObject({ status: 503 });
    expect((err as Error).message).toMatch(/^The database could not be opened: .+ Check DATABASE_URL/);
    expect((err as Error).message).not.toContain("secret-pw");
  });

  it("says the encryption key is missing instead of failing with a mystery error", () => {
    delete process.env.VITEST;
    delete process.env.AUTH_MODE;
    delete process.env.ENCRYPTION_KEY;
    try {
      expect(encryptionReady()).toBe(false);
      let thrown: unknown;
      try {
        encryptSecret("abc");
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(HttpError);
      expect((thrown as Error).message).toMatch(/ENCRYPTION_KEY is not set/);

      process.env.ENCRYPTION_KEY = "any long random text works here";
      expect(encryptionReady()).toBe(true);
      expect(decryptSecret(encryptSecret("abc"))).toBe("abc");
    } finally {
      process.env.VITEST = saved.VITEST ?? "true";
    }
  });

  it("says background jobs are not connected on Vercel until Inngest is added", () => {
    delete process.env.RUN_MODE;
    delete process.env.INNGEST_EVENT_KEY;
    delete process.env.INNGEST_DEV;
    process.env.VERCEL = "1";
    expect(env.runMode).toBe("inngest");
    expect(env.runnerProblem).toMatch(/Install the Inngest integration/);
    process.env.INNGEST_EVENT_KEY = "evt_test";
    expect(env.runnerProblem).toBeNull();
  });
});
