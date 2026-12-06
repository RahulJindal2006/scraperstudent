import { route } from "@/lib/api";
import { findMore, toSummary } from "@/lib/runs";

/** Creates a new draft from the same plan. It still needs its own cost check and confirmation. */
export const POST = route<{ id: string }>(async (_req, { user, params }) => ({ run: await toSummary(await findMore(user.id, params.id)) }));
