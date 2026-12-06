import { z } from "zod";
import { readJson, route } from "@/lib/api";
import { SOURCE_IDS } from "@/lib/plan/schema";
import { getSettings, saveSettings } from "@/lib/providers/keys";

const Patch = z.object({
  sourceOrder: z.array(z.enum(SOURCE_IDS)).optional(),
  verifyEmails: z.boolean().optional(),
  skipContactedCompanies: z.boolean().optional(),
});

export const GET = route(async (_req, { user }) => getSettings(user.id));

export const PUT = route(async (req, { user }) => saveSettings(user.id, Patch.parse(await readJson(req))));
