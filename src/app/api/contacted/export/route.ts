import Papa from "papaparse";
import { route } from "@/lib/api";
import { allEntries } from "@/lib/contacted/store";

const SOURCE_LABELS: Record<string, string> = { pasted: "Pasted", file: "File", marked: "Marked in app" };
const safe = (s: string | null) => (s && /^[=+\-@\t\r]/.test(s) ? `'${s}` : (s ?? ""));

export const GET = route(async (_req, { user }) => {
  const rows = await allEntries(user.id);
  const csv = Papa.unparse({
    fields: ["Email", "Name", "Company", "LinkedIn", "Date added", "Source"],
    data: rows.map((r) => [r.email, safe(r.name), safe(r.company), r.linkedin_url ?? "", r.created_at.slice(0, 10), [SOURCE_LABELS[r.source] ?? r.source, r.source_detail].filter(Boolean).join(": ")]),
  });
  return new Response(`\uFEFF${csv}`, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="Already Contacted - ${new Date().toISOString().slice(0, 10)}.csv"`,
      "cache-control": "no-store",
    },
  });
});
