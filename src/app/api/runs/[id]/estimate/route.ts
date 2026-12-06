import { route } from "@/lib/api";
import { estimateDraft, toSummary } from "@/lib/runs";

// Asks each source for its credit balance.
export const maxDuration = 60;

/** The cost check. Only free calls are made here (credit balances). */
export const POST = route<{ id: string }>(async (_req, { user, params }) => {
  const { run, estimate } = await estimateDraft(user.id, params.id);
  return { run: await toSummary(run), estimate };
});
