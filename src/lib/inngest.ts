/**
 * Background jobs in production. Inngest calls /api/inngest; each `step.run` is one short
 * `advanceRun` step, so no single invocation outlives a serverless time limit, and a
 * step that fails is retried without redoing finished work.
 */
import { Inngest } from "inngest";
import { advanceRun } from "./pipeline/runner";

export const inngest = new Inngest({ id: "scraperstudent" });

const MAX_STEPS_PER_INVOCATION = 400;

export const runSearch = inngest.createFunction(
  {
    id: "run-search",
    triggers: [{ event: "scraperstudent/run.requested" }],
    retries: 3,
    // One worker per run. A second event for the same run waits its turn.
    concurrency: { limit: 1, key: "event.data.runId" },
  },
  async ({ event, step }) => {
    const runId = String((event.data as { runId?: string }).runId ?? "");
    if (!runId) return { skipped: true };
    for (let i = 0; i < MAX_STEPS_PER_INVOCATION; i++) {
      const r = await step.run(`step-${i}`, () => advanceRun(runId));
      if (r.done) return { done: true, steps: i + 1 };
      if (r.waitMs) await step.sleep(`wait-${i}`, `${Math.max(1, Math.ceil(r.waitMs / 1000))}s`);
    }
    // Very long runs continue in a fresh invocation.
    await step.sendEvent("continue", { name: "scraperstudent/run.requested", data: { runId } });
    return { done: false, continued: true };
  },
);

export const functions = [runSearch];
