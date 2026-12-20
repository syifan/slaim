import { PULL_AND_RUN_EXAMPLE } from "../src/instructions.ts";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PARAMS,
  fingerprint,
  schedule,
  learntMemory,
  type MachineState,
  type MemoryHistory,
  type PendingTask,
  type ProgramMemory,
  type RunningTask,
  type SchedulerInput,
} from "../src/scheduler.ts";

const machine = (name: string, over: Partial<MachineState> = {}): MachineState => ({
  name,
  schedulable: true,
  os: "linux",
  arch: "x86_64",
  labels: [],
  preference: 0,
  capacity: { cores: 8, memoryMb: 16000, gpus: 0, diskMb: 100_000 },
  cores: 8,
  load1: null,
  freeMemoryMb: null,
  measuredAt: null,
  ...over,
});

let nextId = 1;
const pending = (over: Partial<PendingTask> & { cores?: number; memoryMb?: number; gpus?: number } = {}): PendingTask => ({
  machines: null,
  id: nextId++,
  jobId: 1,
  user: "alice",
  fingerprint: "./sim",
  commandKey: `key${nextId}`, // every task its own arguments
  declared: { cores: over.cores ?? 1, memoryMb: over.memoryMb ?? 1000, gpus: over.gpus ?? 0, diskMb: 0 },
  priority: 0,
  constraints: { os: null, arch: null, labels: [] },
  ...over,
});

const running = (machineName: string, over: Partial<RunningTask> & { cores?: number; memoryMb?: number } = {}): RunningTask => ({
  id: nextId++,
  jobId: 1,
  user: "alice",
  fingerprint: "./sim",
  commandKey: `key${nextId}`, // every task its own arguments
  declared: { cores: over.cores ?? 1, memoryMb: over.memoryMb ?? 1000, gpus: 0, diskMb: 0 },
  machine: machineName,
  startedAt: 0,
  peakMemoryMb: null,
  ...over,
});

type Programs = Record<string, number | ProgramMemory>;
/**
 * What finished tasks taught: per `job|program` and program, and per
 * `job|command` and command. A program's plain number is a peak of tasks that declared 1000 MB.
 */
const learnt = (sameJob: Programs, anyJob: Programs = {}, commands: { sameJob?: Record<string, number>; anyJob?: Record<string, number> } = {}): MemoryHistory => {
  const programs = (p: Programs) => new Map(Object.entries(p).map(([k, v]) => [k, typeof v === "number" ? { peakMb: v, overrun: v / 1000 } : v]));
  return {
    programs: { sameJob: programs(sameJob), anyJob: programs(anyJob) },
    commands: { sameJob: new Map(Object.entries(commands.sameJob ?? {})), anyJob: new Map(Object.entries(commands.anyJob ?? {})) },
  };
};

/** Input with memory already known for "./sim" (so slow start does not interfere) unless overridden. */
const input = (over: Partial<SchedulerInput>): SchedulerInput => ({
  now: 1_000_000,
  machines: [machine("m1")],
  running: [],
  pending: [],
  reservations: [],
  quotaCores: new Map(),
  history: learnt({}, { "./sim": 100 }),
  params: DEFAULT_PARAMS,
  ...over,
});

const on = (placements: { machine: string }[], name: string) => placements.filter((p) => p.machine === name).length;

describe("fingerprint", () => {
  it("keeps the executable and argument structure, drops values", () => {
    expect(fingerprint("./sim --size 100 --mode=fast in.txt")).toBe("./sim --size _ --mode=_ _");
    expect(fingerprint("./sim --size 200 --mode=slow other.txt")).toBe(fingerprint("./sim --size 100 --mode=fast in.txt"));
    expect(fingerprint("OMP_NUM_THREADS=4  ./sim -v")).toBe("./sim -v");
    expect(fingerprint("./other --size 100")).not.toBe(fingerprint("./sim --size 100"));
  });

  it("keeps the executable of every command of a line", () => {
    expect(fingerprint("cd run; A=1 ./sim --size 100 | tee log || exit 3;")).toBe("cd _ ; ./sim --size _ | tee _ || exit _ ;");
    // The documented way to fetch a program and run it: the program run at the end counts.
    const pullAndRun = (program: string, size: number) =>
      fingerprint(PULL_AND_RUN_EXAMPLE.replaceAll("sim", program).replace("--size 64", `--size ${size}`));
    expect(pullAndRun("sim", 64)).toBe("curl -fsS -H _ _ _ -o _ _ && chmod _ _ && ./sim --size _ _ _");
    expect(pullAndRun("sim", 128)).toBe(pullAndRun("sim", 64));
    expect(pullAndRun("solver", 64)).not.toBe(pullAndRun("sim", 64));
  });
});

describe("ledger", () => {
  it("fills a machine up to its capacity and no further", () => {
    const placements = schedule(input({ pending: Array.from({ length: 12 }, () => pending()) }));
    expect(placements).toHaveLength(8);
  });

  it("subtracts running tasks", () => {
    const placements = schedule(
      input({ running: [running("m1", { cores: 6 })], pending: Array.from({ length: 5 }, () => pending()) }),
    );
    expect(placements).toHaveLength(2);
  });

  it("is limited by memory, GPUs and disk as well as cores", () => {
    expect(schedule(input({ pending: Array.from({ length: 5 }, () => pending({ memoryMb: 5000 })) }))).toHaveLength(3);
    expect(schedule(input({ pending: [pending({ gpus: 1 })] }))).toHaveLength(0);
    const gpuBox = machine("g1", { capacity: { cores: 8, memoryMb: 16000, gpus: 2, diskMb: 500 } });
    expect(schedule(input({ machines: [gpuBox], pending: [pending({ gpus: 1 }), pending({ gpus: 1 }), pending({ gpus: 1 })] }))).toHaveLength(2);
    const big = pending();
    big.declared.diskMb = 600;
    expect(schedule(input({ machines: [gpuBox], pending: [big] }))).toHaveLength(0);
  });

  it("spills over to the next machine", () => {
    const placements = schedule(
      input({ machines: [machine("m1"), machine("m2")], pending: Array.from({ length: 10 }, () => pending()) }),
    );
    expect(on(placements, "m1")).toBe(8);
    expect(on(placements, "m2")).toBe(2);
  });
});

describe("priority", () => {
  it("places higher-priority tasks first, then older jobs", () => {
    const low = Array.from({ length: 8 }, () => pending({ jobId: 1, priority: 0 }));
    const high = Array.from({ length: 6 }, () => pending({ jobId: 2, priority: 5 }));
    const placed = new Set(schedule(input({ pending: [...low, ...high] })).map((p) => p.taskId));
    expect(high.every((t) => placed.has(t.id))).toBe(true);
    expect(low.filter((t) => placed.has(t.id))).toHaveLength(2);
    // Same priority: the earlier job goes first.
    const early = pending({ jobId: 3, cores: 8 });
    const late = pending({ jobId: 4, cores: 8 });
    expect(schedule(input({ pending: [late, early] }))).toEqual([{ taskId: early.id, machine: "m1" }]);
  });

  it("lets a lower-priority task use what a higher-priority task cannot", () => {
    const wide = pending({ priority: 9, cores: 6 });
    const narrow = pending({ priority: 0, cores: 2 });
    const placements = schedule(input({ running: [running("m1", { cores: 4 })], pending: [wide, narrow] }));
    expect(placements).toEqual([{ taskId: narrow.id, machine: "m1" }]);
  });
});

describe("constraints, draining, reservations, quotas", () => {
  it("honours OS, architecture and labels", () => {
    const machines = [machine("x86"), machine("mac", { os: "macos", arch: "arm64", labels: ["gpu", "fast"] })];
    const place = (constraints: PendingTask["constraints"]) =>
      schedule(input({ machines, pending: [pending({ constraints })] }))[0]?.machine;
    expect(place({ os: "macos", arch: null, labels: [] })).toBe("mac");
    expect(place({ os: null, arch: "arm64", labels: [] })).toBe("mac");
    expect(place({ os: null, arch: null, labels: ["fast", "gpu"] })).toBe("mac");
    expect(place({ os: "linux", arch: "arm64", labels: [] })).toBeUndefined();
    expect(place({ os: null, arch: null, labels: ["nope"] })).toBeUndefined();
  });

  it("uses machines in order of preference, then name", () => {
    // "Use the x86 machines before the arm64 ones."
    const machines = [machine("arm-a", { arch: "arm64" }), machine("x86-b", { preference: 10 }), machine("x86-a", { preference: 10 })];
    const placements = schedule(input({ machines, pending: Array.from({ length: 18 }, () => pending()) }));
    expect(placements.slice(0, 8).every((p) => p.machine === "x86-a")).toBe(true);
    expect(placements.slice(8, 16).every((p) => p.machine === "x86-b")).toBe(true);
    expect(placements.slice(16).map((p) => p.machine)).toEqual(["arm-a", "arm-a"]);
    // A preferred machine that does not fit or match is passed over.
    const arm = pending({ constraints: { os: null, arch: "arm64", labels: [] } });
    expect(schedule(input({ machines, pending: [arm] }))).toEqual([{ taskId: arm.id, machine: "arm-a" }]);
  });

  it("places nothing on machines that are draining or not ready", () => {
    const machines = [machine("m1", { schedulable: false }), machine("m2")];
    const placements = schedule(input({ machines, pending: Array.from({ length: 10 }, () => pending()) }));
    expect(on(placements, "m1")).toBe(0);
    expect(on(placements, "m2")).toBe(8);
  });

  it("keeps a reserved machine for its holder while the window is open", () => {
    const machines = [machine("m1"), machine("m2", { capacity: { cores: 1, memoryMb: 16000, gpus: 0, diskMb: 1000 } })];
    const tasks = () => [pending({ user: "alice" }), pending({ user: "alice" }), pending({ user: "bob" }), pending({ user: "bob" })];
    const open = { machine: "m1", user: "bob", startsAt: 0, endsAt: 2_000_000 };
    let pendingTasks = tasks();
    let placements = schedule(input({ machines, pending: pendingTasks, reservations: [open] }));
    // alice only gets the single core of m2; bob has m1 to himself.
    expect(placements).toEqual([
      { taskId: pendingTasks[0]!.id, machine: "m2" },
      { taskId: pendingTasks[2]!.id, machine: "m1" },
      { taskId: pendingTasks[3]!.id, machine: "m1" },
    ]);
    // Before the window opens and after it closes, the reservation has no effect.
    for (const r of [{ ...open, startsAt: 1_500_000 }, { ...open, endsAt: 1_000_000 }]) {
      pendingTasks = tasks();
      placements = schedule(input({ machines, pending: pendingTasks, reservations: [r] }));
      expect(on(placements, "m1")).toBe(4);
    }
  });

  it("holds a user to a core quota", () => {
    const placements = schedule(
      input({
        running: [running("m1", { user: "alice", cores: 2 })],
        pending: [...Array.from({ length: 4 }, () => pending({ user: "alice" })), pending({ user: "bob" })],
        quotaCores: new Map([["alice", 4]]),
      }),
    );
    expect(placements).toHaveLength(3); // two more for alice, one for bob
  });
});

describe("measured load and memory", () => {
  it("skips a machine that is busy outside slaim", () => {
    const busy = machine("m1", { load1: 7.6, measuredAt: 999_000 });
    const idle = machine("m2", { load1: 0.2, measuredAt: 999_000 });
    const placements = schedule(input({ machines: [busy, idle], pending: [pending(), pending()] }));
    expect(on(placements, "m1")).toBe(0);
    expect(on(placements, "m2")).toBe(2);
  });

  it("skips a machine whose free memory is used up", () => {
    const full = machine("m1", { freeMemoryMb: 500, measuredAt: 999_000 });
    expect(schedule(input({ machines: [full], pending: [pending()] }))).toHaveLength(0);
  });

  it("counts tasks started since the measurement against the measured headroom", () => {
    const m = machine("m1", { freeMemoryMb: 2500, load1: 0, measuredAt: 999_000 });
    const twoFit = (task: RunningTask) =>
      schedule(input({ machines: [m], running: [task], pending: [pending(), pending(), pending()] })).length === 2;
    // A task that ran before the measurement was asked for is part of it.
    expect(twoFit(running("m1", { startedAt: 100 }))).toBe(true);
    // One whose start was confirmed later will use 1000 MB that the measurement does not show...
    expect(twoFit(running("m1", { startedAt: 999_500 }))).toBe(false);
    // ...and so will one whose start is still unconfirmed, however long ago it was placed.
    expect(twoFit(running("m1", { startedAt: null }))).toBe(false);
  });

  it("tolerates a little background load, so a task asking for all cores can start", () => {
    const m = machine("m1", { load1: 0.4, measuredAt: 999_000 });
    const whole = () => [pending({ cores: 8 })];
    expect(schedule(input({ machines: [m], pending: whole() }))).toHaveLength(1);
    expect(schedule(input({ machines: [{ ...m, load1: 0.6 }], pending: whole() }))).toHaveLength(0);
    // The tolerance is a parameter.
    const strict = { ...DEFAULT_PARAMS, loadToleranceCores: 0 };
    expect(schedule(input({ machines: [m], pending: whole(), params: strict }))).toHaveLength(0);
  });
});

describe("memory learning", () => {
  const unknown = learnt({});

  it("slow start: runs only a few tasks of a command with no history", () => {
    const placements = schedule(input({ history: unknown, pending: Array.from({ length: 6 }, () => pending()) }));
    expect(placements).toHaveLength(DEFAULT_PARAMS.slowStartTasks);
    // Those already running count.
    expect(schedule(input({ history: unknown, running: [running("m1")], pending: [pending(), pending()] }))).toHaveLength(1);
    // The parameter is tunable.
    const params = { ...DEFAULT_PARAMS, slowStartTasks: 4 };
    expect(schedule(input({ history: unknown, params, pending: Array.from({ length: 6 }, () => pending()) }))).toHaveLength(4);
  });

  it("slow start applies per command group, not per job", () => {
    const a = Array.from({ length: 3 }, () => pending({ fingerprint: "./a" }));
    const b = Array.from({ length: 3 }, () => pending({ fingerprint: "./b" }));
    expect(schedule(input({ history: unknown, pending: [...a, ...b] }))).toHaveLength(4);
  });

  it("slow start counts a command across jobs, and jobs share what running tasks reveal", () => {
    // Two jobs submit the same unseen command: together they get the allowance once.
    const a = Array.from({ length: 3 }, () => pending({ jobId: 1 }));
    const b = Array.from({ length: 3 }, () => pending({ jobId: 2 }));
    const placements = schedule(input({ history: unknown, pending: [...a, ...b] }));
    expect(placements.map((p) => p.taskId)).toEqual([a[0]!.id, a[1]!.id]);
    expect(schedule(input({ history: unknown, running: [running("m1", { jobId: 1 }), running("m1", { jobId: 1 })], pending: b }))).toHaveLength(0);
    // A task of job 1 that has run long enough tells job 2 the command's memory use: 3000 × 1.2 = 3600 MB each.
    const mature = running("m1", { jobId: 1, startedAt: 1_000_000 - 200_000, peakMemoryMb: 3000 });
    expect(schedule(input({ history: unknown, running: [mature], pending: b }))).toHaveLength(3);
    // The job's own finished tasks still count for more than other jobs' history.
    const history = learnt({ "2|./sim": 500 }, { "./sim": 9000 });
    expect(schedule(input({ history, pending: Array.from({ length: 10 }, () => pending({ jobId: 2 })) }))).toHaveLength(8);
  });

  it("opens up once a peak is known, booking max(declared, peak × margin)", () => {
    // Declared 1000 MB, but tasks of this job peaked at 4000 MB: 4000 × 1.2 = 4800 MB each, so 3 fit in 16000.
    const history = learnt({ "1|./sim": 4000 });
    expect(schedule(input({ history, pending: Array.from({ length: 8 }, () => pending()) }))).toHaveLength(3);
    // A peak below the declaration does not lower the booking.
    const low = learnt({ "1|./sim": 10 });
    expect(schedule(input({ history: low, pending: Array.from({ length: 5 }, () => pending({ memoryMb: 5000 })) }))).toHaveLength(3);
  });

  it("uses the same command's history from other jobs, but prefers the job's own", () => {
    const other = learnt({}, { "./sim": 4000 });
    expect(schedule(input({ history: other, pending: Array.from({ length: 8 }, () => pending({ jobId: 7 })) }))).toHaveLength(3);
    const both = learnt({ "7|./sim": 500 }, { "./sim": 4000 });
    expect(schedule(input({ history: both, pending: Array.from({ length: 10 }, () => pending({ jobId: 7 })) }))).toHaveLength(8);
  });

  it("rebooks running tasks at the learnt peak", () => {
    const history = learnt({ "1|./sim": 5000 });
    // Two run already; each now counts 6000 MB, leaving 4000 MB: nothing more fits.
    const placements = schedule(input({ history, running: [running("m1"), running("m1")], pending: [pending()] }));
    expect(placements).toHaveLength(0);
  });

  it("takes the peak of a task that has run long enough as known", () => {
    const young = running("m1", { startedAt: 1_000_000 - 10_000, peakMemoryMb: 3000 });
    const old = running("m1", { startedAt: 1_000_000 - 200_000, peakMemoryMb: 3000 });
    const tasks = () => Array.from({ length: 8 }, () => pending());
    // Young probes: still slow start (2 run, so 0 more).
    expect(schedule(input({ history: unknown, running: [young, { ...young, id: 9001 }], pending: tasks() }))).toHaveLength(0);
    // An old probe: peak 3000 × 1.2 = 3600 MB each; 16000 − 2 × 3600 leaves room for 2 more.
    expect(schedule(input({ history: unknown, running: [old, { ...young, id: 9002 }], pending: tasks() }))).toHaveLength(2);
    // Maturity counts from the confirmed start: a task placed long ago whose start is
    // unconfirmed, or was confirmed only just now, is not informative yet.
    const unconfirmed = { ...old, id: 9003, startedAt: null };
    const lateStart = { ...old, id: 9004, startedAt: 1_000_000 - 5_000 };
    expect(schedule(input({ history: unknown, running: [unconfirmed, lateStart], pending: tasks() }))).toHaveLength(0);
  });
});

describe("memory of one program with different arguments", () => {
  const booked = (declaredMb: number, over: Partial<SchedulerInput>, task: Partial<PendingTask> = {}) =>
    learntMemory(input(over)).bookedMb(pending({ memoryMb: declaredMb, ...task }));
  const mature = { startedAt: 1_000_000 - 200_000 };

  it("does not book a large task's peak for a small one that declared less", () => {
    // 8000 MB declared and used: tasks of this program keep to their declaration.
    expect(booked(500, { history: learnt({ "1|./sim": { peakMb: 8000, overrun: 1 } }) })).toBe(600);
  });

  it("books the peak where tasks that declared the same exceeded it", () => {
    expect(booked(500, { history: learnt({ "1|./sim": { peakMb: 8000, overrun: 16 } }) })).toBe(9600);
  });

  it("does not scale a small task's overhead up to a large one", () => {
    // 10 MB declared, 100 MB used.
    expect(booked(8000, { history: learnt({ "1|./sim": { peakMb: 100, overrun: 10 } }) })).toBe(8000);
  });

  it("never estimates more than the program's highest peak, nor less than the declaration", () => {
    for (const declaredMb of [1, 50, 1000, 20_000])
      for (const peakMb of [0, 40, 3000])
        for (const overrun of [0, 0.5, 1, 7]) {
          const mb = booked(declaredMb, { history: learnt({ "1|./sim": { peakMb, overrun } }) });
          expect(mb).toBeGreaterThanOrEqual(declaredMb);
          expect(mb).toBeLessThanOrEqual(Math.max(declaredMb, peakMb * DEFAULT_PARAMS.memoryMargin));
        }
  });

  it("books a command that has finished before by its own peak, also from another job", () => {
    const programs = { "1|./sim": { peakMb: 8000, overrun: 16 } };
    const task = { commandKey: "small" };
    expect(booked(500, { history: learnt(programs, {}, { anyJob: { small: 600 } }) }, task)).toBe(720);
    expect(booked(500, { history: learnt(programs, {}, { anyJob: { other: 600 } }) }, task)).toBe(9600);
    // The same job's goes first; a declaration above the peak stands.
    expect(booked(500, { history: learnt(programs, {}, { anyJob: { small: 600 }, sameJob: { "1|small": 1000 } }) }, task)).toBe(1200);
    expect(booked(500, { history: learnt(programs, {}, { anyJob: { small: 100 } }) }, task)).toBe(500);
  });

  it("takes a running task's peak so far as a lower bound, not as its command's peak", () => {
    const history = learnt({ "1|./sim": { peakMb: 8000, overrun: 16 } });
    const soFar = running("m1", { ...mature, commandKey: "same", peakMemoryMb: 700, memoryMb: 500 });
    // It may still grow like the others did.
    expect(booked(500, { history, running: [soFar] }, { commandKey: "same" })).toBe(9600);
    // It raises what finished tasks say, for the same command and for the program.
    const low = learnt({ "1|./sim": { peakMb: 550, overrun: 1.1 } }, {}, { sameJob: { "1|same": 550 } });
    expect(booked(500, { history: low, running: [soFar] }, { commandKey: "same" })).toBe(840);
    expect(booked(500, { history: low, running: [soFar] }, { commandKey: "other" })).toBe(840);
  });

  it("still slow-starts per program: new arguments of a known program are not held back", () => {
    const tasks = () => Array.from({ length: 6 }, () => pending());
    expect(schedule(input({ history: learnt({}), pending: tasks() }))).toHaveLength(DEFAULT_PARAMS.slowStartTasks);
    expect(schedule(input({ history: learnt({ "1|./sim": 10 }), pending: tasks() }))).toHaveLength(6);
  });

  it("places and counts against the quota what each task of a job declares", () => {
    const sizes = [6, 1, 4, 1].map((cores) => pending({ cores }));
    const placed = (over: Partial<SchedulerInput>) => schedule(input({ pending: sizes, ...over })).map((p) => sizes.findIndex((t) => t.id === p.taskId));
    expect(placed({})).toEqual([0, 1, 3]); // 6 + 1 + 1 of 8 cores
    expect(placed({ quotaCores: new Map([["alice", 5]]) })).toEqual([1, 2]); // 1 + 4
  });
});
