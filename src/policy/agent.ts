import { generateText, isStepCount, type ContentPart, type LanguageModel, type ToolSet } from "ai";
import type { AgentEvent, AgentToolCall, Store } from "../db.ts";
import { modelError } from "./model.ts";
import type { Redact } from "./redact.ts";
import { agentTools, snapshot } from "./tools.ts";

const INSTRUCTIONS = `
You are the policy agent of slaim, a job scheduler for a small team that shares a few machines.

A deterministic scheduler places tasks on machines. You never place tasks. You only adjust its
parameters with your tools: job priorities, machine preferences, exclusive machine reservations,
per-user core quotas and the memory-learning settings. Change as little as needed.

You are woken by events: a user's request, a new job with an intent, a change of the admins'
policies, a job's first failed task, an expired reservation, a job that has waited long.
Decide what, if anything, should change, under these rules:

- The admins' policies are binding. Apply them when they conflict with a user's wish.
- Team members trust each other; honour reasonable requests and intents.
- Resolve every open request with resolve_request, as done or declined, with a reason the
  user can understand. Decline what your tools cannot do, and say so.
- Give a specific reason for every change. Reasons are shown on the website.
- Doing nothing is often right, e.g. for a failed task that needs no scheduling change.

Finish with one or two sentences that summarise what you did and why.
`.trim();

/** The error of a run that ended because the head did; the provider has not failed. */
export const INTERRUPTED = "The head stopped during this run.";

/** The prompt names this many of the changes earlier attempts made, the latest ones. */
const EARLIER_CHANGES = 200;

/** What the next attempt must know when earlier ones at these events failed after they had changed something. */
function earlierAttempts(store: Store, events: AgentEvent[]): string[] {
  const changes = store.changesOfFailedRuns(events.map((e) => e.id));
  if (changes.length === 0) return [];
  const left = changes.length - EARLIER_CHANGES;
  return [
    "## Changes already made for these events",
    "Earlier attempts at these events failed before they finished, after making the changes below.",
    "They are in force. Do not make them again; do what is still missing.",
    ...(left > 0 ? [`(${left} older ones are not listed)`] : []),
    ...changes.slice(-EARLIER_CHANGES).map((c) => JSON.stringify({ at: new Date(c.at).toISOString(), run: c.runId, action: c.action, detail: c.detail, reason: c.reason })),
    "",
  ];
}

function prompt(store: Store, events: AgentEvent[]): string {
  const policies = store.listPolicies();
  return [
    "## Events",
    ...events.map((e) => `${new Date(e.at).toISOString()} ${JSON.stringify(e.event)}`),
    "",
    ...earlierAttempts(store, events),
    "## Admin policies",
    ...(policies.length ? policies.map((p) => `- ${p.text} (by ${p.author})`) : ["(none)"]),
    "",
    "## Cluster state",
    JSON.stringify(snapshot(store), null, 1),
  ].join("\n");
}

/** The tool calls of one step, each with what came back, without API keys; the tools have taken them out of their results. */
function toolCalls(content: ContentPart<ToolSet>[], tools: ToolSet, redact: Redact): AgentToolCall[] {
  return content
    .filter((part) => part.type === "tool-call")
    .map(({ toolCallId, toolName, input: given }) => {
      // The model may also have asked for a tool that does not exist.
      const tool = Object.hasOwn(tools, toolName) ? toolName : redact(toolName);
      const input = redact(given);
      const result = content.find((part) => (part.type === "tool-result" || part.type === "tool-error") && part.toolCallId === toolCallId);
      if (result?.type === "tool-result") return { tool, input, output: result.output };
      const error = result?.type === "tool-error" ? result.error : "no result";
      return { tool, input, error: redact(String(error)) };
    });
}

export interface AgentOptions {
  model: LanguageModel;
  /** For the record. */
  provider: string;
  modelName: string;
  maxSteps: number;
  /** Takes the API keys out of everything that is stored. */
  redact: Redact;
  /** Stops the run. */
  signal: AbortSignal;
}

/**
 * One attempt of the policy agent at a batch of events. What it was given,
 * each of its steps and every change it makes are recorded in the database.
 * Returns whether it succeeded; only then are the events handled.
 */
export async function runAgent(store: Store, events: AgentEvent[], options: AgentOptions): Promise<boolean> {
  const { model, provider, modelName, maxSteps, redact, signal } = options;
  // The model gets what is recorded: a key someone pasted into a request must not reach the other provider.
  const given = { instructions: redact(INSTRUCTIONS), prompt: redact(prompt(store, events)) };
  const runId = store.startAgentRun({ eventIds: events.map((e) => e.id), provider: redact(provider), model: redact(modelName), ...given });

  const tools = agentTools(store, runId, redact, signal);
  let steps = 0;
  let unrecorded: unknown;
  // Also for a model that does not heed the signal: whatever it answers later, the tools refuse and no step is recorded.
  const stopped = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  try {
    const result = await Promise.race([
      stopped,
      generateText({
        model,
        ...given,
        tools,
        // Nobody sees an answer past a step that could not be recorded: no more steps then.
        stopWhen: [isStepCount(maxSteps), () => unrecorded !== undefined],
        abortSignal: signal,
        // A failed call fails the attempt, so that every one is on record; the engine tries again.
        maxRetries: 0,
        onStepEnd: ({ reasoningText, text, content, usage }) => {
          if (signal.aborted) return;
          try {
            store.addAgentStep(runId, {
              step: ++steps,
              reasoning: redact(reasoningText || null),
              text: redact(text),
              toolCalls: toolCalls(content, tools, redact),
              inputTokens: usage.inputTokens ?? null,
              outputTokens: usage.outputTokens ?? null,
            });
          } catch (e) {
            unrecorded = e; // the SDK ignores what a callback throws
          }
        },
      }),
    ]);
    if (unrecorded !== undefined) throw unrecorded;
    if (result.finishReason === "tool-calls") throw new Error(`The agent was not done after ${maxSteps} steps, the most a run may take.`);
    if (result.finishReason !== "stop") throw new Error(`The model did not finish its answer (reason given: ${result.finishReason}).`);
    store.finishAgentRun(runId, { summary: redact(result.text) });
    return true;
  } catch (e) {
    // The run's error is shown to every user.
    store.finishAgentRun(runId, { error: signal.aborted ? INTERRUPTED : modelError(e, redact) || "unknown error" });
    return false;
  }
}
