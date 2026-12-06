/**
 * Everything one background step needs: the run, its plan, the user's provider keys,
 * and the money rules. The two rules that matter most live here:
 *
 *   canSpend() is asked BEFORE every call that can cost credits, with the call's highest
 *   possible cost, so a run can never go past the cap the user confirmed.
 *
 *   spend() records what a call actually cost, straight after the call returns.
 */
import type { ContactedIndex } from "../contacted/match";
import { loadContactedIndex } from "../contacted/store";
import { getDb, j, type Db } from "../db";
import { env } from "../env";
import type { Plan, SourceId } from "../plan/schema";
import { PlanSchema } from "../plan/schema";
import { ADAPTERS } from "../providers";
import { getProviderCtx } from "../providers/keys";
import { ProviderError, type Capability, type ProviderAdapter, type ProviderCtx } from "../providers/types";

export type RunRow = {
  id: string;
  user_id: string;
  request_text: string;
  plan: Plan;
  plan_name: string;
  plan_notes: string[];
  status: "draft" | "queued" | "running" | "completed" | "cancelled" | "failed";
  stage: string | null;
  find_more: boolean;
  parent_run_id: string | null;
  estimate: unknown;
  caps: Record<string, number>;
  counts: Record<string, number>;
  disabled: Record<string, string>;
  state: Record<string, unknown>;
  cancel_requested: boolean;
  error: string | null;
  is_demo: boolean;
  created_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
};

/** done: next stage. more: same stage, next step. waitMs: pause first. goto: jump back to an earlier stage. */
export type StageResult = "done" | "more" | { waitMs: number } | { goto: string };

export type SpendAction = "company_search" | "people_search" | "email" | "verify" | "inbox";

export class RunCtx {
  db: Db;
  run: RunRow;
  plan: Plan;
  userId: string;
  deadline: number;
  order: SourceId[] = [];
  providers: Partial<Record<SourceId, ProviderCtx>> = {};
  spent: Record<string, number> = {};
  caps: Record<string, number>;
  disabled: Record<string, string>;
  state: Record<string, unknown>;
  private contactedIndex: ContactedIndex | null = null;
  private lastProgress = 0;

  private constructor(db: Db, run: RunRow, budgetMs: number) {
    this.db = db;
    this.run = run;
    this.plan = PlanSchema.parse(run.plan);
    this.userId = run.user_id;
    this.deadline = Date.now() + budgetMs;
    this.caps = { ...(run.caps ?? {}) };
    this.disabled = { ...(run.disabled ?? {}) };
    this.state = { ...(run.state ?? {}) };
  }

  static async load(db: Db, run: RunRow, budgetMs = env.tickBudgetMs): Promise<RunCtx> {
    const ctx = new RunCtx(db, run, budgetMs);
    for (const id of ctx.plan.sources.order) {
      try {
        const p = await getProviderCtx(ctx.userId, id);
        if (p) {
          ctx.providers[id] = p;
          ctx.order.push(id);
        }
      } catch (e) {
        await ctx.logOnce(`key:${id}`, "warn", `${ADAPTERS[id].meta.label} was skipped: ${e instanceof Error ? e.message : "its saved key could not be read."}`);
      }
    }
    const rows = (await db.query<{ provider: string; total: number }>("select provider, sum(credits)::float8 as total from credit_ledger where run_id = $1 group by provider", [run.id])).rows;
    for (const r of rows) ctx.spent[r.provider] = Number(r.total) || 0;
    return ctx;
  }

  timeUp(): boolean {
    return Date.now() >= this.deadline;
  }

  /** Keep the numbers on the progress screen moving while a long step is still working. */
  async progress(force = false): Promise<void> {
    if (!force && Date.now() - this.lastProgress < 1500) return;
    this.lastProgress = Date.now();
    await refreshCounts(this.db, this.run.id);
  }

  adapter(id: SourceId): ProviderAdapter {
    return ADAPTERS[id];
  }

  /** Sources in the user's order that have the capability, a key, and have not been switched off for this run. */
  sources(cap: Capability): SourceId[] {
    return this.order.filter((id) => this.usable(id, cap));
  }

  usable(id: SourceId, cap: Capability): boolean {
    if (!this.providers[id]) return false;
    if (!ADAPTERS[id].meta.capabilities.includes(cap)) return false;
    return !this.disabled[`${id}:${cap}`] && !this.disabled[`${id}:*`];
  }

  remaining(id: SourceId): number {
    return Math.max(0, (this.caps[id] ?? 0) - (this.spent[id] ?? 0));
  }

  /** May a call costing at most `maxCost` be made without passing the run's cap? Free calls always may. */
  canSpend(id: SourceId, maxCost: number): boolean {
    if (maxCost <= 0) return true;
    return (this.spent[id] ?? 0) + maxCost <= (this.caps[id] ?? 0) + 1e-9;
  }

  async spend(id: SourceId, action: SpendAction, credits: number, extra: { personId?: string | null; detail?: string } = {}): Promise<void> {
    if (!(credits > 0)) return;
    this.spent[id] = (this.spent[id] ?? 0) + credits;
    await this.db.query(
      "insert into credit_ledger (user_id, run_id, provider, action, credits, person_id, detail) values ($1, $2, $3, $4, $5, $6, $7)",
      [this.userId, this.run.id, id, action, credits, extra.personId ?? null, extra.detail ?? null],
    );
  }

  /** Give back credits that were set aside but not used (asynchronous lookups). */
  async refund(id: SourceId, credits: number, detail: string): Promise<void> {
    if (!(credits > 0)) return;
    this.spent[id] = Math.max(0, (this.spent[id] ?? 0) - credits);
    await this.db.query(
      "insert into credit_ledger (user_id, run_id, provider, action, credits, detail) values ($1, $2, $3, 'email', $4, $5)",
      [this.userId, this.run.id, id, -credits, detail],
    );
  }

  async log(level: "info" | "warn" | "error", message: string, stage?: string): Promise<void> {
    await this.db.query("insert into run_logs (run_id, level, stage, message) values ($1, $2, $3, $4)", [this.run.id, level, stage ?? this.run.stage ?? null, message.slice(0, 1000)]);
  }

  /** Log something once per run, however many times it happens. */
  async logOnce(key: string, level: "info" | "warn" | "error", message: string): Promise<void> {
    const flag = `logged:${key}`;
    if (this.state[flag]) return;
    this.state[flag] = true;
    await this.log(level, message);
  }

  /** Switch a source off for the rest of this run and say why, in the log. */
  async disable(id: SourceId, cap: Capability | "*", reason: string): Promise<void> {
    const key = `${id}:${cap}`;
    if (this.disabled[key]) return;
    this.disabled[key] = reason;
    await this.log("warn", `${ADAPTERS[id].meta.label} skipped for the rest of this run: ${reason}`);
  }

  /** Tell the user, once, that a source's cap stopped further calls. */
  async capReached(id: SourceId, what: string): Promise<void> {
    await this.logOnce(`cap:${id}:${what}`, "warn", `${ADAPTERS[id].meta.label} credit cap reached (${this.spent[id] ?? 0} of ${this.caps[id] ?? 0} used). No more ${what} on ${ADAPTERS[id].meta.label} in this run.`);
  }

  async contacted(): Promise<ContactedIndex> {
    return (this.contactedIndex ??= await loadContactedIndex(this.userId, this.db));
  }

  /**
   * Run one provider call and translate its failure into what the pipeline should do:
   * carry on without this source, or pause and retry.
   */
  async call<T>(id: SourceId, cap: Capability, fn: (adapter: ProviderAdapter, ctx: ProviderCtx) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; waitMs?: number }> {
    const failKey = `fails:${id}`;
    try {
      const value = await fn(ADAPTERS[id], this.providers[id]!);
      this.state[failKey] = 0;
      this.state[`limited:${id}`] = 0;
      return { ok: true, value };
    } catch (e) {
      if (!(e instanceof ProviderError)) {
        const n = Number(this.state[failKey] ?? 0) + 1;
        this.state[failKey] = n;
        await this.log("warn", `${ADAPTERS[id].meta.label}: unexpected error (${e instanceof Error ? e.message : "unknown"}).`);
        if (n >= 3) await this.disable(id, cap, "it failed three times in a row.");
        return { ok: false };
      }
      if (e.kind === "rate_limit") {
        const n = Number(this.state[`limited:${id}`] ?? 0) + 1;
        this.state[`limited:${id}`] = n;
        if (n > 6) {
          await this.disable(id, cap, "it kept rate-limiting requests.");
          return { ok: false };
        }
        await this.logOnce(`ratelimit:${id}`, "info", `${ADAPTERS[id].meta.label} asked us to slow down. Pausing and retrying.`);
        return { ok: false, waitMs: Math.min(60_000, Math.max(2000, e.retryAfterMs ?? 15_000)) };
      }
      if (e.permanent) {
        // A rejected key affects everything this source does; a plan limit only this capability.
        await this.disable(id, e.kind === "auth" || e.kind === "credits" ? "*" : cap, e.message);
        return { ok: false };
      }
      const n = Number(this.state[failKey] ?? 0) + 1;
      this.state[failKey] = n;
      await this.log("warn", e.message);
      if (n >= 3) await this.disable(id, cap, "it failed three times in a row.");
      return { ok: false };
    }
  }

  /** Persist bookkeeping at the end of a step. */
  async save(): Promise<void> {
    await this.db.query("update runs set disabled = $2::jsonb, state = $3::jsonb where id = $1", [this.run.id, j(this.disabled), j(this.state)]);
  }
}

export async function loadRun(db: Db, runId: string): Promise<RunRow | null> {
  const r = await db.query<RunRow>("select * from runs where id = $1", [runId]);
  return r.rows[0] ?? null;
}

export async function getRunForUser(userId: string, runId: string): Promise<RunRow | null> {
  const db = await getDb();
  const r = await db.query<RunRow>("select * from runs where id = $1 and user_id = $2", [runId, userId]);
  return r.rows[0] ?? null;
}

/** Recount everything shown on the progress screen from the tables themselves. */
export async function refreshCounts(db: Db, runId: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {
    companies_found: 0, companies_kept: 0, recruiters_found: 0, skipped: 0, skipped_before_credits: 0, skipped_final_check: 0,
    skipped_found_before: 0, selected: 0, reserve: 0, emails_found: 0, emails_verified: 0, emails_flagged: 0, no_email: 0, removed: 0,
  };
  const companies = (await db.query<{ status: string; n: number }>("select status, count(*)::int as n from run_companies where run_id = $1 group by status", [runId])).rows;
  for (const c of companies) {
    counts.companies_found += c.n;
    if (c.status === "active") counts.companies_kept += c.n;
  }
  const contacts = (
    await db.query<{ status: string; skip_stage: string | null; skip_type: string | null; n: number }>(
      "select status, skip_stage, skip_type, count(*)::int as n from run_contacts where run_id = $1 group by status, skip_stage, skip_type",
      [runId],
    )
  ).rows;
  for (const c of contacts) {
    counts.recruiters_found += c.n;
    if (c.status === "skipped") {
      if (c.skip_type === "found_before") counts.skipped_found_before += c.n;
      else {
        counts.skipped += c.n;
        if (c.skip_stage === "G") counts.skipped_final_check += c.n;
        else counts.skipped_before_credits += c.n;
      }
    } else if (c.status === "found") counts.emails_found += c.n;
    else if (c.status === "no_email") counts.no_email += c.n;
    else if (c.status === "selected" || c.status === "waiting") counts.selected += c.n;
    else if (c.status === "reserve" || c.status === "candidate") counts.reserve += c.n;
    else if (c.status === "removed") counts.removed += c.n;
  }
  const checks = (
    await db.query<{ email_check: string | null; n: number }>(
      "select p.email_check, count(*)::int as n from run_contacts rc join people p on p.id = rc.person_id where rc.run_id = $1 and rc.status = 'found' group by p.email_check",
      [runId],
    )
  ).rows;
  for (const c of checks) {
    if (c.email_check === "Verified") counts.emails_verified += c.n;
    if (c.email_check === "Risky" || (c.email_check ?? "").startsWith("Guessed")) counts.emails_flagged += c.n;
  }
  await db.query("update runs set counts = $2::jsonb where id = $1", [runId, j(counts)]);
  return counts;
}
