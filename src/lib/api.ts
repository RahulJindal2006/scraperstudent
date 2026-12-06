import { NextResponse, type NextRequest } from "next/server";
import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";
import { requireUser, type User } from "./auth";
import { HttpError } from "./errors";

type Ctx<P> = { params: Promise<P> };

export function errorResponse(e: unknown): Response {
  if (e instanceof HttpError) return NextResponse.json({ error: e.message }, { status: e.status });
  if (e instanceof ZodError) {
    const first = e.issues[0];
    const where = first?.path?.length ? `${first.path.join(".")}: ` : "";
    return NextResponse.json({ error: `Invalid input. ${where}${first?.message ?? ""}`.trim() }, { status: 400 });
  }
  console.error("[api] unexpected error:", e);
  return NextResponse.json({ error: "Something went wrong on the server. Check the server log." }, { status: 500 });
}

/**
 * Wraps a route handler: requires a signed-in user, unwraps params, turns thrown errors
 * into JSON. Every handler gets the user, so every query can (and must) filter on user.id.
 */
export function route<P = Record<string, never>>(
  fn: (req: NextRequest, args: { params: P; user: User }) => Promise<unknown>,
) {
  return async (req: NextRequest, ctx: Ctx<P>): Promise<Response> => {
    try {
      const user = await requireUser();
      const params = await ctx.params;
      const out = await fn(req, { params, user });
      if (out instanceof Response) return out;
      return NextResponse.json(out ?? { ok: true });
    } catch (e) {
      // Next.js signals "this route needs a real request, do not pre-build it" by throwing.
      // Let that through instead of logging it as a failure.
      unstable_rethrow(e);
      return errorResponse(e);
    }
  };
}

export async function readJson<T = unknown>(req: NextRequest): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, "Expected a JSON body.");
  }
}
