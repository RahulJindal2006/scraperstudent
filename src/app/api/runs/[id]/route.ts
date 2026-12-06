import { readJson, route } from "@/lib/api";
import { resumeIfStalled, STAGE_LABELS, STAGES } from "@/lib/pipeline/runner";
import { deleteRun, requireRun, runLogs, toSummary, updatePlan } from "@/lib/runs";

export const GET = route<{ id: string }>(async (_req, { user, params }) => {
  const run = await requireRun(user.id, params.id);
  await resumeIfStalled(run);
  return { run: await toSummary(run), logs: await runLogs(user.id, run.id), stages: STAGES.map((id) => ({ id, label: STAGE_LABELS[id] })) };
});

export const PATCH = route<{ id: string }>(async (req, { user, params }) => {
  const body = await readJson<{ plan?: unknown }>(req);
  return { run: await toSummary(await updatePlan(user.id, params.id, body.plan)) };
});

export const DELETE = route<{ id: string }>(async (_req, { user, params }) => {
  await deleteRun(user.id, params.id);
  return { ok: true };
});
