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
/** Puts the queued tasks of jobs in a machine's queue, up to 1000 of each, as the agent does with most. */
export const enqueue = (machine: string, ...jobIds: number[]) =>
  call(["enqueue", { entries: jobIds.map((jobId) => ({ machine, jobId, count: 1000 })), reason: "nothing against it" }]);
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
/**
 * A model that answers each run by the events in its prompt, as an agent
 * would: `react` gives the tool calls of its first step, or null for none;
 * a run ends after one step of tool calls.
 */
export const reacting = (react: (events: string) => Answer | null) =>
  new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      if (prompt.at(-1)!.role === "tool") return say("Done.");
      const text = (prompt.find((m) => m.role === "user")!.content as { text: string }[])[0]!.text;
      return react(text.split("## Events\n")[1]!.split("\n\n## ")[0]!) ?? say("Nothing to do.");
    },
  });
