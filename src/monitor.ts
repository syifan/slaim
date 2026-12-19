import { runDir, type Job, type Machine, type Store, type Task } from "./db.ts";
import { targetOf, type Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import type { PolicyEvent } from "./policy/events.ts";

const dirOf = (t: Task & { job: Job }) => runDir(t.job, t);

export interface MonitorOptions {
  pollIntervalSeconds: number;
  unreachableAfterPolls: number;
  longWaitMinutes: number;
  reprobeMinutes: number;
}

/**
 * Watches the workers. Each tick polls every machine once (one SSH round
 * trip per machine), records finished and lost tasks, memory peaks and the
 * machines' load, and then lets the scheduler run.
 *
 * It keeps no task state of its own: what is running is read from the
 * database on every tick, so the first tick after a head restart reconciles
 * the database with the pid and exit-code files on the workers.
 *
 * Machine states: a probe makes an `unprobed` machine `ready`. Failed polls
 * make it `unreachable`. A failed task start makes it `error`. From both,
 * only a successful probe leads back to `ready`: the monitor probes a
 * machine when it answers polls again, and an `error` machine now and then.
 */
export class Monitor {
  /** Failed polls in a row, and when a machine in the `error` state was last probed by a tick; both by machine id. */
  private failedPolls = new Map<number, number>();
  private reprobedAt = new Map<number, number>();
  /** Counts the changes of how a machine is reached (`forget`), by machine id. */
  private generations = new Map<number, number>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  /** The tick in progress, and the one that follows it if any was requested meanwhile. */
  private current: Promise<void> | null = null;
  private next: Promise<void> | null = null;

  private store: Store;
  private executor: Executor;
  private dispatcher: Dispatcher;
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
    void this.loop();
  }

  private loop = async (): Promise<void> => {
    this.timer = null;
    await this.requestTick().catch((e) => console.error("monitor tick failed:", e));
    if (!this.stopped) this.wait();
  };

  private wait(): void {
    this.timer = setTimeout(this.loop, this.options().pollIntervalSeconds * 1000);
  }

  /** The poll interval changed: the wait under way, if any, starts over with the new one. */
  rearm(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.wait();
  }

  /** Stops ticking and waits for the work in flight. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    while (this.current || this.next) await (this.next ?? this.current)?.catch(() => {});
  }

  /**
   * The one way to make the monitor tick. Ticks never overlap: a request
   * during a tick is served by one more tick right after it, however many
   * requests arrive. Resolves when a tick that started after the request
   * has finished.
   */
  requestTick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (!this.current) {
      this.current = this.tick().finally(() => (this.current = null));
      return this.current;
    }
    this.next ??= this.current
      .catch(() => {})
      .then(() => {
        this.next = null;
        return this.requestTick();
      });
    return this.next;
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

  private async tick(): Promise<void> {
    const machines = this.store.listMachines().filter((m) => m.status !== "unprobed");
    await Promise.all(machines.map((m) => this.pollMachine(m)));
    for (const r of this.store.expireReservations(Date.now())) {
      this.emit({ type: "reservation_expired", reservationId: r.id, machine: r.machine, user: r.user });
    }
    this.dispatcher.schedule();
    // After scheduling, so that a job is only reported if it still could not start.
    for (const jobId of this.store.takeLongWaitingJobs(this.options().longWaitMinutes * 60_000)) {
      this.emit({ type: "job_waiting_long", jobId });
    }
  }

  /**
   * Probes a machine: its hardware and tools, and its load and free memory
   * at this moment. If the probe succeeds the machine is ready; if not, its
   * state stays as it was and `error` says what went wrong. Returns null if
   * the machine was removed, or how it is reached was changed, while the
   * probe was under way; the result is then dropped, also if a machine of
   * the same name was registered since.
   */
  async probe(machine: Machine): Promise<Machine | null> {
    let found;
    let failure: string | null = null;
    const applies = this.issue(machine);
    const issuedAt = Date.now();
    try {
      found = await this.executor.probe(targetOf(machine));
      if (found.missingTools.length > 0) failure = `missing tools on the machine: ${found.missingTools.join(", ")}`;
    } catch (e) {
      failure = (e as Error).message;
    }
    if (!applies()) return null;
    if (failure !== null || !found) {
      this.store.updateMachine(machine.name, { error: failure });
    } else {
      this.store.updateMachine(machine.name, {
        status: "ready",
        error: null,
        os: found.os,
        arch: found.arch,
        cores: found.cores,
        memoryMb: found.memoryMb,
        gpus: found.gpus,
        load1: found.load1,
        freeMemoryMb: found.freeMemoryMb,
        freeDiskMb: found.freeDiskMb,
        measuredAt: issuedAt,
      });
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
        this.store.loseMachine(machine.name, (e as Error).message);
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
        this.store.loseTask(task, { kill: false });
        continue;
      }
      this.store.confirmTaskStart(task.id);
      // A task too short to be sampled used next to nothing.
      if (status.peakMemoryMb !== null || status.state === "exited") this.store.recordTaskPeak(task.id, status.peakMemoryMb ?? 0);
      if (status.state === "exited") {
        this.store.finishTask(task.id, status.exitCode, status.stderrTail);
        this.emit({
          type: "task_finished",
          taskId: task.id,
          jobId: task.jobId,
          exitCode: status.exitCode,
          firstFailureOfJob: status.exitCode !== 0 && this.store.countFailedTasks(task.jobId) === 1,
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
