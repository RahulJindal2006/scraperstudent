import { route } from "@/lib/api";
import { cancelRun, toSummary } from "@/lib/runs";

export const POST = route<{ id: string }>(async (_req, { user, params }) => ({ run: await toSummary(await cancelRun(user.id, params.id)) }));
