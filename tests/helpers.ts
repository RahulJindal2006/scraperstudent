import { DEV_USER, ensureUser, forgetKnownUsers, type User } from "@/lib/auth";
import { getDb, resetDbForTests } from "@/lib/db";
import { upsertH1bRows } from "@/lib/h1b";
import { setLlmForTests } from "@/lib/llm";
import { saveKey, testProvider } from "@/lib/providers/keys";
import { runInline } from "@/lib/pipeline/runner";
import { confirmRun, createDraftRun, estimateDraft, requireRun } from "@/lib/runs";
import { demoH1bRows } from "@/lib/sandbox/data";
import { resetSandbox } from "@/lib/sandbox";

export const EXAMPLE =
  "University and early-talent recruiters at AI startups and big tech companies that hire product management or AI engineering interns. US or Canada. US companies must sponsor H-1B. 200 contacts, max 4 per company.";

export const OTHER_USER: User = { id: "00000000-0000-4000-8000-000000000002", email: "other@localhost" };

/** A clean database with one user who has demo Apollo and Hunter keys and the demo H-1B data. */
export async function freshWorld(opts: { apollo?: string; hunter?: string | null; h1b?: boolean } = {}): Promise<User> {
  if (process.env.TEST_DATABASE_URL) {
    // A real Postgres keeps its data between tests, so empty it. Only ever point this at a throwaway database.
    const db = await getDb();
    await db.exec("drop schema public cascade; create schema public;");
  }
  await resetDbForTests();
  forgetKnownUsers();
  resetSandbox();
  setLlmForTests(null);
  await ensureUser(DEV_USER);
  await connect(DEV_USER, opts.apollo ?? "demo-apollo", opts.hunter === undefined ? "demo-hunter" : opts.hunter);
  if (opts.h1b !== false) {
    const db = await getDb();
    await upsertH1bRows(db, demoH1bRows().map((r) => ({ ...r, source: "DEMO" as const })));
  }
  return DEV_USER;
}

export async function connect(user: User, apollo: string | null, hunter: string | null): Promise<void> {
  await ensureUser(user);
  if (apollo) {
    await saveKey(user.id, "apollo", apollo);
    await testProvider(user.id, "apollo");
  }
  if (hunter) {
    await saveKey(user.id, "hunter", hunter);
    await testProvider(user.id, "hunter");
  }
}

/** Request -> plan -> cost check -> confirm -> run to the end. Returns the finished run. */
export async function runSearch(user: User, request: string, tweak?: (caps: Record<string, number>) => Record<string, number>) {
  const draft = await createDraftRun(user, request);
  const { estimate } = await estimateDraft(user.id, draft.id);
  let caps = Object.fromEntries(estimate.providers.map((p) => [p.provider, p.suggestedCap]));
  if (tweak) caps = tweak(caps);
  await confirmRun(user.id, draft.id, caps);
  await runInline(draft.id);
  return { run: await requireRun(user.id, draft.id), estimate, caps };
}
