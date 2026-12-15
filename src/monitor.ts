import { runDir, type Machine, type Store } from "./db.ts";
import { targetOf, type Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import type { PolicyEvent } from "./policy/events.ts";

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
 */
export class Monitor {
  private failedPolls = new Map<string, number>();
  /** When each machine in the `error` state was last probed by a tick. */
  private reprobedAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private ticking: Promise<void> = Promise.resolve();

  private store: Store;
  private executor: Executor;
  private dispatcher: Dispatcher;
  private emit: (event: PolicyEvent) => void;
  private options: MonitorOptions;

  constructor(
    store: Store,
    executor: Executor,
    dispatcher: Dispatcher,
    emit: (event: PolicyEvent) => void,
    options: MonitorOptions,
  ) {
    this.store = store;
    this.executor = executor;
    this.dispatcher = dispatcher;
    this.emit = emit;
    this.options = options;
  }

  /** Ticks now and then periodically, never overlapping. */
  start(): void {
    this.stopped = false;
    const loop = async () => {
      this.ticking = this.tick().catch((e) => console.error("monitor tick failed:", e));
      await this.ticking;
      if (!this.stopped) this.timer = setTimeout(loop, this.options.pollIntervalSeconds * 1000);
    };
    void loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    await this.ticking;
  }

  async tick(): Promise<void> {
    const machines = this.store.listMachines().filter((m) => m.status !== "unprobed");
    await Promise.all(
      machines.map(async (m) => {
        await this.pollMachine(m);
        // A machine on which a task start failed gets another chance now and then.
        const due = Date.now() - (this.reprobedAt.get(m.name) ?? 0) >= this.options.reprobeMinutes * 60_000;
        if (m.status === "error" && due) {
          this.reprobedAt.set(m.name, Date.now());
          await this.probe(m.name);
        }
      }),
    );
    for (const r of this.store.expireReservations(Date.now())) {
      this.emit({ type: "reservation_expired", reservationId: r.id, machine: r.machine, user: r.user });
    }
    this.dispatcher.schedule();
    // After scheduling, so that a job is only reported if it still could not start.
    for (const jobId of this.store.takeLongWaitingJobs(this.options.longWaitMinutes * 60_000)) {
      this.emit({ type: "job_waiting_long", jobId });
    }
  }

  /** Probes a machine and records what it found; the machine is ready if the probe succeeds. */
  async probe(name: string): Promise<Machine> {
    const machine = this.store.getMachine(name);
    if (!machine) throw new Error(`no machine ${name}`);
    try {
      const p = await this.executor.probe(targetOf(machine));
      if (p.missingTools.length > 0) throw new Error(`missing tools on the machine: ${p.missingTools.join(", ")}`);
      this.store.updateMachine(name, {
        status: "ready",
        error: null,
        os: p.os,
        arch: p.arch,
        cores: p.cores,
        memoryMb: p.memoryMb,
        gpus: p.gpus,
        freeDiskMb: p.freeDiskMb,
      });
      this.failedPolls.delete(name);
    } catch (e) {
      // The status stays as it was; the polls decide whether a ready machine is unreachable.
      this.store.updateMachine(name, { error: (e as Error).message });
    }
    return this.store.getMachine(name)!;
  }

  private async pollMachine(machine: Machine): Promise<void> {
    const watched = this.store.runningTasks(machine.name).filter((t) => !this.dispatcher.isStarting(t.id));
    const kills = this.store.pendingKills(machine.name);
    let result;
    try {
      result = await this.executor.poll(targetOf(machine), watched.map(runDir), kills);
    } catch (e) {
      const failures = (this.failedPolls.get(machine.name) ?? 0) + 1;
      this.failedPolls.set(machine.name, failures);
      if (failures >= this.options.unreachableAfterPolls && machine.status !== "unreachable") {
        this.store.updateMachine(machine.name, { status: "unreachable", error: (e as Error).message });
        // The tasks may still be running there. They are requeued now and
        // their old attempts are killed when the machine comes back.
        for (const t of this.store.runningTasks(machine.name)) this.store.loseTask(t.id, { kill: true });
      }
      return;
    }
    this.failedPolls.delete(machine.name);
    this.store.clearKills(machine.name, kills);
    // An answer ends unreachability, but not `error`: only a probe does that.
    if (machine.status === "unreachable") this.store.updateMachine(machine.name, { status: "ready", error: null });
    this.store.updateMachine(machine.name, {
      load1: result.load1,
      freeMemoryMb: result.freeMemoryMb,
      freeDiskMb: result.freeDiskMb,
      measuredAt: Date.now(),
    });
    for (const before of watched) {
      const status = result.tasks.get(runDir(before));
      // The task may have been cancelled or lost while the poll was under way.
      const task = this.store.getTask(before.id)!;
      if (!status || task.state !== "running" || task.attempt !== before.attempt) continue;
      if (status.state === "gone") {
        this.store.loseTask(task.id, { kill: false });
        continue;
      }
      this.store.confirmTaskStart(task.id);
      // A task too short to be sampled used next to nothing.
      if (status.peakMemoryMb !== null || status.state === "exited") this.store.recordTaskPeak(task.id, status.peakMemoryMb ?? 0);
      if (status.state === "exited") {
        this.store.finishTask(task.id, status.exitCode);
        this.emit({
          type: "task_finished",
          taskId: task.id,
          jobId: task.jobId,
          exitCode: status.exitCode,
          firstFailureOfJob: status.exitCode !== 0 && this.store.countFailedTasks(task.jobId) === 1,
        });
      }
    }
  }
}
