/**
 * Drives a run through its stages in short, resumable steps.
 *
 * Every stage keeps its progress in the database, so a step can stop at any point
 * (serverless time limit, crash, cancel) and the next step picks up where it left off.
 * The same `advanceRun` is called by Inngest in production and by a simple in-process
 * loop when running locally.
 */
import { getDb } from "../db";
import { env } from "../env";
import { errorMessage } from "../errors";
import { stageCompanies, stageSponsorship } from "./companies";
import { loadRun, refreshCounts, RunCtx, type RunRow, type StageResult } from "./context";
import { stageEmails, stageInboxes } from "./emails";
import { stageFinalize, stageFit, stageVerify } from "./finish";
import { stagePeople, stageSelect } from "./people";

export const STAGES = ["companies", "sponsorship", "people", "select", "emails", "inboxes", "verify", "fit", "finalize"] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABELS: Record<Stage, string> = {
  companies: "Finding companies",
  sponsorship: "Checking visa sponsorship",
  people: "Finding recruiters",
  select: "Checking your Already Contacted list",
  emails: "Getting emails",
  inboxes: "Looking for shared inboxes",
  verify: "Verifying emails",
  fit: "Scoring fit",
  finalize: "Wrapping up",
};

const HANDLERS: Record<Stage, (ctx: RunCtx) => Promise<StageResult>> = {
  companies: stageCompanies,
  sponsorship: stageSponsorship,
  people: stagePeople,
  select: stageSelect,
  emails: stageEmails,
  inboxes: stageInboxes,
  verify: stageVerify,
  fit: stageFit,
  finalize: stageFinalize,
};

const LEASE_SECONDS = 120;

export type Advance = { done: boolean; waitMs?: number };

/** Do one step of work on a run. Safe to call from several places: only one caller gets the lease. */
export async function advanceRun(runId: string, budgetMs = env.tickBudgetMs): Promise<Advance> {
  const db = await getDb();
  const leased = await db.query<RunRow>(
    `update runs set lease_until = now() + interval '${LEASE_SECONDS} seconds', status = 'running', started_at = coalesce(started_at, now())
     where id = $1 and status in ('queued', 'running') and (lease_until is null or lease_until < now()) returning *`,
    [runId],
  );
  const run = leased.rows[0];
  if (!run) {
    const current = await loadRun(db, runId);
    if (!current || !["queued", "running"].includes(current.status)) return { done: true };
    return { done: false, waitMs: 1500 }; // another worker holds the lease
  }

  const finish = async (status: "completed" | "cancelled" | "failed", error?: string): Promise<Advance> => {
    await refreshCounts(db, runId);
    await db.query("update runs set status = $2, error = $3, finished_at = now(), lease_until = null, stage = case when $2 = 'completed' then 'done' else stage end where id = $1", [runId, status, error ?? null]);
    return { done: true };
  };

  if (run.cancel_requested) {
    await db.query("insert into run_logs (run_id, level, stage, message) values ($1, 'warn', $2, 'Cancelled. Results found so far are kept.')", [runId, run.stage]);
    return finish("cancelled");
  }

  let ctx: RunCtx;
  try {
    ctx = await RunCtx.load(db, run, budgetMs);
  } catch (e) {
    return finish("failed", `Could not start: ${errorMessage(e)}`);
  }

  let stage = (STAGES as readonly string[]).includes(run.stage ?? "") ? (run.stage as Stage) : STAGES[0];
  let waitMs: number | undefined;
  let completed = false;

  try {
    while (!ctx.timeUp()) {
      ctx.run.stage = stage;
      await db.query("update runs set stage = $2 where id = $1", [runId, stage]);
      const result = await HANDLERS[stage](ctx);
      ctx.state.errorStreak = 0;
      await ctx.progress(true);
      if (result === "more") break;
      if (typeof result === "object" && "waitMs" in result) {
        waitMs = result.waitMs;
        break;
      }
      if (typeof result === "object" && "goto" in result) {
        stage = result.goto as Stage;
        continue;
      }
      const next = STAGES[STAGES.indexOf(stage) + 1];
      if (!next) {
        completed = true;
        break;
      }
      stage = next;
      await db.query("update runs set stage = $2 where id = $1", [runId, stage]);
      // Give a cancel request a chance to land between stages.
      const flag = (await db.query<{ cancel_requested: boolean }>("select cancel_requested from runs where id = $1", [runId])).rows[0];
      if (flag?.cancel_requested) break;
    }
  } catch (e) {
    const streak = Number(ctx.state.errorStreak ?? 0) + 1;
    ctx.state.errorStreak = streak;
    console.error(`[run ${runId}] stage ${stage} failed:`, e);
    await ctx.log("error", `Something went wrong while ${STAGE_LABELS[stage].toLowerCase()}: ${errorMessage(e)}${streak < 4 ? " Retrying." : ""}`).catch(() => {});
    await ctx.save().catch(() => {});
    if (streak >= 4) return finish("failed", `Stopped after repeated errors while ${STAGE_LABELS[stage].toLowerCase()}: ${errorMessage(e)}`);
    await refreshCounts(db, runId).catch(() => {});
    await db.query("update runs set lease_until = null where id = $1", [runId]);
    return { done: false, waitMs: 3000 };
  }

  await ctx.save();
  if (completed) return finish("completed");
  await refreshCounts(db, runId);
  const after = (await db.query<{ cancel_requested: boolean }>("select cancel_requested from runs where id = $1", [runId])).rows[0];
  if (after?.cancel_requested) {
    await ctx.log("warn", "Cancelled. Results found so far are kept.");
    return finish("cancelled");
  }
  await db.query("update runs set lease_until = null, wake_at = $2 where id = $1", [runId, waitMs ? new Date(Date.now() + waitMs) : null]);
  return { done: false, waitMs };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Loops = Map<string, Promise<void>>;
const loops: Loops = ((globalThis as unknown as { __scraperstudentLoops?: Loops }).__scraperstudentLoops ??= new Map());

/** Local mode: keep stepping a run inside this server process until it finishes. */
export function runInline(runId: string): Promise<void> {
  const existing = loops.get(runId);
  if (existing) return existing;
  const loop = (async () => {
    try {
      for (let i = 0; i < 20_000; i++) {
        const r = await advanceRun(runId);
        if (r.done) return;
        if (r.waitMs) await sleep(Math.min(r.waitMs, 60_000));
      }
    } catch (e) {
      console.error(`[run ${runId}] runner stopped:`, e);
    } finally {
      loops.delete(runId);
    }
  })();
  loops.set(runId, loop);
  return loop;
}

/** Start (or resume) a run in the configured way. */
export async function kickRun(runId: string): Promise<void> {
  if (env.runMode === "inngest") {
    const { inngest } = await import("../inngest");
    await inngest.send({ name: "scraperstudent/run.requested", data: { runId } });
    return;
  }
  void runInline(runId);
}

/**
 * Called when someone opens a run. A run that should be moving but has no worker (the server
 * restarted, or a queued job was lost) is started again; finished work is never redone.
 */
export async function resumeIfStalled(run: Pick<RunRow, "id" | "status">): Promise<void> {
  if (!["queued", "running"].includes(run.status)) return;
  if (env.runMode === "inline") {
    if (!loops.has(run.id)) void runInline(run.id);
    return;
  }
  if (env.runnerProblem) return;
  // Inngest: nudge at most once every three minutes, and only when no step holds the run.
  const db = await getDb();
  const claimed = await db.query(
    `update runs set wake_at = now() where id = $1 and status in ('queued', 'running')
       and (lease_until is null or lease_until < now() - interval '3 minutes')
       and (wake_at is null or wake_at < now() - interval '3 minutes')
       and created_at < now() - interval '3 minutes'`,
    [run.id],
  );
  if (claimed.rowCount) await kickRun(run.id).catch((e) => console.error(`[run ${run.id}] could not be resumed:`, e));
}
