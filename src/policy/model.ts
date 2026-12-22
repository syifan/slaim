import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import { generateText, type LanguageModel } from "ai";
import { Agent, fetch as undiciFetch } from "undici";
import type { ProviderSettings } from "../settings.ts";
import { chatgptModel } from "./chatgpt-model.ts";
import type { ChatGPT } from "./chatgpt.ts";
import type { Redact } from "./redact.ts";

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

/**
 * The providers' own endpoints. They are always given to the SDKs, which
 * would otherwise take one from the environment (OPENAI_BASE_URL,
 * ANTHROPIC_BASE_URL): where the key is sent follows the settings only.
 */
const PROVIDER_URL = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1" };

/**
 * `fetch` for calls to a model, which may take as long as they need. Node's
 * own gives up when an answer takes more than 300 s to begin, or pauses for
 * as long. A connection that breaks still ends the call: undici has the
 * system probe an idle one (TCP keep-alive, first after 60 s), so that also
 * a server that vanished without a word is noticed.
 */
const unhurried = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
const modelFetch = ((input: string | URL, init?: object) => undiciFetch(input, { ...init, dispatcher: unhurried })) as unknown as typeof fetch;

/** The name of the model these settings choose. */
export const modelName = ({ model }: ProviderSettings): string => model ?? DEFAULT_OPENAI_MODEL;

/**
 * Whether an admin has set this provider up: it has an API key, or somebody
 * signed in to ChatGPT. A sign-in that OpenAI has ended still counts, like a
 * key that does not work any more: nobody has turned the agent off, and its
 * failed runs say what is wrong.
 */
export const isSetUp = ({ provider, apiKey }: ProviderSettings, chatgpt: ChatGPT): boolean =>
  provider === "chatgpt" ? chatgpt.view().state !== "none" : apiKey !== undefined;

/**
 * The model as set in the Admin console, or null if its provider is not set
 * up. The key comes from the settings only, never from the environment: a
 * key some other program on the machine uses must not end up paying for the
 * agent. With `evenAtRest` a ChatGPT plan is used also while it is left alone.
 */
export function agentModel(settings: ProviderSettings, chatgpt: ChatGPT, fetch = modelFetch, evenAtRest = false): LanguageModel | null {
  if (!isSetUp(settings, chatgpt)) return null;
  const { provider, apiKey } = settings;
  if (provider === "chatgpt") return chatgptModel(modelName(settings), chatgpt, fetch, evenAtRest);
  const { baseURL = PROVIDER_URL[provider] } = settings;
  return (provider === "anthropic" ? createAnthropic : createOpenAI)({ apiKey, baseURL, fetch })(modelName(settings));
}

/**
 * What went wrong in a call to the model, fit to be stored, logged and
 * shown: providers and proxies may repeat the request's API key in their
 * error, so the keys are taken out, and the message is kept short.
 */
export function modelError(e: unknown, redact: Redact): string {
  const safe = redact(e instanceof Error ? e.message : String(e));
  return safe.length > 500 ? `${safe.slice(0, 500)}…` : safe;
}

/** One minimal call to the model, to see whether the provider, model and key work. */
export async function testModel(model: LanguageModel, redact: Redact): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await generateText({ model, prompt: "Reply with the word OK.", maxRetries: 0, abortSignal: AbortSignal.timeout(30_000) });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: modelError(e, redact) };
  }
}
