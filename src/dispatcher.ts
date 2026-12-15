import { runDir, type Job, type Machine, type Store, type Task } from "./db.ts";
import type { Executor, Target } from "./executor/types.ts";
import { schedule, type MachineState, type Resources, type SchedulerInput } from "./scheduler.ts";

export const targetOf = (m: Machine): Target => ({ host: m.host, port: m.port, user: m.sshUser });

const declared = (job: Job): Resources => ({ cores: job.cores, memoryMb: job.memoryMb, gpus: job.gpus, diskMb: job.diskMb });

const cap = (probed: number | null, limit: number | null) => Math.min(probed ?? 0, limit ?? Infinity);

/** What the scheduler needs to know about a machine. Unprobed machines have no capacity. */
function machineState(m: Machine): MachineState {
  return {
    name: m.name,
    schedulable: m.status === "ready" && !m.draining,
    os: m.os ?? "",
    arch: m.arch ?? "",
    labels: m.labels,
    preference: m.preference,
    capacity: {
      cores: cap(m.cores, m.capCores),
      memoryMb: cap(m.memoryMb, m.capMemoryMb),
      gpus: cap(m.gpus, m.capGpus),
      diskMb: m.freeDiskMb ?? 0,
    },
    cores: m.cores ?? 0,
    load1: m.load1,
    freeMemoryMb: m.freeMemoryMb,
    measuredAt: m.measuredAt,
  };
}

/** Reads the scheduler's input from the database. */
export function schedulerInput(store: Store, now: number): SchedulerInput {
  const base = (t: Task & { job: Job }) => ({
    id: t.id,
    jobId: t.jobId,
    user: t.job.user,
    fingerprint: t.fingerprint,
    declared: declared(t.job),
  });
  return {
    now,
    machines: store.listMachines().map(machineState),
    running: store.runningTasks().map((t) => ({
      ...base(t),
      machine: t.machine!,
      placedAt: t.placedAt!,
      peakMemoryMb: t.peakMemoryMb,
    })),
    pending: store.waitingTasks().map((t) => ({
      ...base(t),
      priority: t.job.priority,
      constraints: { os: t.job.os, arch: t.job.arch, labels: t.job.labels },
    })),
    reservations: store.activeReservations(),
    quotaCores: new Map(store.listUsers().flatMap((u) => (u.quotaCores === null ? [] : [[u.login, u.quotaCores]]))),
    history: store.memoryHistory(),
    params: store.getParams(),
  };
}

/**
 * Carries out the scheduler's decisions: asks it for placements, records
 * them and starts the tasks on their workers.
 */
export class Dispatcher {
  /** Tasks whose start command is on its way to a worker. */
  private starting = new Map<number, Promise<void>>();

  private store: Store;
  private executor: Executor;
  private publicUrl: string;

  constructor(store: Store, executor: Executor, publicUrl: string) {
    this.store = store;
    this.executor = executor;
    this.publicUrl = publicUrl;
  }

  /**
   * Runs one scheduling pass. Call it whenever something changed that could
   * let a waiting task run. Placements are recorded before this returns;
   * the tasks start in the background.
   */
  schedule(): void {
    const machines = new Map(this.store.listMachines().map((m) => [m.name, m]));
    for (const p of schedule(schedulerInput(this.store, Date.now()))) {
      if (!this.store.placeTask(p.taskId, p.machine)) continue;
      const task = this.store.getTask(p.taskId)!;
      const start = this.start(task, machines.get(p.machine)!).finally(() => this.starting.delete(task.id));
      this.starting.set(task.id, start);
    }
  }

  /** True while the task's start has not been answered by its worker; its files may not exist yet. */
  isStarting(taskId: number): boolean {
    return this.starting.has(taskId);
  }

  /** Resolves when no start is in flight. */
  async settled(): Promise<void> {
    while (this.starting.size > 0) await Promise.all(this.starting.values());
  }

  private async start(task: Task, machine: Machine): Promise<void> {
    const job = this.store.getJob(task.jobId)!;
    const dir = runDir(task);
    try {
      await this.executor.startTask(targetOf(machine), {
        runDir: dir,
        command: task.command,
        env: {
          ...task.env,
          SLAIM_URL: this.publicUrl,
          SLAIM_JOB_ID: String(job.id),
          SLAIM_TASK_ID: String(task.id),
          SLAIM_TASK_INDEX: String(task.idx),
          SLAIM_JOB_TOKEN: job.token,
          SLAIM_OS: machine.os ?? "",
          SLAIM_ARCH: machine.arch ?? "",
        },
      });
    } catch (e) {
      // The start may have half happened: the task waits for another attempt
      // and anything left of this one is killed. The machine takes no more
      // tasks until a probe of it succeeds, so a machine that cannot start
      // tasks is not tried over and over.
      const message = `starting task ${task.id} failed: ${(e as Error).message}`;
      console.error(`${machine.name}: ${message}`);
      this.store.loseTask(task.id, { kill: true });
      this.store.updateMachine(machine.name, { status: "error", error: message });
      return;
    }
    const current = this.store.getTask(task.id)!;
    if (current.state === "running" && current.attempt === task.attempt) this.store.confirmTaskStart(task.id);
    else this.store.addKill(machine.name, dir); // cancelled while it was starting
  }
}
