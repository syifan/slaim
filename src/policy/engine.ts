import type { AgentEvent, Store } from "../db.ts";
import { INTERRUPTED, TURNED_OFF } from "./agent.ts";
import { outlastsOff, redactEvent, urgency, type PolicyEvent } from "./events.ts";
import type { Redact } from "./redact.ts";

/** One attempt at a batch of events with one provider; resolves to whether it succeeded. */
export interface AgentRunner {
  (events: AgentEvent[], signal: AbortSignal): Promise<boolean>;
  /** Set while an attempt can only fail: the provider is passed over then, unless no other one can be used either. */
  unusable?: boolean;
}

/**
 * When a failed attempt is followed by another: each provider in turn gets
 * one attempt more than there are `pausesMs` between them; after the last
 * provider's, `roundPauseMs` passes and it starts over, for ever.
 */
export const RETRY = { pausesMs: [10_000, 60_000], roundPauseMs: 10 * 60_000 };

/** How long after the last run began an event that is not urgent may start another, in ms, by its `urgency`. */
export interface Gaps {
  soon: number;
  routine: number;
}
export const SOON_MS = 60_000;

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
 * Decides when the policy agent runs. Events are recorded in the database
 * and wait there until a run that was given them succeeds. How soon one
 * starts a run depends on its `urgency`; a run is given all that wait then,
 * urgent or not, up to `BATCH`: if more wait, the next follows at once. At
 * most one run is in progress; everything that arrives meanwhile joins the
 * next one, also if that is another attempt after a failed one.
 */
export class PolicyEngine {
  private running: Promise<void> | null = null;
  private attempt: AbortController | null = null;
  private pause: { until: number; end: () => void } | null = null;
  /**
   * When the last run began, and when the events that came since may start
   * the next: by the clock of `performance`, which nobody sets back. Not kept
   * over a restart, after which what waits is due at once.
   */
  private began = -Infinity;
  private due = Infinity;
  /** Set while nothing runs and `due` is still to come. */
  private timer: NodeJS.Timeout | undefined;
  /** Failed attempts in the current round; see `RETRY`. */
  private failed = 0;
  /** Counts the changes of the agent's settings. */
  private generation = 0;
  /** Whether the agent was on at the last change of its settings. */
  private wasOn: boolean;
  private stopped = false;
  private whenIdle: (() => void)[] = [];

  private store: Store;
  private agent: () => AgentRunner[];
  private redact: Redact;
  private retry: typeof RETRY;
  private gaps: () => Gaps;

  /**
   * @param agent the agent as configured at this moment: a runner per provider, the main one
   *   first, or none if it is off. It is asked for every event and at the start of every run, so
   *   a change of its settings applies from the next run, and a run in progress finishes as it
   *   started; but turning the agent off stops it.
   * @param options.redact takes the agent's API keys out of the events that are recorded.
   * @param options.gaps as set at this moment.
   */
  constructor(store: Store, agent: () => AgentRunner[], options: { redact: Redact; retry?: typeof RETRY | undefined; gaps: () => Gaps }) {
    this.store = store;
    this.agent = agent;
    this.redact = options.redact;
    this.retry = options.retry ?? RETRY;
    this.gaps = options.gaps;
    this.wasOn = this.enabled;
  }

  get enabled(): boolean {
    return this.agent().length > 0;
  }

  get status(): AgentStatus {
    // Once nothing waits any more, e.g. as a session was withdrawn, nothing fails either.
    const failing = this.enabled && this.running ? this.store.agentFailures(INTERRUPTED, TURNED_OFF) : null;
    return { enabled: this.enabled, failing: failing && { ...failing, nextAttemptAt: this.pause?.until ?? null } };
  }

  /**
   * Records the event for the agent. While the agent is off, some events are
   * dropped (see `outlastsOff`). To be called in the transaction that makes
   * the change the event is about; a run starts only after that, as
   * transactions are synchronous.
   */
  emit(event: PolicyEvent): void {
    if (!(this.enabled || outlastsOff(event))) return;
    this.store.addAgentEvent(redactEvent(event, this.redact));
    const gap = { now: 0, ...this.gaps() }[urgency(event, () => this.store.someQueueIsEmpty())];
    this.due = Math.min(this.due, this.began + gap);
    this.wake();
  }

  /** Picks up where the last head stopped. */
  start(): void {
    this.store.failUnfinishedAgentRuns(INTERRUPTED);
    this.handOver();
    this.due = -Infinity;
    this.wake();
  }

  /** Call after a change of the agent's settings: what waits is tried with the new ones at once, from the main provider on. */
  settingsChanged(): void {
    const wasOn = this.wasOn;
    this.wasOn = this.enabled;
    this.generation++;
    this.failed = 0;
    this.pause?.end();
    // Its events wait until the agent is on again, also if that is at once.
    if (!this.wasOn) this.attempt?.abort(TURNED_OFF);
    if (!wasOn) this.handOver();
    this.due = -Infinity;
    this.wake();
  }

  /** Stops a run in progress, whose events then wait for the next start, and starts no more. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.attempt?.abort(INTERRUPTED);
    this.pause?.end();
    await this.running;
  }

  /** Resolves when no run is in progress and none is about to start, though one may follow after a pause or when it is due. */
  idle(): Promise<void> {
    return this.running && !this.pause ? new Promise((resolve) => this.whenIdle.push(resolve)) : Promise.resolve();
  }

  /** Hands over what the agent has to answer, whatever became of its events: open standalone sessions, some from while it was off, but not those that await a reply; and the jobs it was never told about. */
  private handOver(): void {
    this.store.transaction(() => {
      for (const j of this.store.unannouncedJobs()) this.emit(this.store.jobSubmitted(j));
      for (const s of this.store.openSessions()) if (!s.awaitingReply) this.emit(this.store.sessionStarted(s));
    });
  }

  /** Starts to run if something is due, or sees to it that this is done when it is. Without effect during a run or a pause after a failed one, which look themselves. */
  private wake(): void {
    if (this.stopped || this.running) return;
    clearTimeout(this.timer);
    const wait = this.due - performance.now();
    if (wait <= 0) this.running = this.drain();
    else if (wait < Infinity) this.timer = setTimeout(() => this.wake(), wait).unref();
  }

  private async drain(): Promise<void> {
    // Yield once, so events emitted together start in the same batch.
    await Promise.resolve();
    while (this.due <= performance.now()) {
      const { generation } = this;
      const next = this.next();
      if (!next) break;
      if (await this.run(next)) {
        this.failed = 0;
        continue;
      }
      // Its events are due, however little urgent, as soon as another attempt may be made.
      this.due = -Infinity;
      // Settings that changed during a failed run are tried without a pause.
      if (generation === this.generation) await this.sleep(this.pauseAfterFailure());
    }
    // No `await` since the look at what is due: an event that comes from here on is seen to anew, as is one that is due later.
    this.running = null;
    this.reportIdle();
    this.wake();
  }

  /** The next attempt, or null if there is nothing to do; a look at the events that fails counts as a failed attempt. */
  private next(): ((signal: AbortSignal) => Promise<boolean>) | null {
    if (this.stopped) return null;
    this.due = Infinity;
    try {
      const runners = this.agent();
      const waiting = runners.length > 0 ? this.store.takeAgentEvents(BATCH + 1) : [];
      if (waiting.length === 0) return null;
      this.began = performance.now();
      const events = waiting.slice(0, BATCH);
      // What is left over has waited for this run already.
      if (waiting.length > BATCH) this.due = this.began;
      // None is left if the last one became unusable during a pause: from the start then.
      if (!this.turn(runners)) this.failed = 0;
      const runner = this.turn(runners)!;
      return (signal) => runner(events, signal);
    } catch (e) {
      return () => Promise.reject(e);
    }
  }

  /**
   * The provider whose turn it is after the failed attempts of this round, or
   * undefined after the last one's. One that is passed over counts as if all
   * its attempts had failed, so that the next one gets all of its own.
   */
  private turn(runners: AgentRunner[]): AgentRunner | undefined {
    const perProvider = this.retry.pausesMs.length + 1;
    let place = Math.floor(this.failed / perProvider);
    if (runners.some((r) => !r.unusable)) while (runners[place]?.unusable) this.failed = ++place * perProvider;
    return runners[place];
  }

  /** Makes one attempt; returns whether it succeeded. */
  private async run(attempt: (signal: AbortSignal) => Promise<boolean>): Promise<boolean> {
    this.attempt = new AbortController();
    try {
      return await attempt(this.attempt.signal);
    } catch (e) {
      console.error("policy agent run failed:", e);
      return false;
    } finally {
      this.attempt = null;
    }
  }

  private pauseAfterFailure(): number {
    this.failed++;
    if (!this.turn(this.agent())) {
      this.failed = 0;
      return this.retry.roundPauseMs;
    }
    // The next provider is tried at once.
    return this.retry.pausesMs[(this.failed % (this.retry.pausesMs.length + 1)) - 1] ?? 0;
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
