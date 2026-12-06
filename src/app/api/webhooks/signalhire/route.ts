import { NextResponse, type NextRequest } from "next/server";
import { getDb, j } from "@/lib/db";

/**
 * SignalHire posts lookup results here. There is no login on this route: the caller is
 * identified by the single-use random token that was put in the callback URL when the
 * lookup was submitted. The payload is stored and applied by the run's next step.
 */
export async function POST(req: NextRequest): Promise<Response> {
  const token = req.nextUrl.searchParams.get("token") ?? "";
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(token)) return NextResponse.json({ error: "unknown token" }, { status: 404 });
  const text = await req.text();
  if (text.length > 8_000_000) return NextResponse.json({ error: "payload too large" }, { status: 413 });
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: "expected JSON" }, { status: 400 });
  }
  const db = await getDb();
  const r = await db.query(
    "update provider_callbacks set payload = $2::jsonb, status = 'received', received_at = now() where token = $1 and provider = 'signalhire' and status = 'pending'",
    [token, j(payload)],
  );
  // SignalHire retries unless it gets a 200, so an already-processed token is also answered with 200.
  return NextResponse.json({ ok: true, accepted: r.rowCount > 0 });
}
