import { capacity, runDir, userKey, type Machine, type ScheduledTask, type Store, type Task } from "./db.ts";
import type { Executor, Target } from "./executor/types.ts";
import { schedule, type MachineState, type Resources, type SchedulerInput } from "./scheduler.ts";

export const targetOf = (m: Machine): Target => ({ host: m.host, port: m.port, user: m.sshUser, workDir: m.workDir });

const declared = ({ cores, memoryMb, gpus, diskMb }: Resources): Resources => ({ cores, memoryMb, gpus, diskMb });

/**
 * What the scheduler needs to know about a machine. A machine takes tasks
 * only when it is ready, neither draining nor paused by the policy agent, and
 * its load and free memory have been measured.
 */
function machineState(m: Machine): MachineState {
  return {
    name: m.name,
    schedulable: m.status === "ready" && !m.draining && !m.paused && m.measuredAt !== null,
    os: m.os ?? "",
    arch: m.arch ?? "",
    labels: m.labels,
    preference: m.preference,
    capacity: { ...capacity(m), diskMb: m.freeDiskMb ?? 0 },
    cores: m.cores ?? 0,
    load1: m.load1,
    freeMemoryMb: m.freeMemoryMb,
    measuredAt: m.measuredAt,
  };
}

const base = (t: ScheduledTask) => ({
  id: t.id,
  jobId: t.jobId,
  user: userKey(t.job.user),
  fingerprint: t.fingerprint,
  commandKey: t.commandKey,
  declared: declared(t),
});

/**
 * The scheduler's input without the waiting tasks: enough to work out what
 * the running tasks hold (`runningUsage`), and much cheaper to read when
 * many tasks wait.
 */
export function usageInput(store: Store, now: number, history = store.memoryHistory({ runningOnly: true })): SchedulerInput {
  return {
    now,
    machines: store.listMachines().map(machineState),
    running: store.tasksToSchedule("running").map((t) => ({
      ...base(t),
      machine: t.machine!,
      startedAt: t.startedAt,
      peakMemoryMb: t.peakMemoryMb,
    })),
    pending: [],
    reservations: store.activeReservations().map((r) => ({ ...r, user: userKey(r.user) })),
    quotaCores: new Map(store.listUsers().flatMap((u) => (u.quotaCores === null ? [] : [[userKey(u.login), u.quotaCores]]))),
    history,
    params: store.getParams(),
  };
}

/**
 * Reads the scheduler's input from the database. A machine that still has an
 * attempt to kill takes no tasks until a poll has delivered the kill: what
 * the attempt uses, e.g. a GPU, is no longer booked, but still in use. A
 * scheduling pass follows every poll.
 */
export function schedulerInput(store: Store, now: number): SchedulerInput {
  const input = usageInput(store, now, store.memoryHistory());
  const killing = new Set(store.machinesWithKills());
  return {
    ...input,
    machines: input.machines.map((m) => (killing.has(m.name) ? { ...m, schedulable: false } : m)),
    pending: store.tasksToSchedule("waiting").map((t) => ({
      ...base(t),
      priority: t.job.priority,
      constraints: { os: t.job.os, arch: t.job.arch, labels: t.job.labels },
      machines: t.job.machines,
    })),
  };
}

/**
 * Carries out the scheduler's decisions: asks it for placements, records
 * them and starts the tasks on their workers.
 */
export class Dispatcher {
  /**
   * Task attempts whose start command is on its way to a worker, by run
   * directory. A task can be lost and placed again while an earlier start
   * is still under way; each attempt has its own entry.
   */
  private starting = new Map<string, { machine: string; done: Promise<void> }>();
  private paused = false;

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
    if (this.paused) return;
    const machines = new Map(this.store.listMachines().map((m) => [m.name, m]));
    for (const p of schedule(schedulerInput(this.store, Date.now()))) {
      if (!this.store.placeTask(p.taskId, p.machine)) continue;
      const task = this.store.getTask(p.taskId)!;
      const dir = runDir(this.store.getJob(task.jobId)!, task);
      const done = this.start(task, machines.get(p.machine)!).finally(() => this.starting.delete(dir));
      this.starting.set(dir, { machine: p.machine, done });
    }
  }

  /**
   * Stops placing tasks, for good: the head is shutting down. Start commands
   * already sent are seen through; starts not sent yet are given up, and
   * their tasks, like all waiting tasks, are left for the next run of the head.
   */
  pause(): void {
    this.paused = true;
  }

  /**
   * True while the start of this task attempt (given by its run directory)
   * has not been answered by its worker: its files may not exist yet, so it
   * can be neither polled nor killed.
   */
  isStarting(dir: string): boolean {
    return this.starting.has(dir);
  }

  /** How many starts are on their way to this machine. */
  startingOn(machine: string): number {
    return [...this.starting.values()].filter((s) => s.machine === machine).length;
  }

  /** Resolves when no start is in flight. */
  async settled(): Promise<void> {
    while (this.starting.size > 0) await Promise.all([...this.starting.values()].map((s) => s.done));
  }

  private async start(task: Task, machine: Machine): Promise<void> {
    const job = this.store.getJob(task.jobId)!;
    const dir = runDir(job, task);
    const current = () => {
      const now = this.store.getTask(task.id);
      return now?.state === "running" && now.attempt === task.attempt;
    };
    /** The policy agent may have held the job, taken the machine off its list or paused the machine meanwhile. */
    const allowed = () => {
      const { agentHold, machines } = this.store.getJob(task.jobId)!;
      return !agentHold && (!machines || machines.includes(machine.name)) && !this.store.getMachine(machine.name)?.paused;
    };
    try {
      // A start can wait for a connection to its worker. If the task was
      // cancelled or requeued by the time its turn comes, the policy agent no
      // longer lets it start there, or the head is shutting down (the task
      // could not fetch its inputs), nothing is sent.
      const sent = await this.executor.startTask(
        targetOf(machine),
        {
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
        },
        () => !this.paused && current() && allowed(),
      );
      if (!sent) {
        // Nothing ran. If the task is still on this attempt, it waits again.
        this.store.loseTask(task, { kill: false, state: "pending" });
        return;
      }
    } catch (e) {
      const message = `starting task ${task.id} failed: ${(e as Error).message}`;
      console.error(`${machine.name}: ${message}`);
      // The start may have half happened, so whatever is left of it is
      // killed. If the task is still on this attempt it waits for another;
      // if it was cancelled or requeued meanwhile, it is left alone.
      const lost = this.store.loseTask(task, { kill: true });
      if (!this.store.isRegistered(machine)) return; // removed meanwhile: nothing to clean up or blame
      if (!lost) this.store.addKill(machine.name, dir);
      // The machine takes no more tasks until a probe of it succeeds, so a
      // machine that cannot start tasks is not tried over and over.
      if (this.store.getMachine(machine.name)?.status === "ready") {
        this.store.updateMachine(machine.name, { status: "error", error: message });
      }
      return;
    }
    if (current()) this.store.confirmTaskStart(task.id);
    else if (this.store.isRegistered(machine)) this.store.addKill(machine.name, dir); // cancelled or requeued while it was starting
  }
}
