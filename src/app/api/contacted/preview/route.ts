import { route } from "@/lib/api";
import { errorMessage, HttpError } from "@/lib/errors";
import { parsePasted, parseUpload } from "@/lib/contacted/parse";
import { previewEntries } from "@/lib/contacted/store";

// Parses uploaded spreadsheets.
export const maxDuration = 60;

const MAX_FILE_BYTES = 15 * 1024 * 1024;

/**
 * Step shown before anything is saved: X new, Y already on the list, Z not valid.
 * Accepts pasted text (JSON) or a CSV / Excel upload (multipart form).
 */
export const POST = route(async (req, { user }) => {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File)) throw new HttpError(400, "Choose a CSV or Excel file.");
    if (file.size > MAX_FILE_BYTES) throw new HttpError(413, "That file is larger than 15 MB.");
    if (!/\.(csv|xlsx|txt|tsv)$/i.test(file.name)) throw new HttpError(400, "Upload a .csv or .xlsx file.");
    const col = form.get("emailColumn");
    const emailColumn = typeof col === "string" && col !== "" && Number.isInteger(Number(col)) ? Number(col) : null;
    let parsed;
    try {
      parsed = await parseUpload(file.name, Buffer.from(await file.arrayBuffer()), { emailColumn, includeNotContacted: form.get("includeNotContacted") === "1" });
    } catch (e) {
      throw new HttpError(400, `Could not read that file: ${errorMessage(e)}`);
    }
    const counts = await previewEntries(user.id, parsed.entries);
    return { kind: "file" as const, ...parsed, counts: { fresh: counts.fresh, existing: counts.existing, invalid: parsed.invalidRows } };
  }
  const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
  const text = typeof body?.text === "string" ? body.text : "";
  if (!text.trim()) throw new HttpError(400, "Paste some email addresses first.");
  if (text.length > 2_000_000) throw new HttpError(413, "That is too much text. Upload it as a file instead.");
  const parsed = parsePasted(text);
  const counts = await previewEntries(user.id, parsed.entries);
  return { kind: "paste" as const, entries: parsed.entries, counts: { fresh: counts.fresh, existing: counts.existing, invalid: parsed.invalidLines } };
});
