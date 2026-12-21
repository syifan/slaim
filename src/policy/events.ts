import type { Redact } from "./redact.ts";

/** Things that happen in the cluster and that the policy agent may care about. */
export type PolicyEvent =
  | { type: "request_submitted"; requestId: number; user: string; text: string }
  | { type: "job_submitted"; jobId: number; user: string; intent: string }
  | { type: "policy_changed" }
  | { type: "task_finished"; taskId: number; jobId: number; exitCode: number; firstFailureOfJob: boolean }
  | { type: "reservation_expired"; reservationId: number; machine: string; user: string }
  | { type: "job_waiting_long"; jobId: number };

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
      return true;
    case "job_submitted":
      return event.intent.trim() !== "";
    case "task_finished":
      return event.exitCode !== 0 && event.firstFailureOfJob;
  }
}

/** The event with its free text redacted; what it is and whom it is about stay as they are. */
export function redactEvent(event: PolicyEvent, redact: Redact): PolicyEvent {
  if (event.type === "request_submitted") return { ...event, text: redact(event.text) };
  if (event.type === "job_submitted") return { ...event, intent: redact(event.intent) };
  return event;
}
