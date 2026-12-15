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
  /** Scheduled memory is max(declared, observed peak × this margin). */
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
  fingerprint: string;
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
}

export interface Reservation {
  machine: string;
  user: string;
  startsAt: number;
  endsAt: number;
}

/** Peak memory of finished tasks, by command group. */
export interface MemoryHistory {
  /** Key `${jobId}|${fingerprint}`: finished tasks of the same job. */
  sameJob: Map<string, number>;
  /** Key fingerprint: recent finished tasks of any job. */
  anyJob: Map<string, number>;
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

export const groupKey = (t: { jobId: number; fingerprint: string }) => `${t.jobId}|${t.fingerprint}`;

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
 * The observed peak memory of a task's command: history of finished tasks
 * (same job first, else same fingerprint in other jobs), raised by running
 * tasks of the same fingerprint, in any job, that have run long enough to be
 * informative.
 */
export function observedPeaks(input: SchedulerInput): (t: { jobId: number; fingerprint: string }) => number | null {
  const probing = new Map<string, number>();
  for (const t of input.running) {
    // Only a task that has verifiably run for a while says something.
    if (t.peakMemoryMb === null || t.startedAt === null) continue;
    if (input.now - t.startedAt < input.params.slowStartProbeSeconds * 1000) continue;
    probing.set(t.fingerprint, Math.max(probing.get(t.fingerprint) ?? 0, t.peakMemoryMb));
  }
  return (t) => {
    const finished = input.history.sameJob.get(groupKey(t)) ?? input.history.anyJob.get(t.fingerprint);
    const live = probing.get(t.fingerprint);
    if (finished === undefined && live === undefined) return null;
    return Math.max(finished ?? 0, live ?? 0);
  };
}

/** Memory the scheduler books for a task: max(declared, observed peak × margin). */
export function scheduledMemoryMb(declaredMb: number, observedPeakMb: number | null, margin: number): number {
  return Math.max(declaredMb, (observedPeakMb ?? 0) * margin);
}

function matches(m: MachineState, c: Constraints): boolean {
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

/** What the ledger books for a task: its declaration, with the memory raised to what was learnt. */
function bookedUsage(input: SchedulerInput, observed = observedPeaks(input)) {
  return (t: TaskBase, ownPeakMb: number | null): Resources => ({
    ...t.declared,
    memoryMb: Math.max(scheduledMemoryMb(t.declared.memoryMb, observed(t), input.params.memoryMargin), ownPeakMb ?? 0),
  });
}

/** The scheduled usage of every running task, by task id. */
export function runningUsage(input: SchedulerInput): Map<number, Resources> {
  const usage = bookedUsage(input);
  return new Map(input.running.map((t) => [t.id, usage(t, t.peakMemoryMb)]));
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
  const observed = observedPeaks(input);
  const usage = bookedUsage(input, observed);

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
  for (const t of input.running) book(t, byName.get(t.machine), usage(t, t.peakMemoryMb), t.startedAt);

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
    if (observed(t) === null && (fingerprintRunning.get(t.fingerprint) ?? 0) >= params.slowStartTasks) continue;
    const quota = input.quotaCores.get(t.user);
    if (quota !== undefined && (userCores.get(t.user) ?? 0) + t.declared.cores > quota) continue;
    const need = usage(t, null);
    const machine = machines.find((m) => {
      if (!m.schedulable || !matches(m, t.constraints)) return false;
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
