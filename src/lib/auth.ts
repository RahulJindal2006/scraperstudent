import { getDb } from "./db";
import { env } from "./env";
import { HttpError } from "./errors";

export type User = { id: string; email: string | null };

/** The one user of local single-user mode (AUTH_MODE=dev). */
export const DEV_USER: User = { id: "00000000-0000-4000-8000-000000000001", email: "you@localhost" };

const known = new Set<string>();

/** Make sure the user has a row to hang their data on. */
export async function ensureUser(user: User): Promise<void> {
  if (known.has(user.id)) return;
  const db = await getDb();
  await db.query(
    "insert into app_users (id, email) values ($1, $2) on conflict (id) do update set email = excluded.email",
    [user.id, user.email],
  );
  known.add(user.id);
}

export function forgetKnownUsers(): void {
  known.clear();
}

export async function getUser(): Promise<User | null> {
  const mode = env.authMode;
  if (mode === "dev") {
    await ensureUser(DEV_USER);
    return DEV_USER;
  }
  if (mode === "supabase") {
    const { createSupabaseServerClient } = await import("./supabase/server");
    const supabase = await createSupabaseServerClient();
    // getUser() checks the token with Supabase Auth rather than trusting the cookie.
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user) return null;
    const user = { id: data.user.id, email: data.user.email ?? null };
    await ensureUser(user);
    return user;
  }
  return null;
}

export async function requireUser(): Promise<User> {
  if (env.authMode === "none") {
    throw new HttpError(
      503,
      "Login is not configured. Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, or AUTH_MODE=dev for local single-user use.",
    );
  }
  const user = await getUser();
  if (!user) throw new HttpError(401, "Please sign in.");
  return user;
}
