import { serve } from "inngest/next";
import { functions, inngest } from "@/lib/inngest";

// One background step works for a few seconds (TICK_BUDGET_MS) plus at most one slow provider call.
export const maxDuration = 60;

export const { GET, POST, PUT } = serve({ client: inngest, functions });
