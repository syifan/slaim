import { generateText, isStepCount, type LanguageModel } from "ai";
import type { Store } from "../db.ts";
import type { PolicyEvent } from "./events.ts";
import { modelError } from "./model.ts";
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

function prompt(store: Store, events: PolicyEvent[]): string {
  const policies = store.listPolicies();
  return [
    "## Events",
    ...events.map((e) => JSON.stringify(e)),
    "",
    "## Admin policies",
    ...(policies.length ? policies.map((p) => `- ${p.text} (by ${p.author})`) : ["(none)"]),
    "",
    "## Cluster state",
    JSON.stringify(snapshot(store), null, 1),
  ].join("\n");
}

/**
 * One run of the policy agent over a batch of events. The run, the agent's
 * summary and every change it makes are recorded in the database.
 *
 * A request can be handed over more than once, e.g. again when the agent is
 * turned on while the request is queued or an earlier run is still at work
 * on it. It is kept once, and left out if it has been answered by the time
 * its turn comes; nothing runs if no event is left.
 */
export async function runAgent(store: Store, model: LanguageModel, events: PolicyEvent[], options: { maxSteps: number; apiKey?: string | undefined }): Promise<void> {
  const requests = new Set<number>();
  events = events.filter((e) => {
    if (e.type !== "request_submitted") return true;
    if (requests.has(e.requestId) || store.getRequest(e.requestId)?.status !== "open") return false;
    requests.add(e.requestId);
    return true;
  });
  if (events.length === 0) return;
  const runId = store.startAgentRun(events);
  try {
    const result = await generateText({
      model,
      instructions: INSTRUCTIONS,
      prompt: prompt(store, events),
      tools: agentTools(store, runId),
      stopWhen: isStepCount(options.maxSteps),
    });
    store.finishAgentRun(runId, { summary: result.text });
  } catch (e) {
    // The run's error is shown to every user.
    store.finishAgentRun(runId, { error: modelError(e, options.apiKey) });
  }
}
