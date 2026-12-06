import { readJson, route } from "@/lib/api";
import { confirmRun, toSummary } from "@/lib/runs";

/** The only way a run starts. `caps` are the hard credit limits the user saw and confirmed. */
export const POST = route<{ id: string }>(async (req, { user, params }) => {
  const body = await readJson<{ caps?: Record<string, unknown> }>(req);
  return { run: await toSummary(await confirmRun(user.id, params.id, body.caps ?? {})) };
});
