import { generateText, isStepCount, type ContentPart, type LanguageModel, type ToolSet } from "ai";
import { UNFINISHED_STATES, type AgentEvent, type AgentLogEntry, type AgentToolCall, type Store } from "../db.ts";
import { isCount, type PolicyEvent } from "./events.ts";
import { modelError } from "./model.ts";
import type { Redact } from "./redact.ts";
import { LEFT_OUT, agentTools, concernedWith, noteKey, stepEnded, localTime, sessionState, snapshot, type AgentHooks, type Concerned } from "./tools.ts";

const INSTRUCTIONS = `
You are the policy agent of slaim, a job scheduler for a small team that shares a few machines.
Scheduling has two levels, and you are the first: you decide which tasks run on which machine,
when and in which order, by putting them in the machines' queues. The dispatcher is the second: it
starts the tasks in each machine's queue in its order as soon as they fit there, and keeps the
machine safe; it decides nothing else, so nothing runs that you have not put in a queue. People say
what they want in their own words, in the global note, notes on machines, sessions and messages,
and you carry it out with your tools.
A session is a conversation in which its user and you can write at any time. Every job has one,
which its intent opens; and users start standalone ones to ask you for something. An agent may
write for the user.

A task is queued (in the global queue, on no machine) until you enqueue it: then it is pending in
one machine's queue, until the dispatcher starts it; it runs, and succeeds, fails or is cancelled.
In a machine's queue a task that does not fit at the moment waits, and later ones that fit start
before it. dequeue takes pending tasks back to the global queue, reorder moves a job's pending
tasks to the front or the end of a queue; running tasks stay where they are. A running task lost
with its machine is queued again, for you to place anew.

Events wake you, and a run is given those that came since the last one: up to 100, and if more wait
the next run follows at once.
You are woken at once by: a new job; a job that its owner held and has started (job_started); a new
standalone session, a message, the end of a lasting session, a change of the global note or of a
machine's note, a wake-up you scheduled.
Soon, but at most once a minute, by: a machine whose queue ran empty while tasks wait in the global
queue (queue_empty); a machine that became ready, draining, unreachable or in error, or was removed
(machine_changed); tasks that were lost (tasks_lost); tasks that were about to start on a machine
that was drained or went into error meanwhile, and wait in its queue again (tasks_returned); a job
whose pending tasks waited long.
Only every few minutes, the interval that the prompt tells, by: tasks that finished, every one,
counted by job and machine (tasks_finished); tasks that joined the global queue, e.g. added to an
open job (tasks_queued), but soon if a machine's queue is empty then.

- Keep every machine supplied until you are woken again: in this run, see to it that each has as
  many tasks as fit there at once and a few that wait in its queue, and in all about three intervals
  of work, the minutes that the prompt tells; more for a longer gap that you foresee. Tasks beyond
  that stay in the global queue: from there you can still send them anywhere. Judge by the minutes,
  not by how many tasks there are. The state shows how much work each machine has, running and
  pending (minutesOfWork; the tasksWithoutEstimate, of which nothing tells how long they take, are
  not in it), and how long a task of each job takes (minutesPerTask; null if nothing tells: then
  enqueue only what fits at once and a few more, until the first have succeeded and tell). For
  the machine's cores, its memory and its GPUs, each by itself, the minutes of all these tasks are
  added up, each task's times the share of it that the task needs; the largest of the three sums is
  minutesOfWork. Of a running task only what is left counts. enqueue tells how much work the machine
  then has. The figures are rough, from what the owner said or how long earlier runs took; query_job
  shows more of a job's tasks. Put tasks of one job on many machines in one enqueue call.
- Put tasks only where they can run: enqueue refuses a machine that has not the OS, architecture,
  labels or size a job's tasks need, and says why; choose another one then. Whether a machine has
  what else they need, e.g. a program or access to a site, judge by the notes and by where such
  tasks succeeded; one known to lack it is no choice. If nothing tells, do not wait to find out:
  take the likeliest machine. Of a big job put only a few tasks there first, and more once they have
  succeeded or have run for some minutes: schedule a wake-up for that. If they fail, their owner
  sees why. A job its owner holds cannot be enqueued until they start it, which wakes you.
- Deal with a new job in this run: put its tasks in queues until the machines have the work said
  above; the rest stays in the global queue. If the machines have that much work already, the notes,
  sessions and intents decide whose tasks go first: reorder, or take pending ones back. A small or
  urgent job is not to wait behind a big sweep merely because the queues are full: enqueue it all
  the same and move it to the front. Without such a reason a job waits in the global queue for its
  turn.
- Apart from waiting for its turn, only a rule holds a job back: the global note, a machine's note,
  a session in force, or the word of its owner or an admin that it is to wait. You schedule, you do
  not vet: users are trusted, and what a job runs, where its code and files come from, also those
  that arrive after it started, and what it accesses are its owner's business. Unless a rule speaks
  of it, never hold a job back for that, ask about it or comment on it, also when you cannot see the
  code.
- Rules go before supplying machines. Express every rule as what you put in which queue:
  - exclusive use of a machine: enqueue only that user's tasks there, and take the others' pending
    tasks back (dequeue);
  - shares, e.g. 2:1 between two users: top up the queues with their tasks in that ratio;
  - hours, e.g. "nobody on m5 from 22:00 to 06:00": when they begin, take the pending tasks back
    from m5 and enqueue nothing there until they end; tasks running then may finish;
  - limits, e.g. "at most 2 cores on m5 at night": keep no more pending and running there than
    the limit allows;
  - order: reorder, or enqueue what comes first first.
- The dispatcher keeps machines safe by itself: it books memory by what a program was seen to use,
  starts only a few tasks of a program whose memory use is unknown, and starts nothing on a machine
  that is busy or draining. Pending tasks that wait long may have others before them or be held back
  by it; leave them, or move them to a machine with more room.
- A machine that is unreachable or in error keeps its pending tasks; take them back and place them
  elsewhere if it does not come back soon. Take the pending tasks back from a draining machine.
- The global note and machines' notes are the admins' word and go before lasting sessions, and
  those before intents. Users trust each other: honour reasonable wishes.
- What an admin states for the whole cluster belongs in the global note (set_global_note), what
  about one machine in its note (set_machine_note), a fact or a rule for everybody; keep what still
  holds. What other users want stays their own session.
- Answer every open standalone session with resolve_session, in words its user understands; one
  whose awaitingReply is true not yet, only after the reply. If it must also hold for later jobs or
  at later times, it is lasting. Decline what your tools cannot do.
- Answer a message if it needs an answer; none to thanks. What it changes about a session in force,
  say in a new answer with resolve_session.
- Ask (send_message with question) only if the answer would change what you do: one short message,
  which also says what you do meanwhile. Go on with what can be undone under a sensible reading, and
  deal with a new job in this run all the same, unless the question is whether a rule forbids it to
  run now. While awaitingReply is true, write nothing more there, and wait with what cannot be
  undone. The reply wakes another run, which is given it; a reply that comes during this run is not
  for this run.
- A session's later messages may change what its first words say. Before you act on a job's intent,
  a session or a message in a way that cannot be undone, and before you write in a session or
  answer it, read all that was said there: if the prompt does not show it, call query_job or
  query_session. What a query shows counts from your next step: act there.
- If a session's texts were left out after a failed attempt, leave that session alone in this run:
  you can neither write there nor act on what was said there. Say so in your summary. A later run,
  given the session again, can ask its author to write it again in other words.
- A rule that depends on time needs a wake-up at each change: apply it as it is now, and schedule
  the changes with schedule_wakeup, a repeating one for what recurs, e.g. every day at 22:00 and at
  06:00. In its note write the rule and its hours, e.g. "session 3: nobody on marin-5 from 22:00
  to 06:00", not just "start" or "stop". A wake-up can come late, past more than one change, e.g.
  after the head was down or while your provider failed: when one fires, work out from nowLocal
  what the rule says at this time, and change the queues to that.
- If unfinishedJobsNotListed is not 0, page through all unfinished jobs with list_jobs before
  you apply or undo a rule that may concern them. Of a machine's queue the state shows the jobs
  that waited longest and counts the others (otherJobs), of a job the machines with most of its
  tasks (pendingOnOtherMachines counts the rest): query_machine shows a queue in its order, a part at
  a time.
- When a rule ends, undo what was set for it, and cancel its wake-ups. Another rule may still need
  the same.
- Name the session, message, note or intent in each reason, e.g. "session 3" or "message 12".
  Reasons are shown on the website.
- Prefer keeping tasks from starting over killing them. Cancel a job only on the word of its owner
  or of the global note.
- Change no more than needed. A failed task, for example, usually needs nothing from you.

Finish with one or two sentences that summarise what you did and why.
`.trim();

/** The error of a run that ended because the head did; the provider has not failed. */
export const INTERRUPTED = "The head stopped during this run.";

/** The error of a run that ended because an admin turned the agent off. */
export const TURNED_OFF = "The agent was turned off during this run.";

/** The prompt names this many of the changes earlier attempts made, the latest ones. */
const EARLIER_CHANGES = 200;

const changeLine = (c: AgentLogEntry) => JSON.stringify({ at: new Date(c.at).toISOString(), run: c.runId, action: c.action, detail: c.detail, reason: c.reason });
/** The same without what the model wrote, which may repeat the text that a provider refuses. */
const bareChangeLine = (c: AgentLogEntry) => changeLine({ ...c, detail: { ...(c.detail as object), note: undefined, noteBefore: undefined }, reason: LEFT_OUT });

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

/** Of a session that has ended, the prompt names this many changes, the latest ones. */
const ENDED_CHANGES = 50;

/**
 * What the agent needs to undo what it set for sessions that are no longer in
 * force. Free text, the user's and the model's, is given once only: after a
 * failed attempt it is left out, as it may be what the provider refuses, and
 * the session can no longer be withdrawn.
 */
function endedSessions(store: Store, events: AgentEvent[], about: Concerned): string[] {
  const ended = events.flatMap(({ event }) => {
    const session = event.type === "session_ended" && store.getSession(event.sessionId);
    return session ? { ...session, tried: !!about.sessions.get(session.id) } : [];
  });
  if (ended.length === 0) return [];
  return [
    "## Sessions that are no longer in force",
    "Undo what is still set because of them. Below each are the latest changes made in the runs about it",
    "or with a reason that names it. That is history, some of it for other reasons: check the current state.",
    ...ended.flatMap((s) => [
      JSON.stringify({
        sessionId: s.id, user: s.user, status: s.status,
        ...(s.tried ? { text: LEFT_OUT } : { ...sessionState(store, s, about), yourAnswer: s.resolution, why: s.endReason }),
      }),
      ...store.changesForSession(s.id).slice(-ENDED_CHANGES).map((c) => `  ${(s.tried ? bareChangeLine : changeLine)(c)}`),
    ]),
    "",
  ];
}

/**
 * What the events are about. The texts of a job or a session are left out if
 * a failed attempt was given an event about it and it is finished or answered
 * by now: they may be what the provider refuses, and can no longer be taken
 * back by cancelling or withdrawing. A job and its session go together.
 * Counts of tasks are about no job's texts: the prompt lists the job as any other.
 */
function concerned(store: Store, events: AgentEvent[]): Concerned {
  const about = concernedWith();
  about.globalNote = store.getGlobalNote();
  about.notes.add(noteKey(null, about.globalNote));
  const mark = (map: Map<number, boolean>, id: number, leftOut: boolean) => map.set(id, leftOut || (map.get(id) ?? false));
  for (const { id, event } of events) {
    if (isCount(event)) continue;
    const tried = store.wasTried(id);
    if ("messageId" in event && event.messageId !== undefined) about.messages.push(event.messageId);
    const session = "sessionId" in event ? store.getSession(event.sessionId) : undefined;
    const jobId = "jobId" in event && event.jobId !== undefined ? event.jobId : session?.jobId;
    if (jobId !== undefined && jobId !== null) {
      const job = store.getJobSummary(jobId);
      const leftOut = tried && !!job && !UNFINISHED_STATES.includes(job.state);
      mark(about.jobs, jobId, leftOut);
      if (job) mark(about.sessions, job.sessionId, leftOut);
    } else if (session) {
      // Only a standalone one that is open or in force can still be withdrawn.
      mark(about.sessions, session.id, tried && !["open", "lasting"].includes(session.status!));
    }
  }
  return about;
}

/** The event as the agent is given it; of tasks that finished, were lost or were returned on a machine, with how many of the job are pending there. */
function eventGiven(store: Store, { event }: AgentEvent, about: Concerned): PolicyEvent | (PolicyEvent & { pendingThere: number }) {
  if (event.type === "session_started" && about.sessions.get(event.sessionId)) return { ...event, text: LEFT_OUT };
  if (event.type === "job_submitted" && about.jobs.get(event.jobId)) return { ...event, intent: LEFT_OUT };
  if ((event.type === "tasks_finished" || event.type === "tasks_lost" || event.type === "tasks_returned") && event.machine !== null) {
    return { ...event, pendingThere: store.countTasks({ jobId: event.jobId, machine: event.machine, state: "pending" }) };
  }
  return event;
}

/** Each machine is to have work for this many of the intervals in which tasks that finish wake the agent: a late or failed run then leaves none without. */
const INTERVALS_OF_WORK = 3;

function prompt(store: Store, events: AgentEvent[], about: Concerned, wakeMinutes: number): string {
  const now = Date.now();
  return [
    "## Time",
    `It is ${new Date(now).toISOString()} (UTC). On this server, in the time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone}, that is ${localTime(now)}.`,
    "Times that people give are in that time zone unless they say otherwise. Mind daylight saving time on later dates.",
    `Tasks that finish wake you again no sooner than ${wakeMinutes} minutes after this run began: give each machine about ${Math.round(INTERVALS_OF_WORK * wakeMinutes)} minutes of work.`,
    "",
    "## Events",
    ...events.map((e) => `${new Date(e.at).toISOString()} ${JSON.stringify(eventGiven(store, e, about))}`),
    "",
    ...endedSessions(store, events, about),
    ...earlierAttempts(store, events),
    "## Global note",
    "The admins' word about the whole cluster.",
    // As it is stored: what `replaces` must match.
    about.globalNote || "(none)",
    "",
    "## Cluster state",
    JSON.stringify(snapshot(store, about), null, 1),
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
  /** How often tasks that finish wake it, for the prompt: see the setting. */
  wakeMinutes: number;
  /** Takes the API keys out of everything that is stored. */
  redact: Redact;
  /** Stops the run; the reason is the run's error. */
  signal: AbortSignal;
  /** What the tools set going outside the database. */
  hooks: AgentHooks;
}

/**
 * One attempt of the policy agent at a batch of events. What it was given,
 * each of its steps and every change it makes are recorded in the database.
 * Returns whether it succeeded; only then are the events handled.
 */
export async function runAgent(store: Store, events: AgentEvent[], options: AgentOptions): Promise<boolean> {
  const { model, provider, modelName, maxSteps, wakeMinutes, redact, signal, hooks } = options;
  const about = concerned(store, events);
  // The model gets what is recorded: a key someone pasted into a session must not reach another provider.
  const given = { instructions: redact(INSTRUCTIONS), prompt: redact(prompt(store, events, about, wakeMinutes)) };
  const runId = store.startAgentRun({ eventIds: events.map((e) => e.id), provider: redact(provider), model: redact(modelName), ...given });

  const tools = agentTools(store, runId, redact, signal, about, hooks);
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
          stepEnded(about);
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
    store.finishAgentRun(runId, { error: signal.aborted ? String(signal.reason) : modelError(e, redact) || "unknown error" });
    return false;
  }
}
