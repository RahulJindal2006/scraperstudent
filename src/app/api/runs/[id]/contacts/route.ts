import { z } from "zod";
import { readJson, route } from "@/lib/api";
import { HttpError } from "@/lib/errors";
import { deletePeople, includeAnyway, includeAnywayCost, markEmailed, removeContacts, runCompanies, runContacts, updateContact } from "@/lib/runs";

export const GET = route<{ id: string }>(async (_req, { user, params }) => ({
  contacts: await runContacts(user.id, params.id),
  companies: await runCompanies(user.id, params.id),
}));

const Action = z.discriminatedUnion("action", [
  z.object({ action: z.literal("remove"), ids: z.array(z.string()).min(1).max(5000) }),
  z.object({ action: z.literal("delete"), ids: z.array(z.string()).min(1).max(5000) }),
  z.object({ action: z.literal("mark_emailed"), ids: z.array(z.string()).min(1).max(5000), date: z.string().optional() }),
  z.object({ action: z.literal("include_cost"), ids: z.array(z.string()).min(1).max(5000) }),
  z.object({ action: z.literal("include_anyway"), ids: z.array(z.string()).min(1).max(5000), confirmed: z.literal(true) }),
  z.object({
    action: z.literal("update"),
    id: z.string(),
    outreachStatus: z.string().optional(),
    notes: z.string().max(2000).optional(),
    dateEmailed: z.string().nullable().optional(),
  }),
]);

export const POST = route<{ id: string }>(async (req, { user, params }) => {
  const body = Action.parse(await readJson(req));
  switch (body.action) {
    case "remove":
      return { removed: await removeContacts(user.id, params.id, body.ids) };
    case "delete":
      return { deleted: await deletePeople(user.id, params.id, body.ids) };
    case "mark_emailed":
      return await markEmailed(user.id, params.id, body.ids, body.date);
    case "include_cost":
      return await includeAnywayCost(user.id, params.id, body.ids.length);
    case "include_anyway":
      return { included: await includeAnyway(user.id, params.id, body.ids) };
    case "update":
      await updateContact(user.id, params.id, body.id, body);
      return { ok: true };
    default:
      throw new HttpError(400, "Unknown action.");
  }
});
