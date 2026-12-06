import { z } from "zod";
import { readJson, route } from "@/lib/api";
import { HttpError } from "@/lib/errors";
import { addEntries, clearEntries, deleteEntry, listEntries } from "@/lib/contacted/store";

export const GET = route(async (req, { user }) => {
  const p = req.nextUrl.searchParams;
  return listEntries(user.id, { q: p.get("q") ?? "", limit: Number(p.get("limit") ?? 100), offset: Number(p.get("offset") ?? 0) });
});

const Entry = z.object({
  email: z.string().max(320),
  name: z.string().max(200).nullish(),
  company: z.string().max(200).nullish(),
  linkedinUrl: z.string().max(500).nullish(),
});
const Body = z.object({
  entries: z.array(Entry).min(1).max(20_000),
  source: z.enum(["pasted", "file"]),
  sourceDetail: z.string().max(200).nullish(),
});

/** Save entries the user has seen in the preview. Addresses are normalised again here. */
export const POST = route(async (req, { user }) => {
  const body = Body.parse(await readJson(req));
  return addEntries(user.id, body.entries, body.source, body.source === "file" ? (body.sourceDetail ?? "uploaded file") : null);
});

export const DELETE = route(async (req, { user }) => {
  const p = req.nextUrl.searchParams;
  if (p.get("all") === "1") return { deleted: await clearEntries(user.id) };
  const id = p.get("id");
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) throw new HttpError(400, "Missing entry id.");
  return { deleted: await deleteEntry(user.id, id) };
});
