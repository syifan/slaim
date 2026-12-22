import type { QueueChange, Store } from "../db.ts";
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
  // Tasks ended: on a machine, or in the global queue (`machine` null: cancelled before they were put in a machine's queue).
  | { type: "tasks_finished"; jobId: number; machine: string | null; succeeded: number; failed: number; cancelled: number }
  // Running tasks that were lost with their machine, whose process vanished, or that could not be started: they are queued again.
  | { type: "tasks_lost"; jobId: number; machine: string; tasks: number }
  // Tasks the dispatcher had begun to start on a machine that stopped taking tasks (drained or in error) before the start was sent: they wait in its queue again, at their places.
  | { type: "tasks_returned"; jobId: number; machine: string; tasks: number }
  // `status` as the agent sees it: "ready", "draining", "unreachable", "error", or "removed".
  | { type: "machine_changed"; machine: string; status: string }
  // The last task in the machine's queue was started, while tasks waited in the global queue. Not told of a queue that the agent emptied.
  | { type: "queue_empty"; machine: string }
  | { type: "job_waiting_long"; jobId: number }
  | { type: "session_ended"; sessionId: number; user: string }
  // `user` is whose session it is; `jobId` that of its job, if it is a job's. The text is in the session.
  | { type: "message_posted"; messageId: number; user: string; sessionId: number; jobId?: number }
  | { type: "machine_note_changed"; machine: string }
  | { type: "wakeup_due"; wakeupId: number; at: number; note: string };

/** The events that count tasks. */
export const COUNT_EVENTS = ["tasks_queued", "tasks_finished", "tasks_lost", "tasks_returned"] as const;
export type CountEvent = Extract<PolicyEvent, { type: (typeof COUNT_EVENTS)[number] }>;

export const isCount = (event: PolicyEvent): event is CountEvent => (COUNT_EVENTS as readonly string[]).includes(event.type);

/**
 * How soon an event starts a run of the agent: `now`, or not before some time
 * after the last run began (`soon` a minute, `routine` as an admin sets it),
 * so that one run deals with more. `now` is what someone waits for, a change
 * of the rules, and a time that has come; `soon` is what may leave a machine
 * without work, or tasks on a machine that does not run them; `routine` is
 * what happens all the time, as machines have work in their queues.
 * `queueIsEmpty` tells whether a machine that takes tasks has none in its queue.
 */
export function urgency(event: PolicyEvent, queueIsEmpty: () => boolean): "now" | "soon" | "routine" {
  switch (event.type) {
    case "session_started":
    case "session_ended":
    case "message_posted":
    case "job_submitted":
    case "job_started":
    case "global_note_changed":
    case "machine_note_changed":
    case "wakeup_due":
      return "now";
    case "queue_empty":
    case "machine_changed":
    case "tasks_lost":
    case "tasks_returned":
    case "job_waiting_long":
      return "soon";
    case "tasks_queued":
      return queueIsEmpty() ? "soon" : "routine";
    case "tasks_finished":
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
    "job_started", "tasks_queued", "tasks_finished", "tasks_lost", "tasks_returned", "machine_changed", "queue_empty",
  ].includes(event.type);

/**
 * Cancels a job, for its owner or for the policy agent, and tells the agent
 * in the same transaction how many of its tasks were cancelled where, as for
 * tasks that ended: the room they leave may want filling. Returns those
 * counts. Its running tasks are killed with the next poll of their machines.
 */
export function cancelJob(store: Store, emit: (event: PolicyEvent) => void, jobId: number): { machine: string | null; tasks: number }[] {
  return store.transaction(() => {
    const cancelled = store.cancelJob(jobId);
    for (const { machine, tasks } of cancelled) emit({ type: "tasks_finished", jobId, machine, succeeded: 0, failed: 0, cancelled: tasks });
    return cancelled;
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
