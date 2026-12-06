/**
 * Claude access. The key is the user's own (Settings) or the server's ANTHROPIC_API_KEY.
 * Every call asks for JSON matching a schema, and callers validate what comes back.
 * When no key is available the app falls back to keyword rules, clearly labelled.
 */
import { env } from "./env";
import { getKey } from "./providers/keys";

export type JsonCall = {
  system: string;
  user: string;
  /** JSON Schema for the answer. Objects need additionalProperties: false and every key required. */
  schema: Record<string, unknown>;
  maxTokens?: number;
  /** Use the faster, cheaper model (bulk scoring). */
  fast?: boolean;
};

export type Llm = {
  model: string;
  json<T>(call: JsonCall): Promise<T>;
};

let testLlm: Llm | null | undefined;

/** Tests: supply a fake model, or null for "no key". Pass undefined to restore. */
export function setLlmForTests(llm: Llm | null | undefined): void {
  testLlm = llm;
}

export async function getLlm(userId: string): Promise<Llm | null> {
  if (testLlm !== undefined) return testLlm;
  const apiKey = (await getKey(userId, "anthropic").catch(() => null)) ?? env.anthropicKey ?? null;
  if (!apiKey) return null;
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const client = new Anthropic({ apiKey, maxRetries: 2, timeout: 90_000 });
  return {
    model: env.anthropicModel,
    async json<T>(call: JsonCall): Promise<T> {
      const res = await client.messages.create({
        model: call.fast ? env.anthropicFastModel : env.anthropicModel,
        max_tokens: call.maxTokens ?? 4000,
        system: call.system,
        messages: [{ role: "user", content: call.user }],
        output_config: { format: { type: "json_schema", schema: call.schema } },
      });
      if (res.stop_reason === "refusal") throw new Error("Claude declined to answer this request.");
      if (res.stop_reason === "max_tokens") throw new Error("Claude's answer was cut off (too long).");
      const text = res.content
        .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
        .map((b) => b.text)
        .join("");
      return JSON.parse(text) as T;
    },
  };
}
