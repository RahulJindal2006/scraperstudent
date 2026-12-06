import { route } from "@/lib/api";
import { HttpError } from "@/lib/errors";
import { isSourceId } from "@/lib/providers";
import { listProviders, testProvider } from "@/lib/providers/keys";

// Tests the key against the provider.
export const maxDuration = 60;

export const POST = route<{ id: string }>(async (_req, { user, params }) => {
  const id = params.id;
  if (id !== "anthropic" && !isSourceId(id)) throw new HttpError(404, "Unknown provider.");
  const result = await testProvider(user.id, id);
  return { result, provider: (await listProviders(user.id)).find((p) => p.id === id) };
});
