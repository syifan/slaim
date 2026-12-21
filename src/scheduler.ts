/**
 * The deterministic scheduler: a pure function from cluster state to
 * placements. It owns no state and performs no I/O; `Dispatcher` feeds it and
 * carries out its decisions.
 */

export interface SchedulerParams {
  /** Tasks of a command (fingerprint), over all jobs, that may run while its peak memory is unknown. */
  slowStartTasks: number;
  /** A running task's peak-so-far counts as known once it has run this long since its confirmed start. */
  slowStartProbeSeconds: number;
  /** Observed peaks are booked with this factor on top (see `learntMemory`). */
  memoryMargin: number;
  /** A worker is full once measured load would exceed cores × this factor (plus the tolerance). */
  maxLoadFactor: number;
  /**
   * Measured load a worker may carry beyond that limit: background load that
   * is always there must not keep a task asking for all cores waiting forever.
   */
  loadToleranceCores: number;
}

export const DEFAULT_PARAMS: SchedulerParams = {
  slowStartTasks: 2,
  slowStartProbeSeconds: 120,
  memoryMargin: 1.2,
  maxLoadFactor: 1,
  loadToleranceCores: 0.5,
};

export interface Resources {
  cores: number;
  memoryMb: number;
  gpus: number;
  diskMb: number;
}

export interface Constraints {
  os: string | null;
  arch: string | null;
  labels: string[];
}

export interface MachineState {
  name: string;
  /** Ready, not draining and measured. */
  schedulable: boolean;
  os: string;
  arch: string;
  labels: string[];
  /** Machines with a higher preference are tried first. */
  preference: number;
  /** What slaim may use: probed size limited by the admin's caps; disk is free disk. */
  capacity: Resources;
  /** Physical core count, for judging measured load. */
  cores: number;
  /** Latest measurements, null if never measured. */
  load1: number | null;
  freeMemoryMb: number | null;
  /** When that measurement was asked for; a task started later is not in it. */
  measuredAt: number | null;
}

interface TaskBase {
  id: number;
  jobId: number;
  /** Compared exactly: the caller gives one user the same string everywhere. */
  user: string;
  /** Names the program (see `fingerprint`); tasks that differ only in argument values share it. */
  fingerprint: string;
  /** Names the exact command: its text and its environment. */
  commandKey: string;
  declared: Resources;
}

export interface RunningTask extends TaskBase {
  machine: string;
  /** When the worker confirmed that the task's process exists; null until then. */
  startedAt: number | null;
  /** Peak memory measured so far. */
  peakMemoryMb: number | null;
}

export interface PendingTask extends TaskBase {
  priority: number;
  constraints: Constraints;
  /** The machines it may start on, by name; null for any. */
  machines: string[] | null;
}

export interface Reservation {
  machine: string;
  user: string;
  startsAt: number;
  endsAt: number;
}

/** What a set of tasks of one program was seen to use. */
export interface ProgramMemory {
  /** The highest peak of any of them. */
  peakMb: number;
  /** The highest peak relative to what that same task declared: 2 is twice its declaration. */
  overrun: number;
}

/**
 * Something learnt from finished tasks. `sameJob` is keyed by `${jobId}|${key}`
 * and goes before `anyJob`, which is keyed by the key alone and comes from
 * the most recent tasks of all jobs.
 */
export interface Learnt<T> {
  sameJob: Map<string, T>;
  anyJob: Map<string, T>;
}

/**
 * Memory use of finished tasks: per program (fingerprint), and per exact
 * command (command key) its peak in runs that succeeded and were measured.
 */
export interface MemoryHistory {
  programs: Learnt<ProgramMemory>;
  commands: Learnt<number>;
}

export interface SchedulerInput {
  now: number;
  machines: MachineState[];
  running: RunningTask[];
  pending: PendingTask[];
  reservations: Reservation[];
  /** Maximum cores a user's running tasks may hold in total. */
  quotaCores: Map<string, number>;
  history: MemoryHistory;
  params: SchedulerParams;
}

export interface Placement {
  taskId: number;
  machine: string;
}

const lookUp = <T>(learnt: Learnt<T>, jobId: number, key: string): T | undefined =>
  learnt.sameJob.get(`${jobId}|${key}`) ?? learnt.anyJob.get(key);

/**
 * Reduces a command line to its executables and argument structure, so runs
 * of the same program with different values share a fingerprint:
 * `OMP=4 ./sim --size 100 in.txt` → `./sim --size _ _`. A line of several
 * commands (`curl … -o sim && chmod +x sim && ./sim --size 100`) keeps the
 * executable of each. This is no shell parser: it splits at `&&`, `||`, `;`
 * and `|` wherever they stand.
 */
export function fingerprint(command: string): string {
  return command
    .split(/(&&|\|\||;|\|)/)
    .map((part, i) => (i % 2 === 1 ? part : fingerprintSimple(part.trim()))) // operators are at the odd places
    .filter((part) => part !== "")
    .join(" ");
}

function fingerprintSimple(command: string): string {
  const tokens = command.split(/\s+/);
  while (tokens.length > 1 && /^\w+=/.test(tokens[0]!)) tokens.shift();
  return tokens
    .map((token, i) => {
      if (i === 0) return token;
      if (token.startsWith("-")) return token.replace(/=.*/, "=_");
      return "_";
    })
    .join(" ");
}

/**
 * What the scheduler has learnt about memory use, from finished tasks and
 * from running ones that have run long enough to be informative. Those count
 * whichever job they belong to.
 */
export function learntMemory({ now, running, history, params }: Pick<SchedulerInput, "now" | "running" | "history" | "params">) {
  const livePrograms = new Map<string, ProgramMemory>();
  const liveCommands = new Map<string, number>();
  for (const t of running) {
    // Only a task that has verifiably run for a while says something.
    if (t.peakMemoryMb === null || t.startedAt === null) continue;
    if (now - t.startedAt < params.slowStartProbeSeconds * 1000) continue;
    const seen = livePrograms.get(t.fingerprint);
    livePrograms.set(t.fingerprint, {
      peakMb: Math.max(seen?.peakMb ?? 0, t.peakMemoryMb),
      overrun: Math.max(seen?.overrun ?? 0, t.peakMemoryMb / t.declared.memoryMb),
    });
    liveCommands.set(t.commandKey, Math.max(liveCommands.get(t.commandKey) ?? 0, t.peakMemoryMb));
  }

  /** Whether anything is known of this program's memory use, with any arguments. */
  const knowsProgram = (t: { jobId: number; fingerprint: string }) =>
    livePrograms.has(t.fingerprint) || lookUp(history.programs, t.jobId, t.fingerprint) !== undefined;

  /**
   * Memory to book for arguments that have not been measured, judged by the
   * program's other tasks: no more than the highest of their peaks, and no
   * more than this task would use if it exceeded its declaration as badly as
   * the worst of them. The first keeps a small task's overhead from being
   * scaled up to a large one, the second a large task's peak from being
   * booked for a small one.
   */
  const estimateMb = (t: { jobId: number; fingerprint: string }, declaredMb: number) => {
    const finished = lookUp(history.programs, t.jobId, t.fingerprint);
    const live = livePrograms.get(t.fingerprint);
    const peakMb = Math.max(finished?.peakMb ?? 0, live?.peakMb ?? 0);
    const overrun = Math.max(finished?.overrun ?? 0, live?.overrun ?? 0, 1);
    return Math.max(declaredMb, Math.min(peakMb, declaredMb * overrun) * params.memoryMargin);
  };

  /** Memory to book for a task: by its own command's peak if that has succeeded before, else the estimate. */
  const bookedMb = (t: TaskBase) => {
    const completed = lookUp(history.commands, t.jobId, t.commandKey);
    // What a running task has used so far is only a lower bound: it can raise the booking, not replace the estimate.
    const atLeast = Math.max(completed ?? 0, liveCommands.get(t.commandKey) ?? 0) * params.memoryMargin;
    return Math.max(atLeast, completed === undefined ? estimateMb(t, t.declared.memoryMb) : t.declared.memoryMb);
  };

  return { knowsProgram, estimateMb, bookedMb };
}

/** Whether a machine is what a job asks for. */
export function matches(m: { os: string | null; arch: string | null; labels: string[] }, c: Constraints): boolean {
  return (
    (c.os === null || c.os === m.os) &&
    (c.arch === null || c.arch === m.arch) &&
    c.labels.every((l) => m.labels.includes(l))
  );
}

const fits = (need: Resources, free: Resources) =>
  need.cores <= free.cores && need.memoryMb <= free.memoryMb && need.gpus <= free.gpus && need.diskMb <= free.diskMb;

function subtract(free: Resources, used: Resources): void {
  free.cores -= used.cores;
  free.memoryMb -= used.memoryMb;
  free.gpus -= used.gpus;
  free.diskMb -= used.diskMb;
}

/** The scheduled usage of every running task, by task id. */
export function runningUsage(input: SchedulerInput, memory = learntMemory(input)): Map<number, Resources> {
  return new Map(input.running.map((t) => [t.id, { ...t.declared, memoryMb: Math.max(memory.bookedMb(t), t.peakMemoryMb ?? 0) }]));
}

/**
 * Greedy placement in priority order, trying machines by preference (higher
 * first), then by name. For every worker:
 *
 *   available = capacity − Σ(scheduled usage of running tasks) − reservations
 *
 * A reservation makes the whole machine unavailable to everyone but its
 * holder while its window is open. A task that fits nowhere is skipped, so a
 * lower-priority task may take resources a higher-priority one cannot use.
 */
export function schedule(input: SchedulerInput): Placement[] {
  const { params, now } = input;
  const memory = learntMemory(input);

  // Ledger, plus the headroom the worker actually has according to the last
  // measurement. A task whose process is not known to have existed when the
  // measurement was asked for is not in it yet, so it is subtracted from the
  // headroom here.
  const free = new Map<string, Resources>();
  const headroom = new Map<string, { cores: number; memoryMb: number }>();
  for (const m of input.machines) {
    free.set(m.name, { ...m.capacity });
    headroom.set(m.name, {
      cores: m.load1 === null ? Infinity : m.cores * params.maxLoadFactor + params.loadToleranceCores - m.load1,
      memoryMb: m.freeMemoryMb ?? Infinity,
    });
  }
  const userCores = new Map<string, number>();
  // Slow start counts the running tasks of a fingerprint across all jobs.
  const fingerprintRunning = new Map<string, number>();
  const book = (t: TaskBase, machine: MachineState | undefined, used: Resources, startedAt: number | null) => {
    userCores.set(t.user, (userCores.get(t.user) ?? 0) + used.cores);
    fingerprintRunning.set(t.fingerprint, (fingerprintRunning.get(t.fingerprint) ?? 0) + 1);
    if (!machine) return;
    subtract(free.get(machine.name)!, used);
    if (machine.measuredAt === null || startedAt === null || startedAt >= machine.measuredAt) {
      const h = headroom.get(machine.name)!;
      h.cores -= used.cores;
      h.memoryMb -= used.memoryMb;
    }
  };
  const byName = new Map(input.machines.map((m) => [m.name, m]));
  const usage = runningUsage(input, memory);
  for (const t of input.running) book(t, byName.get(t.machine), usage.get(t.id)!, t.startedAt);

  const holders = new Map<string, Set<string>>();
  for (const r of input.reservations) {
    if (r.startsAt > now || r.endsAt <= now) continue;
    if (!holders.has(r.machine)) holders.set(r.machine, new Set());
    holders.get(r.machine)!.add(r.user);
  }

  const machines = [...input.machines].sort((a, b) => b.preference - a.preference || a.name.localeCompare(b.name));
  const queue = [...input.pending].sort((a, b) => b.priority - a.priority || a.jobId - b.jobId || a.id - b.id);
  const placements: Placement[] = [];
  for (const t of queue) {
    if (!memory.knowsProgram(t) && (fingerprintRunning.get(t.fingerprint) ?? 0) >= params.slowStartTasks) continue;
    const quota = input.quotaCores.get(t.user);
    if (quota !== undefined && (userCores.get(t.user) ?? 0) + t.declared.cores > quota) continue;
    const need = { ...t.declared, memoryMb: memory.bookedMb(t) };
    const machine = machines.find((m) => {
      if (!m.schedulable || !matches(m, t.constraints) || (t.machines && !t.machines.includes(m.name))) return false;
      const reservedFor = holders.get(m.name);
      if (reservedFor && !reservedFor.has(t.user)) return false;
      const h = headroom.get(m.name)!;
      return fits(need, free.get(m.name)!) && need.cores <= h.cores && need.memoryMb <= h.memoryMb;
    });
    if (!machine) continue;
    book(t, machine, need, null);
    placements.push({ taskId: t.id, machine: machine.name });
  }
  return placements;
}
