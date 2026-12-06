import { z } from "zod";
import { readJson, route } from "@/lib/api";
import { HttpError } from "@/lib/errors";
import { isSourceId } from "@/lib/providers";
import { deleteKey, listProviders, saveKey, testProvider } from "@/lib/providers/keys";
import type { ProviderId } from "@/lib/providers/types";

// Tests the key against the provider.
export const maxDuration = 60;

function providerId(raw: string): ProviderId {
  if (raw === "anthropic" || isSourceId(raw)) return raw;
  throw new HttpError(404, "Unknown provider.");
}

const Body = z.object({ apiKey: z.string().min(1).max(4000) });

/** Save a key (encrypted) and test it straight away. */
export const PUT = route<{ id: string }>(async (req, { user, params }) => {
  const id = providerId(params.id);
  const { apiKey } = Body.parse(await readJson(req));
  await saveKey(user.id, id, apiKey);
  const result = await testProvider(user.id, id);
  return { result, provider: (await listProviders(user.id)).find((p) => p.id === id) };
});

export const DELETE = route<{ id: string }>(async (_req, { user, params }) => {
  await deleteKey(user.id, providerId(params.id));
  return { ok: true };
});
