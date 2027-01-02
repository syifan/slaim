import type { ByAgent, QueueChange, Store, Task } from "../db.ts";
import type { Redact } from "./redact.ts";

/**
 * Things that happen in the cluster and that the policy agent may care about;
 * every one wakes it, some later than others (see `urgency`). An event that
 * carries a message (`messageId`) gives it to the run that is given the
 * event: the first words of a session, a job's intent, or a later message.
 *
 * Tasks are counted: an event about tasks is about those of one job, on one
 * machine, and those that come before a run is given it add up (see
 * `Store.addAgentEvent`).
 */
export type PolicyEvent =
  | { type: "session_started"; sessionId: number; messageId: number; user: string; text: string }
  // `messageId` and `intent`: its intent, the first message of its session, if it has one.
  | { type: "job_submitted"; jobId: number; sessionId: number; messageId?: number; user: string; intent: string }
  | { type: "global_note_changed" }
  // Its owner started a job they had held: so many of its tasks may now be put in machines' queues.
  | { type: "job_started"; jobId: number; tasks: number }
  // Tasks joined the global queue: added to an open job, or back from the queue of a machine that was removed.
  | { type: "tasks_queued"; jobId: number; tasks: number }
  // The agent is now given so many tasks in the global queue that it was not, as they have a briefing or none could be written; or what one says of them has changed (policy/briefer.ts).
  | { type: "tasks_briefed"; jobId: number; tasks: number }
  // Tasks ended: on a machine, or in the global queue (`machine` null: cancelled before they were put in a machine's queue).
  | { type: "tasks_finished"; jobId: number; machine: string | null; succeeded: number; failed: number; cancelled: number }
  // Running tasks that were lost with their machine, whose process vanished, that could not be started, or that Slurm ended as their time was up: they are queued again.
  | { type: "tasks_lost"; jobId: number; machine: string; tasks: number }
  // Tasks the dispatcher had begun to start on a machine that stopped taking tasks (drained or in error) before the start was sent: they wait in its queue again, at their places.
  | { type: "tasks_returned"; jobId: number; machine: string; tasks: number }
  // Running tasks that were stopped as the machine ran short of memory, or by Slurm as they used more than was booked: they are queued again.
  | { type: "tasks_stopped"; jobId: number; machine: string; tasks: number }
  // Pending tasks that the machine can no longer hold, e.g. as an admin raised the memory reserve: they are in the global queue again.
  | { type: "tasks_too_large"; jobId: number; machine: string; tasks: number }
  // Pending tasks of a user whose account on the partition of a Slurm cluster does not work any more: they are in the global queue again.
  | { type: "tasks_shut_out"; jobId: number; machine: string; tasks: number }
  // The account of a user with queued tasks has begun to work on a partition of a Slurm cluster that takes tasks: theirs may be put there now.
  | { type: "account_works"; user: string; machine: string }
  // `status` as the agent sees it: "ready", "draining", "unreachable", "error", or "removed".
  | { type: "machine_changed"; machine: string; status: string }
  // An admin changed how much slaim may use of the machine.
  | { type: "machine_limits_changed"; machine: string }
  // The last task in the machine's queue was started, while tasks waited in the global queue. Not told of a queue that the agent emptied.
  | { type: "queue_empty"; machine: string }
  // None of its pending tasks has started for a long time, or one of its tasks has waited in Slurm for so long.
  | { type: "job_waiting_long"; jobId: number }
  | { type: "session_ended"; sessionId: number; user: string }
  // `user` is whose session it is; `jobId` that of its job, if it is a job's. The text is in the session.
  | { type: "message_posted"; messageId: number; user: string; sessionId: number; jobId?: number }
  | { type: "machine_note_changed"; machine: string }
  | { type: "wakeup_due"; wakeupId: number; at: number; note: string };

/** The events that count tasks. */
export const COUNT_EVENTS = ["tasks_queued", "tasks_briefed", "tasks_finished", "tasks_lost", "tasks_returned", "tasks_stopped", "tasks_too_large", "tasks_shut_out"] as const;
export type CountEvent = Extract<PolicyEvent, { type: (typeof COUNT_EVENTS)[number] }>;

export const isCount = (event: PolicyEvent): event is CountEvent => (COUNT_EVENTS as readonly string[]).includes(event.type);

/**
 * How soon an event starts a run of the agent: `now`, or not before some time
 * after the last run began (`soon` a minute, `routine` as an admin sets it),
 * so that one run deals with more; or `briefed`, not at all, as the agent is
 * not given the tasks it is about before they are briefed, and then another
 * event follows. `now` is what people say or change, and a time that has
 * come; `soon` is that there are other machines to fill than before, or tasks
 * that a person has submitted. All else is `routine`: that tasks end, come
 * back or come from a source happens all the time, and the machines have work
 * for longer in their queues.
 */
export function urgency(event: PolicyEvent, store: Pick<Store, "awaitsBriefing" | "isFromSource">): "now" | "soon" | "routine" | "briefed" {
  switch (event.type) {
    case "session_started":
    case "session_ended":
    case "message_posted":
    case "global_note_changed":
    case "machine_note_changed":
    case "wakeup_due":
      return "now";
    case "job_submitted":
    case "job_started":
      return store.awaitsBriefing(event.jobId) ? "briefed" : "now";
    case "machine_changed":
    case "machine_limits_changed":
    case "account_works":
      return "soon";
    case "tasks_briefed":
      return store.isFromSource(event.jobId) ? "routine" : "soon";
    case "tasks_queued":
    case "tasks_lost":
    case "tasks_stopped":
    case "tasks_too_large":
    case "tasks_shut_out":
      return store.awaitsBriefing(event.jobId) ? "briefed" : "routine";
    case "queue_empty":
    case "tasks_finished":
    case "tasks_returned":
    case "job_waiting_long":
      return "routine";
  }
}

/** The counts of two events of the same kind, job and machine, added up. */
export function addCounts<T extends CountEvent>(a: T, b: T): T {
  const sum: Record<string, unknown> = { ...a };
  for (const [key, value] of Object.entries(b)) {
    if (typeof value === "number" && key !== "jobId") sum[key] = ((sum[key] as number | undefined) ?? 0) + value;
  }
  return sum as T;
}

/**
 * Whether an event that comes while the agent is off waits for it to be
 * turned on. A change of the rules does, as the agent's decisions apply again
 * then, and so does a message; and what tells about the tasks and the
 * machines, which the agent must keep supplied. Open sessions and jobs it
 * was never told about are handed over again anyway.
 */
export const outlastsOff = (event: PolicyEvent): boolean =>
  [
    "global_note_changed", "session_ended", "wakeup_due", "message_posted", "machine_note_changed",
    "job_started", "machine_changed", "machine_limits_changed", "account_works", "queue_empty",
  ].includes(event.type) || isCount(event);

/**
 * Cancels a job, for its owner or for the policy agent, and tells the agent
 * in the same transaction how many of its tasks were cancelled where, as for
 * tasks that ended: the room they leave may want filling. Returns those
 * counts. Its running tasks are killed with the next poll of their machines.
 */
export function cancelJob(store: Store, emit: (event: PolicyEvent) => void, jobId: number, by?: ByAgent): { machine: string | null; tasks: number }[] {
  return store.transaction(() => {
    const cancelled = store.cancelJob(jobId, by);
    for (const { machine, tasks } of cancelled) emit({ type: "tasks_finished", jobId, machine, succeeded: 0, failed: 0, cancelled: tasks });
    return cancelled;
  });
}

/** Cancels one task and tells the agent, likewise. Returns the task as it was; undefined, with nothing changed, if it had finished. */
export function cancelTask(store: Store, emit: (event: PolicyEvent) => void, taskId: number): Task | undefined {
  return store.transaction(() => {
    const before = store.cancelTask(taskId);
    if (before) emit({ type: "tasks_finished", jobId: before.jobId, machine: before.state === "queued" ? null : before.machine, succeeded: 0, failed: 0, cancelled: 1 });
    return before;
  });
}

/** Tells the agent of tasks that went back to the global queue from machines' queues: one event per job. */
export function emitRequeued(emit: (event: PolicyEvent) => void, back: QueueChange[]): void {
  for (const [jobId, changes] of Map.groupBy(back, (c) => c.jobId)) {
    emit({ type: "tasks_queued", jobId, tasks: changes.reduce((n, c) => n + c.tasks, 0) });
  }
}

/** The event with its free text redacted; what it is and whom it is about stay as they are. */
export function redactEvent(event: PolicyEvent, redact: Redact): PolicyEvent {
  if (event.type === "session_started") return { ...event, text: redact(event.text) };
  if (event.type === "job_submitted") return { ...event, intent: redact(event.intent) };
  if (event.type === "wakeup_due") return { ...event, note: redact(event.note) };
  return event;
}
