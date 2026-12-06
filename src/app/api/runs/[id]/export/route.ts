import { route } from "@/lib/api";
import { buildCsv, buildWorkbook, exportFileName, loadExportData } from "@/lib/export";

// Builds the workbook.
export const maxDuration = 60;

function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export const GET = route<{ id: string }>(async (req, { user, params }) => {
  const format = req.nextUrl.searchParams.get("format") === "csv" ? "csv" : "xlsx";
  const data = await loadExportData(user.id, params.id);
  // The browser sends its own date, so the file is dated in the user's time zone, not the server's.
  const local = req.nextUrl.searchParams.get("date") ?? "";
  const when = /^\d{4}-\d{2}-\d{2}$/.test(local) ? new Date(`${local}T12:00:00Z`) : new Date();
  if (format === "csv") {
    return new Response(buildCsv(data), {
      headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": attachment(exportFileName(data.planName, "csv", when)), "cache-control": "no-store" },
    });
  }
  const buffer = await buildWorkbook(data, when);
  return new Response(new Uint8Array(buffer), {
    headers: {
      "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "content-disposition": attachment(exportFileName(data.planName, "xlsx", when)),
      "cache-control": "no-store",
    },
  });
});
