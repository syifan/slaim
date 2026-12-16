import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, type LanguageModel } from "ai";
import type { AgentSettings } from "../settings.ts";

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

/**
 * The policy agent's model as set in the Admin console, or null if there is
 * no API key. The key comes from the settings only, never from the
 * environment: a key some other program on the machine uses must not end up
 * paying for the agent.
 */
export function agentModel({ provider, model, baseURL, apiKey }: AgentSettings): LanguageModel | null {
  if (!apiKey) return null;
  return provider === "anthropic" ? createAnthropic({ apiKey, baseURL })(model!) : createOpenAI({ apiKey, baseURL })(model ?? DEFAULT_OPENAI_MODEL);
}

/** One minimal call to the model, to see whether the provider, model and key work. */
export async function testModel(model: LanguageModel): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await generateText({ model, prompt: "Reply with the word OK.", maxRetries: 0, abortSignal: AbortSignal.timeout(30_000) });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
