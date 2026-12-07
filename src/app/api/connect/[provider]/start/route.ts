import { NextResponse, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { getUser } from "@/lib/auth";
import { errorMessage, HttpError } from "@/lib/errors";
import { beginSignIn, canSignIn } from "@/lib/mcp/oauth";

/**
 * "Sign in with <provider>". Opened in a new tab by the Connect page. Sends the browser to
 * the provider's own sign-in page; the provider sends it back to ./callback.
 */
export const maxDuration = 30;

function done(req: NextRequest, provider: string, error: string): NextResponse {
  const to = new URL("/connected", req.nextUrl.origin);
  to.searchParams.set("provider", provider);
  to.searchParams.set("error", error);
  return NextResponse.redirect(to);
}

export async function GET(req: NextRequest, ctx: { params: Promise<{ provider: string }> }): Promise<Response> {
  const { provider } = await ctx.params;
  try {
    const user = await getUser();
    if (!user) return NextResponse.redirect(new URL("/login", req.nextUrl.origin));
    if (!canSignIn(provider)) throw new HttpError(404, "This site does not offer a sign-in.");
    const url = await beginSignIn(user.id, provider, req.nextUrl.origin);
    return NextResponse.redirect(url);
  } catch (e) {
    unstable_rethrow(e);
    if (!(e instanceof HttpError)) console.error("[connect] could not start sign-in:", e);
    return done(req, provider, e instanceof HttpError ? e.message : `The sign-in could not be started: ${errorMessage(e)}`);
  }
}
