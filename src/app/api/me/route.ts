import { route } from "@/lib/api";
import { getDb } from "@/lib/db";
import { encryptionReady, MISSING_KEY } from "@/lib/crypto";
import { env } from "@/lib/env";
import { h1bDatasetSummary } from "@/lib/h1b";
import { getLlm } from "@/lib/llm";

export const GET = route(async (_req, { user }) => {
  const db = await getDb();
  const h1b = await h1bDatasetSummary(db);
  return {
    user: { email: user.email },
    authMode: env.authMode,
    demoMode: env.demoMode,
    runMode: env.runMode,
    hasAi: Boolean(await getLlm(user.id).catch(() => null)),
    hasPublicUrl: Boolean(env.appUrl && !/localhost|127\.0\.0\.1/.test(env.appUrl)),
    h1b: { loaded: h1b.length > 0, files: h1b.slice(0, 12) },
    // Things whoever deployed this copy still has to do, in plain words. Empty when all is well.
    setup: [encryptionReady() ? null : MISSING_KEY, env.runnerProblem].filter((x): x is string => Boolean(x)),
  };
});
