import type { Redact } from "./redact.ts";

/** Things that happen in the cluster and that the policy agent may care about. */
export type PolicyEvent =
  | { type: "request_submitted"; requestId: number; user: string; text: string }
  | { type: "job_submitted"; jobId: number; user: string; intent: string }
  | { type: "policy_changed" }
  | { type: "task_finished"; taskId: number; jobId: number; exitCode: number; firstFailureOfJob: boolean }
  | { type: "reservation_expired"; reservationId: number; machine: string; user: string }
  | { type: "job_waiting_long"; jobId: number }
  | { type: "request_ended"; requestId: number; user: string }
  // `user` is whose job or request it is. The text is in the conversation.
  | { type: "message_posted"; messageId: number; user: string; requestId: number }
  | { type: "message_posted"; messageId: number; user: string; jobId: number }
  | { type: "machine_note_changed"; machine: string }
  | { type: "wakeup_due"; wakeupId: number; at: number; note: string };

/**
 * The rule-based filter: does this event wake the policy agent?
 *
 * Ordinary task completion never does. Of a job's failures only the first
 * does, so a sweep in which every task fails costs one agent run, not
 * thousands.
 */
export function wakesAgent(event: PolicyEvent): boolean {
  switch (event.type) {
    case "request_submitted":
    case "policy_changed":
    case "reservation_expired":
    case "job_waiting_long":
    case "job_submitted":
    case "request_ended":
    case "wakeup_due":
    case "message_posted":
    case "machine_note_changed":
      return true;
    case "task_finished":
      return event.exitCode !== 0 && event.firstFailureOfJob;
  }
}

/**
 * Whether an event that comes while the agent is off waits for it to be
 * turned on. A change of the rules does, as the agent's decisions apply again
 * then, and so does a message. Open requests and undecided jobs are handed over again anyway.
 */
export const outlastsOff = (event: PolicyEvent): boolean =>
  ["policy_changed", "request_ended", "wakeup_due", "reservation_expired", "message_posted", "machine_note_changed"].includes(event.type);

/** The event with its free text redacted; what it is and whom it is about stay as they are. */
export function redactEvent(event: PolicyEvent, redact: Redact): PolicyEvent {
  if (event.type === "request_submitted") return { ...event, text: redact(event.text) };
  if (event.type === "job_submitted") return { ...event, intent: redact(event.intent) };
  if (event.type === "wakeup_due") return { ...event, note: redact(event.note) };
  return event;
}
