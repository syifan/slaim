import type { AgentEvent, Store } from "../db.ts";
import { INTERRUPTED, TURNED_OFF } from "./agent.ts";
import { outlastsOff, redactEvent, wakesAgent, type PolicyEvent } from "./events.ts";
import type { Redact } from "./redact.ts";

/** One attempt at a batch of events with one provider; resolves to whether it succeeded. */
export type AgentRunner = (events: AgentEvent[], signal: AbortSignal) => Promise<boolean>;

/**
 * When a failed attempt is followed by another: each provider in turn gets
 * one attempt more than there are `pausesMs` between them; after the last
 * provider's, `roundPauseMs` passes and it starts over, for ever.
 */
export const RETRY = { pausesMs: [10_000, 60_000], roundPauseMs: 10 * 60_000 };

/** A run is given at most this many events, so that a backlog does not outgrow what a model can read. */
const BATCH = 100;

/** Whether the agent is on, and whether it is failing: `GET /api/agent/status`. */
export interface AgentStatus {
  enabled: boolean;
  /** Set from the first failed attempt until a run succeeds or nothing is left to try. */
  failing: {
    since: number;
    attempts: number;
    /** Of the latest failed attempt. */
    error: string;
    /** Null while an attempt is under way. */
    nextAttemptAt: number | null;
  } | null;
}

/**
 * Decides when the policy agent runs. Events that pass the rule-based
 * filter are recorded in the database and wait there until a run that was
 * given them succeeds. At most one run is in progress; everything that
 * arrives meanwhile joins the next one, also if that is another attempt
 * after a failed one.
 */
export class PolicyEngine {
  private running: Promise<void> | null = null;
  private attempt: AbortController | null = null;
  private pause: { until: number; end: () => void } | null = null;
  /** Failed attempts in the current round; see `RETRY`. */
  private failed = 0;
  /** Counts the changes of the agent's settings. */
  private generation = 0;
  private stopped = false;
  private whenIdle: (() => void)[] = [];

  private store: Store;
  private agent: () => AgentRunner[];
  private onChange: () => void;
  private redact: Redact;
  private retry: typeof RETRY;

  /**
   * @param agent the agent as configured at this moment: a runner per provider, the main one
   *   first, or none if it is off. It is asked for every event and at the start of every run, so
   *   a change of its settings applies from the next run, and a run in progress finishes as it
   *   started; but turning the agent off stops it.
   * @param onChange called after each run, since the agent may have changed scheduler parameters.
   * @param options.redact takes the agent's API keys out of the events that are recorded.
   */
  constructor(store: Store, agent: () => AgentRunner[], onChange: () => void, options: { redact: Redact; retry?: typeof RETRY | undefined }) {
    this.store = store;
    this.agent = agent;
    this.onChange = onChange;
    this.redact = options.redact;
    this.retry = options.retry ?? RETRY;
    store.agentOn = this.enabled;
  }

  get enabled(): boolean {
    return this.agent().length > 0;
  }

  get status(): AgentStatus {
    // Once nothing waits any more, e.g. as a request was withdrawn, nothing fails either.
    const failing = this.enabled && this.running ? this.store.agentFailures(INTERRUPTED, TURNED_OFF) : null;
    return { enabled: this.enabled, failing: failing && { ...failing, nextAttemptAt: this.pause?.until ?? null } };
  }

  /**
   * Records the event for the agent. While the agent is off, most events are
   * dropped (see `outlastsOff`). To be called in the transaction that makes
   * the change the event is about; a run starts only after that, as
   * transactions are synchronous.
   */
  emit(event: PolicyEvent): void {
    if (!wakesAgent(event) || !(this.enabled || outlastsOff(event))) return;
    this.store.addAgentEvent(redactEvent(event, this.redact));
    this.wake();
  }

  /** Picks up where the last head stopped. */
  start(): void {
    this.store.failUnfinishedAgentRuns(INTERRUPTED);
    this.handOver();
    this.wake();
  }

  /** Call after a change of the agent's settings: what waits is tried with the new ones at once, from the main provider on. */
  settingsChanged(): void {
    const wasEnabled = this.store.agentOn;
    this.store.agentOn = this.enabled;
    this.generation++;
    this.failed = 0;
    this.pause?.end();
    // Its events wait until the agent is on again, also if that is at once.
    if (!this.store.agentOn) this.attempt?.abort(TURNED_OFF);
    if (!wasEnabled) this.handOver();
    this.wake();
  }

  /** Stops a run in progress, whose events then wait for the next start, and starts no more. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.attempt?.abort(INTERRUPTED);
    this.pause?.end();
    await this.running;
  }

  /** Resolves when no run is in progress and none is about to start, though one may follow after a pause. */
  idle(): Promise<void> {
    return this.running && !this.pause ? new Promise((resolve) => this.whenIdle.push(resolve)) : Promise.resolve();
  }

  /** Hands over what the agent has to answer, whatever became of its events: open requests, some from while it was off, but not those that await a reply; and undecided jobs. */
  private handOver(): void {
    this.store.transaction(() => {
      for (const j of this.store.undecidedJobs()) this.emit({ type: "job_submitted", jobId: j.id, user: j.user, intent: j.intent });
      for (const r of this.store.openRequests()) if (!r.awaitingReply) this.emit({ type: "request_submitted", requestId: r.id, user: r.user, text: r.text });
    });
  }

  private wake(): void {
    if (!this.stopped) this.running ??= this.drain();
  }

  private async drain(): Promise<void> {
    // Yield once, so events emitted together start in the same batch.
    await Promise.resolve();
    for (;;) {
      const { generation } = this;
      const next = this.next();
      if (!next) break;
      if (await this.run(next)) this.failed = 0;
      // Settings that changed during a failed run are tried without a pause.
      else if (generation === this.generation) await this.sleep(this.pauseAfterFailure());
    }
    // No `await` since the look at the events that found none: one that comes from here on starts anew.
    this.running = null;
    this.reportIdle();
  }

  /** The next attempt, or null if there is nothing to do; a look at the events that fails counts as a failed attempt. */
  private next(): ((signal: AbortSignal) => Promise<boolean>) | null {
    if (this.stopped) return null;
    try {
      const runners = this.agent();
      const events = runners.length > 0 ? this.store.takeAgentEvents(BATCH) : [];
      if (events.length === 0) return null;
      const runner = runners[Math.floor(this.failed / (this.retry.pausesMs.length + 1))]!;
      return (signal) => runner(events, signal);
    } catch (e) {
      return () => Promise.reject(e);
    }
  }

  /** Makes one attempt; returns whether it succeeded. */
  private async run(attempt: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
    this.attempt = new AbortController();
    try {
      const ok = await attempt(this.attempt.signal);
      this.onChange();
      return ok;
    } catch (e) {
      console.error("policy agent run failed:", e);
      return false;
    } finally {
      this.attempt = null;
    }
  }

  private pauseAfterFailure(): number {
    const perProvider = this.retry.pausesMs.length + 1;
    this.failed++;
    if (this.failed >= perProvider * Math.max(this.agent().length, 1)) {
      this.failed = 0;
      return this.retry.roundPauseMs;
    }
    // The next provider is tried at once.
    return this.retry.pausesMs[(this.failed % perProvider) - 1] ?? 0;
  }

  private async sleep(ms: number): Promise<void> {
    if (ms === 0 || this.stopped) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      this.pause = { until: Date.now() + ms, end: () => (clearTimeout(timer), resolve()) };
      this.reportIdle();
    });
    this.pause = null;
  }

  private reportIdle(): void {
    for (const resolve of this.whenIdle.splice(0)) resolve();
  }
}
