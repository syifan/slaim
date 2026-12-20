import { generateText, isStepCount, type ContentPart, type LanguageModel, type ToolSet } from "ai";
import type { AgentEvent, AgentLogEntry, AgentToolCall, Store } from "../db.ts";
import type { PolicyEvent } from "./events.ts";
import { modelError } from "./model.ts";
import type { Redact } from "./redact.ts";
import { agentTools, localTime, snapshot } from "./tools.ts";

const INSTRUCTIONS = `
You are the policy agent of slaim, a job scheduler for a small team that shares a few machines.
You decide which jobs may start, when and on which machines. A deterministic scheduler then places
their tasks; you never decide about single tasks. People say what they want in their own words, in
admin policies, requests and job intents, and you carry it out with your tools.

You are woken by: a new job, a request, the end of a lasting request, a change of the policies,
a wake-up you scheduled, a job's first failed task, an expired reservation, a job that waits long.

- Every new job waits for your decision. Decide each one in this run: usually release it at once
  with release_jobs, all in one call; hold or cancel it only if a rule says so. If it needs other
  machines or another priority, set them in an earlier step.
- Policies go before lasting requests, and those before intents. Users trust each other: honour
  reasonable wishes.
- Answer every open request with resolve_request, in words its user understands. If it must also
  hold for later jobs or at later times, it is lasting. Decline what your tools cannot do.
- A rule that depends on time needs a wake-up at each change: apply it as it is now, and schedule
  the next change; when that wake-up fires, apply it and schedule the one after. The same for a
  hold that is to end at some time.
- If unfinishedJobsNotListed is not 0, page through all unfinished jobs with list_jobs before
  you apply or undo a rule that may concern them.
- When a rule ends, undo what was set for it, and cancel its wake-ups. Another rule may still need
  the same setting.
- Name the policy, request or intent in each reason, e.g. "request 3" or "policy 2". Reasons are shown on the website.
- Prefer keeping tasks from starting over killing them. Cancel a job only on the word of its owner
  or of a policy.
- Change as little as needed. Doing nothing is often right, e.g. for a failed task.

Finish with one or two sentences that summarise what you did and why.
`.trim();

/** The error of a run that ended because the head did; the provider has not failed. */
export const INTERRUPTED = "The head stopped during this run.";

/** The error of a run that ended because an admin turned the agent off. */
export const TURNED_OFF = "The agent was turned off during this run.";

/** The prompt names this many of the changes earlier attempts made, the latest ones. */
const EARLIER_CHANGES = 200;

const changeLine = (c: AgentLogEntry) => JSON.stringify({ at: new Date(c.at).toISOString(), run: c.runId, action: c.action, detail: c.detail, reason: c.reason });
const LEFT_OUT = "(left out after a failed attempt)";
/** The same without what the model wrote, which may repeat the text that a provider refuses. */
const bareChangeLine = (c: AgentLogEntry) => changeLine({ ...c, detail: { ...(c.detail as object), note: undefined }, reason: LEFT_OUT });

/** What the next attempt must know when earlier ones at these events failed after they had changed something. */
function earlierAttempts(store: Store, events: AgentEvent[]): string[] {
  const changes = store.changesOfFailedRuns(events.map((e) => e.id));
  if (changes.length === 0) return [];
  const left = changes.length - EARLIER_CHANGES;
  return [
    "## Changes made earlier for these events",
    "Earlier attempts at these events failed before they finished, after making the changes below.",
    "This is history: some may have been undone or changed since. Check the current state before you",
    "repeat one or rely on it, and do what is still missing.",
    ...(left > 0 ? [`(${left} older ones are not listed)`] : []),
    ...changes.slice(-EARLIER_CHANGES).map(bareChangeLine),
    "",
  ];
}

/** Of a request that has ended, the prompt names this many changes, the latest ones. */
const ENDED_CHANGES = 50;

/**
 * What the agent needs to undo what it set for requests that are no longer in
 * force. Free text, the user's and the model's, is given once only: after a
 * failed attempt it is left out, as it may be what the provider refuses, and
 * the request can no longer be withdrawn.
 */
function endedRequests(store: Store, events: AgentEvent[]): string[] {
  const ended = events.flatMap(({ id, event }) => {
    const request = event.type === "request_ended" && store.getRequest(event.requestId);
    return request ? { ...request, tried: store.wasTried(id) } : [];
  });
  if (ended.length === 0) return [];
  return [
    "## Requests that are no longer in force",
    "Undo what is still set because of them. Below each are the latest changes made in the runs about it",
    "or with a reason that names it. That is history, some of it for other reasons: check the current state.",
    ...ended.flatMap((r) => [
      JSON.stringify({
        id: r.id, user: r.user, status: r.status,
        ...(r.tried ? { text: LEFT_OUT } : { text: r.text, yourAnswer: r.resolution, why: r.endReason }),
      }),
      ...store.changesForRequest(r.id).slice(-ENDED_CHANGES).map((c) => `  ${(r.tried ? bareChangeLine : changeLine)(c)}`),
    ]),
    "",
  ];
}

/** The event as the agent is given it. The text of a request that a failed attempt has answered is left out, as it can no longer be withdrawn. */
function eventGiven(store: Store, { id, event }: AgentEvent): PolicyEvent {
  if (event.type !== "request_submitted" || !store.wasTried(id)) return event;
  const status = store.getRequest(event.requestId)?.status;
  return status === "done" || status === "declined" ? { ...event, text: LEFT_OUT } : event;
}

function prompt(store: Store, events: AgentEvent[]): string {
  const policies = store.listPolicies();
  const jobs = events.flatMap(({ event }) => ("jobId" in event ? event.jobId : []));
  const now = Date.now();
  return [
    "## Time",
    `It is ${new Date(now).toISOString()} (UTC). On this server, in the time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}, that is ${localTime(now)}.`,
    "Times that people give are in that time zone unless they say otherwise. Mind daylight saving time on later dates.",
    "",
    "## Events",
    ...events.map((e) => `${new Date(e.at).toISOString()} ${JSON.stringify(eventGiven(store, e))}`),
    "",
    ...endedRequests(store, events),
    ...earlierAttempts(store, events),
    "## Admin policies",
    ...(policies.length ? policies.map((p) => `- policy ${p.id}: ${p.text} (by ${p.author})`) : ["(none)"]),
    "",
    "## Cluster state",
    JSON.stringify(snapshot(store, jobs), null, 1),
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
  /** Stops the run; the reason is the run's error. */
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
    const submitted = new Set(events.flatMap(({ event }) => (event.type === "job_submitted" ? event.jobId : [])));
    const undecided = store.undecidedJobs().map((j) => j.id).filter((id) => submitted.has(id));
    if (undecided.length > 0) throw new Error(`No decision was made about job ${undecided.join(", ")}: every new job must be released, held or cancelled.`);
    store.finishAgentRun(runId, { summary: redact(result.text) });
    return true;
  } catch (e) {
    // The run's error is shown to every user.
    store.finishAgentRun(runId, { error: signal.aborted ? String(signal.reason) : modelError(e, redact) || "unknown error" });
    return false;
  }
}
