import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, type LanguageModel } from "ai";
import type { AgentSettings } from "../settings.ts";

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

/**
 * The providers' own endpoints. They are always given to the SDKs, which
 * would otherwise take one from the environment (OPENAI_BASE_URL,
 * ANTHROPIC_BASE_URL): where the key is sent follows the settings only.
 */
const PROVIDER_URL = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1" };

/**
 * The policy agent's model as set in the Admin console, or null if there is
 * no API key. The key comes from the settings only, never from the
 * environment: a key some other program on the machine uses must not end up
 * paying for the agent.
 */
export function agentModel({ provider, model, baseURL = PROVIDER_URL[provider], apiKey }: AgentSettings): LanguageModel | null {
  if (!apiKey) return null;
  return provider === "anthropic" ? createAnthropic({ apiKey, baseURL })(model!) : createOpenAI({ apiKey, baseURL })(model ?? DEFAULT_OPENAI_MODEL);
}

/**
 * What went wrong in a call to the model, fit to be stored, logged and
 * shown: providers and proxies may repeat the request's API key in their
 * error, so the key is taken out, and the message is kept short.
 */
export function modelError(e: unknown, apiKey: string | undefined): string {
  const message = e instanceof Error ? e.message : String(e);
  const safe = apiKey ? message.replaceAll(apiKey, "[API key]") : message;
  return safe.length > 500 ? `${safe.slice(0, 500)}…` : safe;
}

/** One minimal call to the model, to see whether the provider, model and key work. */
export async function testModel(model: LanguageModel, apiKey: string | undefined): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await generateText({ model, prompt: "Reply with the word OK.", maxRetries: 0, abortSignal: AbortSignal.timeout(30_000) });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: modelError(e, apiKey) };
  }
}
