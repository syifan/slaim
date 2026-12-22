import { limits, runDir, userKey, type Machine, type ScheduledTask, type Store, type Task } from "./db.ts";
import type { Executor, Target } from "./executor/types.ts";
import type { PolicyEvent } from "./policy/events.ts";
import { schedule, type MachineState, type Resources, type SchedulerInput } from "./scheduler.ts";

export const targetOf = (m: Pick<Machine, "host" | "port" | "sshUser" | "workDir">): Target => ({ host: m.host, port: m.port, user: m.sshUser, workDir: m.workDir });

const declared = ({ cores, memoryMb, gpus, diskMb }: Resources): Resources => ({ cores, memoryMb, gpus, diskMb });

/**
 * What the scheduler needs to know about a machine. A machine starts tasks
 * from its queue only when it is ready, not draining, and its load and free
 * memory have been measured.
 */
function machineState(m: Machine): MachineState {
  return {
    name: m.name,
    schedulable: m.status === "ready" && !m.draining && m.measuredAt !== null,
    capacity: limits(m),
    cores: m.cores ?? 0,
    load1: m.load1,
    freeMemoryMb: m.freeMemoryMb,
    measuredAt: m.measuredAt,
  };
}

const base = (t: ScheduledTask) => ({
  id: t.id,
  jobId: t.jobId,
  user: userKey(t.user),
  fingerprint: t.fingerprint,
  commandKey: t.commandKey,
  declared: declared(t),
});

/**
 * The scheduler's input without the pending tasks: enough to work out what
 * the running tasks hold (`runningUsage`), and cheaper to read when many
 * tasks wait in the machines' queues.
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
    pending: store.tasksToSchedule("pending").map((t) => ({ ...base(t), machine: t.machine! })),
  };
}

/**
 * Carries out the scheduler's decisions: asks it which pending tasks start,
 * records that and starts them on their workers. A start that fails sends
 * the task back to the global queue, and the policy agent is told.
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
  /** Called in one transaction with the change it reports. */
  private emit: (event: PolicyEvent) => void;

  constructor(store: Store, executor: Executor, publicUrl: string, emit: (event: PolicyEvent) => void) {
    this.store = store;
    this.executor = executor;
    this.publicUrl = publicUrl;
    this.emit = emit;
  }

  /**
   * Runs one scheduling pass. Call it whenever something changed that could
   * let a pending task start. Starts are recorded before this returns; the
   * tasks start on their workers in the background.
   */
  schedule(): void {
    if (this.paused) return;
    const machines = new Map(this.store.listMachines().map((m) => [m.name, m]));
    for (const p of schedule(schedulerInput(this.store, Date.now()))) {
      const started = this.store.transaction(() => {
        if (!this.store.startTask(p.taskId)) return false;
        // The agent is told once, as the queue runs empty: it may leave it so.
        if (this.store.queueIsEmpty(p.machine) && this.store.hasQueuedTasks()) this.emit({ type: "queue_empty", machine: p.machine });
        return true;
      });
      if (!started) continue;
      const task = this.store.getTask(p.taskId)!;
      const dir = runDir(this.store.getJob(task.jobId)!, task);
      const done = this.start(task, machines.get(p.machine)!).finally(() => this.starting.delete(dir));
      this.starting.set(dir, { machine: p.machine, done });
    }
  }

  /**
   * Stops starting tasks, for good: the head is shutting down. Start commands
   * already sent are seen through; starts not sent yet are given up, and
   * their tasks go back to their machines' queues for the next run of the head.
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
    /** The machine as it was booked still takes tasks: not drained, put in error by a failed start, removed or replaced meanwhile. */
    const takes = () => {
      const now = this.store.getMachine(machine.name);
      return now?.id === machine.id && now.status === "ready" && !now.draining;
    };
    try {
      // A start can wait for a connection to its worker. If the task was
      // cancelled by the time its turn comes, the machine no longer takes
      // tasks, or the head is shutting down (the task could not fetch its
      // inputs), nothing is sent.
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
        () => !this.paused && current() && takes(),
      );
      if (!sent) {
        // Nothing ran. If the task is still on this attempt, it waits at its place in the machine's queue again.
        // If that is because the machine takes no tasks now, the agent is told: it saw the task running, and
        // may have taken back what it saw pending there.
        this.store.transaction(() => {
          if (this.store.putBack(task) && !takes()) this.emit({ type: "tasks_returned", jobId: task.jobId, machine: machine.name, tasks: 1 });
        });
        return;
      }
    } catch (e) {
      const message = `starting task ${task.id} failed: ${(e as Error).message}`;
      console.error(`${machine.name}: ${message}`);
      // The start may have half happened, so whatever is left of it is
      // killed. If the task is still on this attempt it is queued again, for
      // the policy agent to place anew; if it was cancelled or lost
      // meanwhile, it is left alone.
      this.store.transaction(() => {
        const lost = this.store.loseTask(task, { kill: true });
        if (lost) this.emit({ type: "tasks_lost", jobId: task.jobId, machine: machine.name, tasks: 1 });
        if (!this.store.isRegistered(machine)) return; // removed meanwhile: nothing to clean up or blame
        if (!lost) this.store.addKill(machine.name, dir);
        // The machine takes no more tasks until a probe of it succeeds, so a
        // machine that cannot start tasks is not tried over and over. The
        // agent is told, as by the monitor (a draining machine stays
        // draining to it), so that it is told again when the machine is ready.
        if (this.store.getMachine(machine.name)?.status === "ready") {
          this.store.updateMachine(machine.name, { status: "error", error: message });
          for (const change of this.store.machineChanges()) this.emit({ type: "machine_changed", ...change });
        }
      });
      return;
    }
    if (current()) this.store.confirmTaskStart(task.id);
    else if (this.store.isRegistered(machine)) this.store.addKill(machine.name, dir); // cancelled or lost while it was starting
  }
}
