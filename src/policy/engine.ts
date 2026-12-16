import type { Store } from "../db.ts";
import { wakesAgent, type PolicyEvent } from "./events.ts";

/**
 * Decides when the policy agent runs. Events that pass the rule-based
 * filter are queued; at most one agent run is in progress, and everything
 * that arrives during a run forms the batch of the next run.
 */
/** Handles one batch of events. */
export type AgentRunner = (events: PolicyEvent[]) => Promise<void>;

export class PolicyEngine {
  private queue: PolicyEvent[] = [];
  private running: Promise<void> | null = null;

  private agent: () => AgentRunner | null;
  private onChange: () => void;

  /**
   * @param agent the agent as configured at this moment, or null if it is off. It is asked for
   *   every event and at the start of every run, so a change of its settings (also turning it
   *   on or off) applies from the next run. A run in progress finishes as it started.
   * @param onChange called after each run, since the agent may have changed scheduler parameters.
   */
  constructor(agent: () => AgentRunner | null, onChange: () => void) {
    this.agent = agent;
    this.onChange = onChange;
  }

  get enabled(): boolean {
    return this.agent() !== null;
  }

  /** Queues the event for the agent. While the agent is off, events are dropped. */
  emit(event: PolicyEvent): void {
    if (!wakesAgent(event) || !this.enabled) return;
    this.queue.push(event);
    this.running ??= this.drain().finally(() => (this.running = null));
  }

  private async drain(): Promise<void> {
    // Yield once, so events emitted together start in the same batch.
    await Promise.resolve();
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0);
      const runAgent = this.agent();
      if (!runAgent) continue; // turned off since the events were queued
      try {
        await runAgent(batch);
      } catch (e) {
        console.error("policy agent run failed:", e);
      }
      this.onChange();
    }
  }

  /** Resolves when no run is in progress and no event is queued. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }
}

/**
 * Hands the open requests to the agent: those that were open when the head
 * last stopped, or that came in while the agent was off.
 */
export function emitOpenRequests(store: Store, policy: PolicyEngine): void {
  for (const r of store.listRequests({ status: "open", limit: 1000 })) {
    policy.emit({ type: "request_submitted", requestId: r.id, user: r.user, text: r.text });
  }
}
