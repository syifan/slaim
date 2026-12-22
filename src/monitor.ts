import { runDir, type Job, type Machine, type Store, type Task } from "./db.ts";
import { targetOf, type Dispatcher } from "./dispatcher.ts";
import type { Executor, Target } from "./executor/types.ts";
import type { PolicyEvent } from "./policy/events.ts";
import { headTimeZone } from "./recurrence.ts";

const dirOf = (t: Task & { job: Job }) => runDir(t.job, t);

export interface MonitorOptions {
  pollIntervalSeconds: number;
  unreachableAfterPolls: number;
  longWaitMinutes: number;
  reprobeMinutes: number;
}

/** A scheduling pass follows the answer of a poll after this long, so that one pass serves the answers that come together. */
const PASS_DELAY_MS = 1000;
/**
 * A pass over long queues is slow and nothing else runs meanwhile, so
 * the monitor leaves this many times as long as a pass took before its next one.
 */
const PASS_REST = 9;

/** A pass that no time has been set for yet. */
function newPass() {
  let resolve!: () => void;
  const done = new Promise<void>((r) => (resolve = r));
  return { at: Infinity, done, resolve };
}

/**
 * Watches the workers. Each tick asks for a poll of every machine (one SSH
 * round trip per machine), which records finished and lost tasks, memory
 * peaks and the machine's load, and then lets the dispatcher start what is
 * pending. Machines do
 * not wait for each other: one that hangs delays only its own next poll.
 *
 * It keeps no task state of its own: what is running is read from the
 * database on every poll, so the first one after a head restart reconciles
 * the database with the pid and exit-code files on the workers.
 *
 * Machine states: a probe makes an `unprobed` machine `ready`. Failed polls
 * make it `unreachable`. A failed task start makes it `error`. From both,
 * only a successful probe leads back to `ready`: the monitor probes a
 * machine when it answers polls again, and an `error` machine now and then.
 * The policy agent is told of each change, and of what became of tasks.
 */
export class Monitor {
  /** Failed polls in a row, and when a machine in the `error` state was last probed by a tick; both by machine id. */
  private failedPolls = new Map<number, number>();
  private reprobedAt = new Map<number, number>();
  /** Counts the changes of how a machine is reached (`forget`), by machine id. */
  private generations = new Map<number, number>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** The poll of a machine in progress, and the one that follows it if any was requested meanwhile; by machine id. */
  private polls = new Map<number, { current: Promise<void>; next: Promise<void> | null }>();
  /** The scheduling pass that is due, if any: when, and what resolves once it has run or the monitor has stopped. */
  private due: (ReturnType<typeof newPass> & { timer?: NodeJS.Timeout }) | null = null;
  /** The earliest time for the next pass. */
  private restUntil = 0;

  private store: Store;
  private executor: Executor;
  private dispatcher: Dispatcher;
  /** Called in one transaction with the change it reports: if the event cannot be recorded, the change waits for the next poll or pass. */
  private emit: (event: PolicyEvent) => void;
  /** Asked whenever a value is needed, so that a changed setting applies at once. */
  private options: () => MonitorOptions;

  constructor(
    store: Store,
    executor: Executor,
    dispatcher: Dispatcher,
    emit: (event: PolicyEvent) => void,
    options: () => MonitorOptions,
  ) {
    this.store = store;
    this.executor = executor;
    this.dispatcher = dispatcher;
    this.emit = emit;
    this.options = options;
  }

  /** Ticks now and then periodically. */
  start(): void {
    this.stopped = false;
    this.loop();
  }

  private loop = (): void => {
    this.wait();
    void this.requestTick().catch((e) => console.error("monitor tick failed:", e));
  };

  private wait(): void {
    this.timer = setTimeout(this.loop, this.options().pollIntervalSeconds * 1000);
  }

  /** The poll interval changed: the wait under way starts over with the new one. */
  rearm(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.wait();
  }

  /** Stops ticking and waits for the work in flight. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    clearTimeout(this.due?.timer);
    this.due?.resolve();
    this.due = null;
    while (this.polls.size > 0) await Promise.allSettled([...this.polls.values()].map((p) => p.next ?? p.current));
  }

  /**
   * Polls every machine and lets the scheduler run. The scheduler does not
   * wait for the slowest machine: it runs soon after the first answers, and
   * again for later ones. Resolves when every machine has been polled after
   * this request, or has failed to answer, and the scheduler has run.
   */
  async requestTick(): Promise<void> {
    if (this.stopped) return;
    const machines = this.store.listMachines().filter((m) => m.status !== "unprobed");
    await Promise.all(machines.map((m) => this.requestPoll(m)));
    // No need to wait for more answers. Without any machine there is still what only depends on the time.
    if (this.due || machines.length === 0) await this.requestPass(0);
  }

  /**
   * The one way to poll a machine. Polls of a machine never overlap: a
   * request during one is served by one more poll right after it, however
   * many requests arrive.
   */
  private requestPoll(machine: Machine): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const running = this.polls.get(machine.id);
    if (!running) {
      const current = this.pollMachine(machine).finally(() => {
        this.polls.delete(machine.id);
        void this.requestPass(PASS_DELAY_MS);
      });
      this.polls.set(machine.id, { current, next: null });
      return current;
    }
    running.next ??= running.current
      .catch(() => {})
      .then(() => {
        // It may have been changed or removed in the meantime.
        const now = this.store.getMachine(machine.name);
        if (now?.id === machine.id && now.status !== "unprobed") return this.requestPoll(now);
      });
    return running.next;
  }

  /**
   * Asks for a scheduling pass as soon as the last one allows, e.g. after the
   * policy agent changed a machine's queue. Requests until then share it, so a
   * run that changes many queues costs one pass. Resolves when it has run.
   */
  requestSchedule(): Promise<void> {
    return this.requestPass(0);
  }

  /** Resolves when no poll is under way and no scheduling pass is due: for tests and measurements. */
  async settled(): Promise<void> {
    while (this.due || this.polls.size > 0) {
      await Promise.all([this.due?.done, ...[...this.polls.values()].map((p) => (p.next ?? p.current).catch(() => {}))]);
    }
  }

  /**
   * The one way to make the monitor run a scheduling pass: after `delayMs`,
   * or later if the last pass was too recent. Requests until then share it.
   * Resolves when it has run.
   */
  private requestPass(delayMs: number): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const now = performance.now();
    const at = Math.max(now + delayMs, this.restUntil);
    this.due ??= newPass();
    if (at < this.due.at) {
      clearTimeout(this.due.timer);
      this.due.at = at;
      this.due.timer = setTimeout(this.pass, Math.ceil(at - now));
    }
    return this.due.done;
  }

  /** Runs the scheduler, and what else is due with time. Only for `requestPass`. */
  private pass = (): void => {
    const { resolve } = this.due!;
    this.due = null;
    const began = performance.now();
    try {
      this.runDue();
    } catch (e) {
      console.error("scheduling pass failed:", e);
    }
    const ended = performance.now();
    this.restUntil = ended + PASS_REST * (ended - began);
    resolve();
  };

  private runDue(): void {
    this.store.transaction(() => {
      for (const s of this.store.expireSessions(Date.now())) this.emit({ type: "session_ended", sessionId: s.id, user: s.user });
    });
    this.store.transaction(() => {
      for (const w of this.store.fireWakeups(Date.now(), headTimeZone())) this.emit({ type: "wakeup_due", wakeupId: w.id, at: w.at, note: w.note });
    });
    this.announceMachines();
    this.dispatcher.schedule();
    // After scheduling, so that a job is only reported if it still could not start.
    this.store.transaction(() => {
      for (const jobId of this.store.takeLongWaitingJobs(this.options().longWaitMinutes * 60_000)) {
        this.emit({ type: "job_waiting_long", jobId });
      }
    });
  }

  /** Tells the policy agent of each machine whose status, as it sees it, has changed since it was last told. */
  announceMachines(): void {
    this.store.transaction(() => {
      for (const change of this.store.machineChanges()) this.emit({ type: "machine_changed", ...change });
    });
  }

  /**
   * To be called when a probe or poll of the machine is sent. The result
   * says whether the answer still applies when it arrives: the machine is
   * still registered, and how it is reached was not changed meanwhile. An
   * answer from another account or work directory says nothing about the
   * machine as it is now, also if the old values have been set again since.
   */
  private issue(machine: Machine): () => boolean {
    const generation = this.generations.get(machine.id);
    return () => this.store.isRegistered(machine) && this.generations.get(machine.id) === generation;
  }

  /**
   * How the machine is reached was changed: answers to what was sent before
   * are dropped, and what was counted against the machine no longer applies.
   */
  forget(machine: Pick<Machine, "id">): void {
    this.generations.set(machine.id, (this.generations.get(machine.id) ?? 0) + 1);
    this.failedPolls.delete(machine.id);
    this.reprobedAt.delete(machine.id);
  }

  /**
   * Looks at a machine, registered or not: its hardware and tools, and its
   * load and free memory at this moment. Returns what to record of a machine
   * that is ready, or why slaim cannot use it. For `hostKey` see
   * `Executor.probe`.
   */
  async look(target: Target, hostKey?: string): Promise<{ failure: string } | { failure: null; found: Parameters<Store["updateMachine"]>[1] }> {
    const measuredAt = Date.now();
    try {
      const { os, arch, cores, memoryMb, gpus, load1, freeMemoryMb, freeDiskMb, missingTools } = await this.executor.probe(target, hostKey);
      if (missingTools.length > 0) return { failure: `missing tools on the machine: ${missingTools.join(", ")}` };
      return { failure: null, found: { status: "ready", error: null, os, arch, cores, memoryMb, gpus, load1, freeMemoryMb, freeDiskMb, measuredAt } };
    } catch (e) {
      return { failure: (e as Error).message };
    }
  }

  /**
   * Probes a registered machine. If the probe succeeds the machine is ready;
   * if not, its state stays as it was and `error` says what went wrong.
   * Returns null if the machine was removed, or how it is reached was
   * changed, while the probe was under way; the result is then dropped, also
   * if a machine of the same name was registered since.
   */
  async probe(machine: Machine): Promise<Machine | null> {
    const applies = this.issue(machine);
    const seen = await this.look(targetOf(machine));
    if (!applies()) return null;
    if (seen.failure !== null) {
      this.store.updateMachine(machine.name, { error: seen.failure });
    } else {
      this.store.updateMachine(machine.name, seen.found);
      this.failedPolls.delete(machine.id);
    }
    return this.store.getMachine(machine.name)!;
  }

  private async pollMachine(machine: Machine): Promise<void> {
    // An attempt whose start is still on its way has no files on the worker
    // yet: it cannot be polled, and a kill for it would do nothing and be
    // forgotten. Both wait for a poll issued after the start was answered.
    const started = (dir: string) => !this.dispatcher.isStarting(dir);
    const watched = this.store.runningTasks(machine.name).filter((t) => started(dirOf(t)));
    const kills = this.store.pendingKills(machine.name).filter(started);
    // Starts answered while the poll is under way may not be in its measurement.
    const applies = this.issue(machine);
    const issuedAt = Date.now();
    let result;
    try {
      result = await this.executor.poll(targetOf(machine), watched.map(dirOf), kills);
    } catch (e) {
      if (!applies()) return;
      const failures = (this.failedPolls.get(machine.id) ?? 0) + 1;
      this.failedPolls.set(machine.id, failures);
      // Repeated while the machine stays away, so that no running task is
      // ever left on an unreachable machine, e.g. after a crash of the head.
      if (failures >= this.options().unreachableAfterPolls || machine.status === "unreachable") {
        this.store.transaction(() => {
          const lost = Map.groupBy(this.store.loseMachine(machine.name, (e as Error).message), (t) => t.jobId);
          for (const [jobId, tasks] of lost) this.emit({ type: "tasks_lost", jobId, machine: machine.name, tasks: tasks.length });
        });
      }
      return;
    }
    // The machine was removed during the poll (and perhaps another one
    // registered under its name), or its account or work directory was
    // changed: the answer is about a machine we no longer have.
    if (!applies()) return;
    this.failedPolls.delete(machine.id);
    this.store.clearKills(machine.name, kills);
    this.store.updateMachine(machine.name, {
      load1: result.load1,
      freeMemoryMb: result.freeMemoryMb,
      freeDiskMb: result.freeDiskMb,
      measuredAt: issuedAt,
    });
    for (const before of watched) {
      const status = result.tasks.get(dirOf(before));
      // The task may have been cancelled or lost while the poll was under way.
      const task = this.store.getTask(before.id)!;
      if (!status || task.state !== "running" || task.attempt !== before.attempt) continue;
      if (status.state === "gone") {
        this.store.transaction(() => {
          this.store.loseTask(task, { kill: false });
          this.emit({ type: "tasks_lost", jobId: task.jobId, machine: machine.name, tasks: 1 });
        });
        continue;
      }
      this.store.confirmTaskStart(task.id);
      // A task too short to be sampled used next to nothing.
      if (status.peakMemoryMb !== null || status.state === "exited") this.store.recordTaskPeak(task.id, status.peakMemoryMb ?? 0);
      if (status.state === "exited") {
        const { exitCode, stderrTail } = status;
        this.store.transaction(() => {
          this.store.finishTask(task.id, exitCode, stderrTail);
          const succeeded = exitCode === 0 ? 1 : 0;
          this.emit({ type: "tasks_finished", jobId: task.jobId, machine: machine.name, succeeded, failed: 1 - succeeded, cancelled: 0 });
        });
      }
    }
    await this.recover(machine);
  }

  /**
   * A machine that answered a poll while unreachable or in `error` is not
   * ready yet: it must pass a probe first. One that was unreachable is
   * probed at once, one in `error` every `reprobeMinutes`.
   */
  private async recover(machine: Machine): Promise<void> {
    if (machine.status === "unreachable") {
      this.store.updateMachine(machine.name, { status: "error", error: "reachable again, but it has not passed a probe yet" });
    } else if (machine.status !== "error" || Date.now() - (this.reprobedAt.get(machine.id) ?? 0) < this.options().reprobeMinutes * 60_000) {
      return;
    }
    this.reprobedAt.set(machine.id, Date.now());
    await this.probe(machine);
  }
}
