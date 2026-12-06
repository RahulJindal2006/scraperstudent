import { NextResponse, type NextRequest } from "next/server";
import { env } from "@/lib/env";

/** Landing point for Supabase's "confirm your email" link. Signs the user in and sends them to the app. */
export async function GET(req: NextRequest): Promise<Response> {
  const to = req.nextUrl.clone();
  to.search = "";
  to.pathname = "/login";
  if (env.authMode !== "supabase") return NextResponse.redirect(to);

  const { createSupabaseServerClient } = await import("@/lib/supabase/server");
  const supabase = await createSupabaseServerClient();
  const p = req.nextUrl.searchParams;
  const code = p.get("code");
  const tokenHash = p.get("token_hash");
  const type = p.get("type");
  let ok = false;
  if (code) ok = !(await supabase.auth.exchangeCodeForSession(code)).error;
  else if (tokenHash && type) ok = !(await supabase.auth.verifyOtp({ token_hash: tokenHash, type: type as "email" | "signup" | "magiclink" | "recovery" | "invite" | "email_change" })).error;
  if (ok) to.pathname = "/";
  return NextResponse.redirect(to);
}
