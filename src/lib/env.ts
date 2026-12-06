/**
 * All environment access goes through here so the rest of the code never reads
 * process.env directly. Values are read lazily (tests change them between cases).
 */

function get(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

export const env = {
  get databaseUrl(): string {
    return get("DATABASE_URL") ?? "pglite://.data/pglite";
  },
  get databaseCaCert(): string | undefined {
    return get("DATABASE_CA_CERT");
  },
  get supabaseUrl(): string | undefined {
    return get("NEXT_PUBLIC_SUPABASE_URL");
  },
  get supabaseKey(): string | undefined {
    return get("NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY") ?? get("NEXT_PUBLIC_SUPABASE_ANON_KEY");
  },
  /** "supabase" when Supabase is configured, "dev" for a single local user, otherwise "none". */
  get authMode(): "supabase" | "dev" | "none" {
    if (this.supabaseUrl && this.supabaseKey) return "supabase";
    // The local single-user mode is refused on Vercel: it has no login at all.
    if (get("AUTH_MODE") === "dev" && !get("VERCEL")) return "dev";
    return "none";
  },
  get encryptionKey(): string | undefined {
    return get("ENCRYPTION_KEY");
  },
  get anthropicKey(): string | undefined {
    return get("ANTHROPIC_API_KEY");
  },
  get anthropicModel(): string {
    return get("ANTHROPIC_MODEL") ?? "claude-sonnet-5-5";
  },
  get anthropicFastModel(): string {
    return get("ANTHROPIC_FAST_MODEL") ?? "claude-haiku-5-5";
  },
  /** Demo mode swaps the provider APIs for a local sandbox with obviously fake data. */
  get demoMode(): boolean {
    return get("DEMO_MODE") === "1";
  },
  /** "inngest" in production; "inline" runs jobs inside the web server (local use). */
  get runMode(): "inngest" | "inline" {
    const explicit = get("RUN_MODE");
    if (explicit === "inngest" || explicit === "inline") return explicit;
    // Serverless hosts freeze a function once it has answered, so in-process jobs cannot work there.
    return get("INNGEST_EVENT_KEY") || get("INNGEST_DEV") || get("VERCEL") ? "inngest" : "inline";
  },
  /** Can a background job actually be started with the current configuration? */
  get runnerProblem(): string | null {
    if (this.runMode === "inngest" && !get("INNGEST_EVENT_KEY") && !get("INNGEST_DEV")) {
      return "Background jobs are not connected yet, so a search cannot start. Install the Inngest integration for this Vercel project (it adds INNGEST_EVENT_KEY and INNGEST_SIGNING_KEY), then redeploy.";
    }
    return null;
  },
  /** Deployed on Vercel: no writable disk, and functions stop once they have answered. */
  get onVercel(): boolean {
    return Boolean(get("VERCEL"));
  },
  /** Public base URL, needed for provider webhooks (SignalHire). */
  get appUrl(): string | undefined {
    const explicit = get("APP_URL");
    if (explicit) return explicit.replace(/\/+$/, "");
    const vercel = get("VERCEL_PROJECT_PRODUCTION_URL") ?? get("VERCEL_URL");
    return vercel ? `https://${vercel}` : undefined;
  },
  /** How long one background step may work before handing back (serverless time limits). */
  get tickBudgetMs(): number {
    const n = Number(get("TICK_BUDGET_MS"));
    return Number.isFinite(n) && n >= 1000 ? n : 8000;
  },
  get isProduction(): boolean {
    return process.env.NODE_ENV === "production";
  },
};
