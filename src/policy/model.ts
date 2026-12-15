import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import type { Config } from "../config.ts";

export const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

/** The policy agent's model as configured, or null if there is no API key. */
export function agentModel(agent: Config["agent"], env: Record<string, string | undefined>): LanguageModel | null {
  const { baseURL } = agent;
  if (agent.provider === "anthropic") {
    const apiKey = agent.apiKey ?? env.ANTHROPIC_API_KEY;
    return apiKey ? createAnthropic({ apiKey, baseURL })(agent.model!) : null;
  }
  const apiKey = agent.apiKey ?? env.OPENAI_API_KEY;
  return apiKey ? createOpenAI({ apiKey, baseURL })(agent.model ?? DEFAULT_OPENAI_MODEL) : null;
}
