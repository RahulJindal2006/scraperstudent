import { z } from "zod";
import { readJson, route } from "@/lib/api";
import { errorMessage, HttpError } from "@/lib/errors";
import { getLlm } from "@/lib/llm";
import { suggestCompanies } from "@/lib/plan/parse";
import { PlanSchema } from "@/lib/plan/schema";
import { requireRun } from "@/lib/runs";

// Waits for Claude.
export const maxDuration = 60;

const Body = z.object({ plan: z.unknown(), count: z.number().int().min(1).max(100).default(30) });

/**
 * Optional helper: ask Claude for well-known companies matching the plan's criteria.
 * The list is a starting point for the user to edit, and is marked as an AI suggestion.
 */
export const POST = route<{ id: string }>(async (req, { user, params }) => {
  const run = await requireRun(user.id, params.id);
  const body = Body.parse(await readJson(req));
  const plan = PlanSchema.parse(body.plan ?? run.plan);
  const llm = await getLlm(user.id).catch(() => null);
  if (!llm) throw new HttpError(400, "Connect a Claude API key in Settings to use suggestions.");
  try {
    return { companies: await suggestCompanies(llm, { request: run.request_text, plan, count: body.count }) };
  } catch (e) {
    throw new HttpError(502, `Claude could not suggest companies: ${errorMessage(e)}`);
  }
});
