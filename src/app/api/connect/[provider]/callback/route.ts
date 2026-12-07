import { NextResponse, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getUser } from "@/lib/auth";
import { errorMessage, HttpError } from "@/lib/errors";
import { canSignIn, finishSignIn } from "@/lib/mcp/oauth";
import { testProvider } from "@/lib/providers/keys";

/**
 * Where the provider sends the browser back after the user signs in. Stores the sign-in,
 * checks what the account can do, then shows the "you can close this tab" page.
 */
export const maxDuration = 60;

export async function GET(req: NextRequest, ctx: { params: Promise<{ provider: string }> }): Promise<Response> {
  const { provider } = await ctx.params;
  const q = req.nextUrl.searchParams;
  const to = new URL("/connected", req.nextUrl.origin);
  to.searchParams.set("provider", provider);
  try {
    const user = await getUser();
    if (!user) return NextResponse.redirect(new URL("/login", req.nextUrl.origin));
    if (!canSignIn(provider)) throw new HttpError(404, "This site does not offer a sign-in.");
    const denied = q.get("error");
    if (denied) {
      throw new HttpError(400, denied === "access_denied" ? "The sign-in was cancelled, so nothing was connected." : `The sign-in did not finish: ${q.get("error_description") ?? denied}.`);
    }
    const code = q.get("code");
    const state = q.get("state");
    if (!code || !state) throw new HttpError(400, "The sign-in came back without its code. Start it again.");
    await finishSignIn(user.id, provider, state, code);
    const result = await testProvider(user.id, provider);
    to.searchParams.set("status", result.ok ? "ok" : "problem");
    if (!result.ok) to.searchParams.set("error", result.message);
  } catch (e) {
    unstable_rethrow(e);
    if (!(e instanceof HttpError)) console.error("[connect] sign-in failed:", e);
    to.searchParams.set("error", e instanceof HttpError ? e.message : `The sign-in could not be finished: ${errorMessage(e)}`);
  }
  return NextResponse.redirect(to);
}
