import { wakesAgent, type PolicyEvent } from "./events.ts";

/**
 * Decides when the policy agent runs. Events that pass the rule-based
 * filter are queued; at most one agent run is in progress, and everything
 * that arrives during a run forms the batch of the next run.
 */
export class PolicyEngine {
  private queue: PolicyEvent[] = [];
  private running: Promise<void> | null = null;

  private runAgent: ((events: PolicyEvent[]) => Promise<void>) | null;
  private onChange: () => void;

  /**
   * @param runAgent handles one batch; null if no agent is configured.
   * @param onChange called after each run, since the agent may have changed scheduler parameters.
   */
  constructor(runAgent: ((events: PolicyEvent[]) => Promise<void>) | null, onChange: () => void) {
    this.runAgent = runAgent;
    this.onChange = onChange;
  }

  get enabled(): boolean {
    return this.runAgent !== null;
  }

  emit(event: PolicyEvent): void {
    if (!this.runAgent || !wakesAgent(event)) return;
    this.queue.push(event);
    this.running ??= this.drain(this.runAgent).finally(() => (this.running = null));
  }

  private async drain(runAgent: (events: PolicyEvent[]) => Promise<void>): Promise<void> {
    // Yield once, so events emitted together start in the same batch.
    await Promise.resolve();
    while (this.queue.length > 0) {
      const batch = this.queue.splice(0);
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
