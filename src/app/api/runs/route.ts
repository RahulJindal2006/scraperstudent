import { z } from "zod";
import { readJson, route } from "@/lib/api";
import { createDraftRun, listRuns, toSummary } from "@/lib/runs";

// Reading a request with Claude can take several seconds.
export const maxDuration = 60;

export const GET = route(async (_req, { user }) => ({ runs: await listRuns(user.id) }));

const Body = z.object({ request: z.string().min(1).max(4000) });

/** Reads the request and stores a draft plan. Nothing is searched and nothing is spent. */
export const POST = route(async (req, { user }) => {
  const { request } = Body.parse(await readJson(req));
  return { run: await toSummary(await createDraftRun(user, request)) };
});
