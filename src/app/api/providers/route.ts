import { route } from "@/lib/api";
import { getSettings, listProviders } from "@/lib/providers/keys";

/** Everything the Settings page shows. API keys themselves are never returned. */
export const GET = route(async (_req, { user }) => ({
  providers: await listProviders(user.id),
  settings: await getSettings(user.id),
}));
