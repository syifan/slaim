/** A scripted model for the policy agent. */
import { MockLanguageModelV4 } from "ai/test";

const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};
export const say = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] });
export const call = (...calls: [tool: string, input: unknown][]) => ({
  content: calls.map(([toolName, input], i) => ({ type: "tool-call" as const, toolCallId: `call-${i}`, toolName, input: JSON.stringify(input) })),
  finishReason: { unified: "tool-calls" as const, raw: undefined },
  usage,
  warnings: [],
});
/** Lets jobs start, as the agent does with most. */
export const release = (...jobIds: number[]) => call(["release_jobs", { jobIds, reason: "nothing against it" }]);
export type Answer = ReturnType<typeof say> | ReturnType<typeof call>;
/** A model that gives the answers in turn; an Error is thrown. */
export const scripted = (...answers: (Answer | Error)[]) =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      const next = answers.shift() ?? new Error("no answer left");
      if (next instanceof Error) throw next;
      return next;
    },
  });
