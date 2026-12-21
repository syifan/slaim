/**
 * Fills a Store with a cluster at the scale the website is built for: 200
 * machines, about 40 users, about 2,500 jobs over the last month (one of
 * 100,000 tasks), tasks in the global queue and in machines' queues, what
 * the policy agent did, and a day of use history, of the cluster and of each
 * machine. Only the Store's own methods write; a fake clock stands in for
 * the time each step happened. Deterministic: the same `now` gives the same
 * data.
 */
import type { PolicyEvent } from "../src/policy/events.ts";
import { fingerprint, type Resources } from "../src/scheduler.ts";
import { contentHash, USAGE_SAMPLE_MS, type MachineUse, type QueueChange, type Store } from "../src/db.ts";
import { machineViews } from "../src/views.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A small deterministic random number generator (mulberry32). */
function random(seed: number) {
  let a = seed;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T>(list: readonly T[]) => list[Math.floor(next() * list.length)]!,
    /** Log-uniform between lo and hi. */
    log: (lo: number, hi: number) => Math.exp(Math.log(lo) + next() * (Math.log(hi) - Math.log(lo))),
    weighted: <T>(list: readonly (readonly [T, number])[]) => {
      let r = next() * list.reduce((n, [, w]) => n + w, 0);
      for (const [x, w] of list) if ((r -= w) < 0) return x;
      return list.at(-1)![0];
    },
  };
}

export interface MachineSpec {
  name: string;
  label: "epyc" | "gpu" | "grace";
  arch: "x86_64" | "arm64";
  cores: number;
  memoryMb: number;
  gpus: number;
  state: "ready" | "draining" | "unreachable" | "error";
  /** For a machine that is down: since when. */
  downSince?: number;
}

export const USERS = [
  "syifan", "jlee", "rpatel", "kzhou", "agarcia", "mchen", "tnguyen", "lmartin", "oadeyemi", "hsato",
  "pli", "dkowalski", "fzhang", "nkim", "sgupta", "bwalker", "erossi", "qhuang", "vpetrov", "wliu",
  "cdiaz", "gnovak", "iyer-r", "jwong", "kpatel", "mrossi", "ubrown", "xwang", "ytanaka", "zali",
  "amoreau", "bsingh", "cjohansson", "dmurphy", "eokafor", "fschmidt", "gsilva", "hberg", "ilarsen", "jortiz",
] as const;

interface Project {
  name: string;
  intent: (r: ReturnType<typeof random>) => string;
  command: (i: number, r: ReturnType<typeof random>) => string;
  cores: number;
  memoryMb: number;
  gpus?: number;
  /** Tasks need this many times the cores and memory above, in turn; all once if absent. */
  sizes?: number[];
  label?: "gpu" | "grace";
  arch?: "arm64";
  /** Each task's run time, in minutes. */
  minutes: [number, number];
  /** How a failure looks: exit code and the end of stderr. */
  failures: [number, string][];
}

const BENCHES = ["fir", "aes", "kmeans", "matmul", "spmv", "bfs", "conv2d", "pagerank", "stencil2d", "fft"];
const TRACES = ["mcf", "lbm", "omnetpp", "xalancbmk", "gcc", "deepsjeng", "nab", "fotonik3d", "roms", "x264"];

const CACHE_SIZES = [1, 2, 4];

/** What task `i` of a project declares. */
function declares(p: Project, i: number): Resources {
  const size = p.sizes ? p.sizes[i % p.sizes.length]! : 1;
  return { cores: p.cores * size, memoryMb: p.memoryMb * size, gpus: p.gpus ?? 0, diskMb: 0 };
}

const PROJECTS: Project[] = [
  {
    name: "l2-sweep",
    intent: (r) => `Sweep L2 size for the MI300X calibration on ${r.pick(BENCHES)}; needed for the ISPASS figures, deadline Dec 18`,
    command: (i, r) => `./sim --bench ${BENCHES[i % BENCHES.length]} --l2 ${2 ** r.int(8, 13)}K --cu ${r.pick([64, 128, 304])} --seed ${i}`,
    cores: 1, memoryMb: 3000, minutes: [8, 90],
    failures: [[139, "loading kernel\nlaunching 304 CUs\nSegmentation fault (core dumped)"], [1, "Error: config mi300x-l2-96.json not found"]],
  },
  {
    name: "cache-policy",
    intent: () => "Compare replacement policies (LRU, SRRIP, SHiP) on SPEC-like traces for the cache paper",
    command: (i, r) => `./akita-cache --policy ${r.pick(["lru", "srrip", "ship"])} --trace traces/${TRACES[i % TRACES.length]}.zst --warmup 1e8 --shards ${2 * CACHE_SIZES[i % CACHE_SIZES.length]!}`,
    cores: 2, memoryMb: 6000, sizes: CACHE_SIZES, minutes: [20, 240],
    failures: [[1, "Error: trace file traces/omnetpp.zst is truncated"], [137, "Killed"]],
  },
  {
    name: "vit-hparam",
    intent: () => "Hyper-parameter search for the small ViT baseline, learning rate × weight decay; low priority, can wait for GPUs",
    command: (i, r) => `python3 train.py --model vit-s16 --lr ${r.pick(["1e-4", "3e-4", "1e-3"])} --wd ${r.pick(["0.01", "0.05", "0.1"])} --seed ${i}`,
    cores: 16, memoryMb: 64000, gpus: 1, label: "gpu", minutes: [60, 600],
    failures: [[1, "torch.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB"], [134, "terminate called after throwing an instance of 'c10::Error'"]],
  },
  {
    name: "llm-eval",
    intent: () => "Evaluate checkpoints of the 7B run on the reasoning suite before the group meeting",
    command: (i) => `python3 eval.py --ckpt ckpt-${(i + 1) * 500} --suite reasoning --batch 32`,
    cores: 64, memoryMb: 512000, gpus: 8, label: "gpu", minutes: [90, 360],
    failures: [[1, "RuntimeError: NCCL error: unhandled system error"]],
  },
  {
    name: "rtl-regress",
    intent: () => "Nightly regression of the cache RTL; any failure should block the merge",
    command: (i) => `make -C rtl test TEST=t${String(i).padStart(4, "0")}`,
    cores: 4, memoryMb: 8000, minutes: [5, 45],
    failures: [[2, "make: *** [Makefile:88: test] Error 1"], [1, "ASSERTION FAILED: mshr_full && !stall at cycle 1830442"]],
  },
  {
    name: "mc-errorbars",
    intent: () => "Monte-Carlo error bars for Figure 7, 10^7 paths per seed",
    command: (i) => `./mc --paths 1e7 --seed ${i}`,
    cores: 1, memoryMb: 500, minutes: [3, 30],
    failures: [[1, "nan in accumulator after 4194304 paths"]],
  },
  {
    name: "arm-build",
    intent: () => "Rebuild the arm64 toolchain packages for the Grace nodes",
    command: (i, r) => `./build.sh ${r.pick(["llvm", "gcc", "openblas", "fftw", "hdf5", "openmpi"])} --arch aarch64 --jobs 8 --variant ${i}`,
    cores: 8, memoryMb: 16000, label: "grace", arch: "arm64", minutes: [15, 120],
    failures: [[2, "collect2: error: ld returned 1 exit status"]],
  },
  {
    name: "gem5-o3",
    intent: () => "Checkpoints of SPEC-like workloads for the O3 core study; restart from the last checkpoint if lost",
    command: (i) => `./gem5.opt configs/se.py --cpu-type O3CPU --bench ${TRACES[i % TRACES.length]} --checkpoint ${i}`,
    cores: 1, memoryMb: 4000, minutes: [30, 300],
    failures: [[1, "fatal: Could not mmap 8589934592 bytes for physical memory"], [139, "Segmentation fault (core dumped)"]],
  },
  {
    name: "trace-reprocess",
    intent: () => "Reprocess the 2026 trace shards after the parser fix",
    command: (i) => `python3 process.py shards/${String(i).padStart(5, "0")}.parquet --out stats/`,
    cores: 2, memoryMb: 8000, minutes: [2, 25],
    failures: [[1, "pyarrow.lib.ArrowInvalid: Parquet magic bytes not found in footer"]],
  },
];

/** The one big job: 100,000 simulations. */
const BIG: Project = {
  name: "mi300x-full-sweep",
  intent: () =>
    "Full design-space sweep of the MI300X model, 100,000 configurations; this is the main result of the ISPASS paper, so keep it moving, but other people's short jobs may go first",
  command: (i) => `./sim --bench ${BENCHES[i % BENCHES.length]} --config configs/mi300x-${String(i % 1000).padStart(3, "0")}.json --seed ${Math.floor(i / 1000)}`,
  cores: 1, memoryMb: 2000, minutes: [20, 40],
  failures: [[139, "loading kernel\nlaunching 304 CUs\nSegmentation fault (core dumped)"], [1, "Error: config configs/mi300x-096.json not found"]],
};

export const BIG_TASKS = 100_000;
/** The cores the policy agent lets the big sweep hold, so that others' jobs go on. */
const BIG_SHARE = 16_384;
/** No limit: the seed puts tasks only where they fit. */
const ANY: Resources = { cores: 1e9, memoryMb: 1e12, gpus: 1e6, diskMb: 1e12 };

export function machineSpecs(now: number): MachineSpec[] {
  const specs: MachineSpec[] = [];
  for (let i = 1; i <= 168; i++) {
    specs.push({ name: `epyc-${String(i).padStart(3, "0")}`, label: "epyc", arch: "x86_64", cores: 256, memoryMb: 1_048_576, gpus: 0, state: "ready" });
  }
  for (let i = 1; i <= 24; i++) {
    specs.push({ name: `gpu-${String(i).padStart(2, "0")}`, label: "gpu", arch: "x86_64", cores: 256, memoryMb: 2_097_152, gpus: 8, state: "ready" });
  }
  for (let i = 1; i <= 8; i++) {
    specs.push({ name: `grace-${i}`, label: "grace", arch: "arm64", cores: 144, memoryMb: 491_520, gpus: 0, state: "ready" });
  }
  const set = (name: string, state: MachineSpec["state"], downFor?: number) => {
    const m = specs.find((s) => s.name === name)!;
    m.state = state;
    if (downFor !== undefined) m.downSince = now - downFor;
  };
  set("epyc-112", "unreachable", 3 * HOUR + 12 * MINUTE);
  set("epyc-037", "unreachable", 26 * HOUR);
  set("gpu-17", "unreachable", 40 * MINUTE);
  set("grace-6", "error", 5 * HOUR);
  for (const name of ["epyc-012", "epyc-013", "epyc-099", "gpu-03"]) set(name, "draining");
  return specs;
}

/**
 * What a machine measures while slaim holds this much of it: its tasks use
 * less or a little more than they declared, each machine's in its own
 * proportion, and the system takes some too.
 */
export function measured(name: string, held: Pick<MachineUse, "usedCores" | "scheduledMemoryMb">, memoryMb: number): { load1: number; memoryInUseMb: number } {
  const r = random([...name].reduce((n, c) => n * 31 + c.charCodeAt(0), 7));
  return {
    load1: Math.round((0.4 + held.usedCores * (0.55 + 0.55 * r.next())) * 100) / 100,
    memoryInUseMb: Math.min(memoryMb, 0.02 * memoryMb + held.scheduledMemoryMb * (0.4 + 0.55 * r.next())),
  };
}

/** Where tasks can go: free resources per machine. Tasks are spread at random, as a scheduler with many jobs ends up doing. */
class Ledger {
  free = new Map<string, { cores: number; memoryMb: number; gpus: number }>();
  private order: MachineSpec[];
  private r: ReturnType<typeof random>;
  constructor(machines: MachineSpec[], r: ReturnType<typeof random>) {
    this.r = r;
    this.order = machines.filter((m) => m.state === "ready");
    for (const m of this.order) this.free.set(m.name, { cores: m.cores, memoryMb: m.memoryMb, gpus: m.gpus });
  }
  place(p: Project, need: Resources): string | null {
    const fits = (m: MachineSpec) => {
      if (p.label ? m.label !== p.label : m.label === "grace") return false; // x86 binaries stay off the Grace nodes
      const f = this.free.get(m.name)!;
      return f.cores >= need.cores && f.memoryMb >= need.memoryMb && f.gpus >= need.gpus;
    };
    // A few random tries, then the first that fits.
    let machine: MachineSpec | undefined;
    for (let i = 0; i < 4 && !machine; i++) {
      const m = this.r.pick(this.order);
      if (fits(m)) machine = m;
    }
    machine ??= this.order.find(fits);
    if (!machine) return null;
    const f = this.free.get(machine.name)!;
    f.cores -= need.cores;
    f.memoryMb -= need.memoryMb;
    f.gpus -= need.gpus;
    return machine.name;
  }
}

export interface Seeded {
  machines: MachineSpec[];
  bigJobId: number;
  jobs: number;
  tasks: number;
}

/**
 * Seeds `store`, which must be new, as the cluster looks at `now`. Writes
 * the machines' rows only; the caller adds matching (fake) workers.
 */
export function seed(store: Store, now = Date.now()): Seeded {
  const r = random(20261217);
  const realNow = Date.now;
  let clock = now;
  Date.now = () => clock;
  const at = <T>(t: number, fn: () => T): T => {
    clock = Math.min(Math.round(t), now);
    return fn();
  };
  let taskCount = 0;
  /** Puts a queued task in a machine's queue. */
  const enqueue = (jobId: number, t: { idx: number }, machine: string) => store.enqueue({ machine, jobId, count: 1, firstIndex: t.idx, lastIndex: t.idx, fit: ANY });
  /** Starts a queued task on a machine as the agent and the dispatcher do: through the machine's queue. */
  const start = (jobId: number, t: { id: number; idx: number }, machine: string) => {
    enqueue(jobId, t, machine);
    if (!store.startTask(t.id)) throw new Error(`task ${t.id} did not start`);
    store.confirmTaskStart(t.id);
  };
  try {
    return store.transaction(() => {
      // ---- users and machines
      at(now - 60 * DAY, () => {
        for (const u of USERS) store.upsertUser(u, u === "syifan");
      });
      const machines = machineSpecs(now);
      for (const m of machines) {
        at(now - 30 * DAY, () => {
          store.addMachine({ name: m.name, host: m.name, port: null, sshUser: "slaim", workDir: "slaim", labels: [m.label], capCores: null, capMemoryMb: null, capGpus: null });
        });
        const seen = m.downSince ?? now - r.int(2, 9) * 1000;
        store.updateMachine(m.name, {
          status: m.state === "unreachable" || m.state === "error" ? m.state : "ready",
          error:
            m.state === "unreachable" ? `ssh: connect to host ${m.name} port 22: Connection timed out`
            : m.state === "error" ? "missing tools: od" : null,
          draining: m.state === "draining",
          os: "linux", arch: m.arch, cores: m.cores, memoryMb: m.memoryMb, gpus: m.gpus,
          load1: 0, freeMemoryMb: m.memoryMb, freeDiskMb: r.int(400_000, 3_500_000), measuredAt: seen,
        });
      }
      const ledger = new Ledger(machines, r);
      const pools = new Map(["epyc", "gpu", "grace"].map((label) => [label, machines.filter((m) => m.label === label).map((m) => m.name)]));
      const users = USERS.map((u, i) => [u, 1 / (i + 1) ** 0.9] as const);

      // ---- jobs: when they came, how far they got
      interface Plan {
        project: Project;
        user: string;
        createdAt: number;
        tasks: number;
        /** When all tasks would be done at the job's pace. */
        doneAt: number;
        /** Goes before the others in the machines' queues. */
        urgent: boolean;
        held: boolean;
        cancelled: boolean;
        failRate: number;
        /** How many tasks may run at once. */
        width: number;
      }
      const plans: Plan[] = [];
      for (let j = 0; j < 2_500; j++) {
        const project = r.weighted(PROJECTS.map((p) => [p, p.gpus === 8 ? 0.4 : p.gpus ? 0.8 : 1.5] as const));
        const age = Math.min(-Math.log(1 - r.next()) * 2.4 * DAY, 30 * DAY);
        const tasks = Math.max(1, Math.round(r.weighted([[r.log(1, 20), 6], [r.log(20, 200), 3.5], [r.log(200, 2000), 0.5]] as const) / (project.gpus === 8 ? 20 : 1)));
        const width = Math.max(1, Math.round(tasks * r.log(0.05, 1)));
        const meanMinutes = (project.minutes[0] + project.minutes[1]) / 2;
        const span = (Math.ceil(tasks / width) * meanMinutes * MINUTE) * r.log(0.6, 1.6);
        const failRate = r.weighted([[0, 70], [r.log(0.002, 0.05), 22], [r.log(0.2, 1), 8]] as const);
        plans.push({
          project, user: r.weighted(users), createdAt: now - age, tasks, doneAt: now - age + span,
          urgent: r.next() < 0.1,
          held: r.next() < 0.012, cancelled: r.next() < 0.02, failRate, width,
        });
      }
      // The big sweep holds a share of the cluster (see the agent's actions below).
      plans.push({
        project: BIG, user: "syifan", createdAt: now - 15 * HOUR - 20 * MINUTE, tasks: BIG_TASKS, doneAt: now + 26 * HOUR,
        urgent: false, held: false, cancelled: false, failRate: 0.008, width: BIG_SHARE - 400,
      });
      plans.sort((a, b) => a.createdAt - b.createdAt);

      let bigJobId = 0;
      const live: { plan: Plan; jobId: number; waiting: { id: number; idx: number }[] }[] = [];
      for (const plan of plans) {
        const p = plan.project;
        const commands = Array.from({ length: plan.tasks }, (_, i) => p.command(i, r));
        const jobId = at(plan.createdAt, () =>
          store.createJob({
            user: plan.user, name: `${p.name}-${r.int(100, 999)}`, intent: p.intent(r),
            os: "linux", arch: p.arch ?? null,
            labels: p.label ? [p.label] : [], token: `slaim_job_demo_${plans.indexOf(plan)}`, held: plan.held,
            tasks: commands.map((command, i) => ({ command, env: {}, fingerprint: fingerprint(command), ...declares(p, i) })),
          }),
        );
        if (p === BIG) bigJobId = jobId;
        taskCount += plan.tasks;
        const ids = store.listTasks({ jobId, limit: plan.tasks }).map((t) => ({ id: t.id, idx: t.idx }));
        if (plan.held) {
          live.push({ plan, jobId, waiting: ids });
          continue;
        }

        // Tasks finished so far, spread evenly over the job's life up to now (or its cancellation).
        const cancelAt = plan.cancelled ? plan.createdAt + (Math.min(plan.doneAt, now) - plan.createdAt) * r.log(0.1, 0.9) : Infinity;
        const stopAt = Math.min(plan.doneAt, now, cancelAt);
        const finished = Math.min(plan.tasks, Math.floor((plan.tasks * (stopAt - plan.createdAt)) / (plan.doneAt - plan.createdAt)));
        const failing = r.pick(p.failures);
        const pool = pools.get(p.label ?? "epyc")!;
        for (const t of ids.slice(0, finished)) {
          const doneAt = plan.createdAt + ((t.idx + r.next()) / Math.max(finished, 1)) * (stopAt - plan.createdAt);
          const ranFor = r.log(p.minutes[0], p.minutes[1]) * MINUTE;
          at(Math.max(plan.createdAt, doneAt - ranFor), () => start(jobId, t, r.pick(pool)));
          at(doneAt, () => {
            store.recordTaskPeak(t.id, declares(p, t.idx).memoryMb * r.log(0.3, 0.9));
            const fails = r.next() < plan.failRate;
            const [code, tail] = fails ? (r.next() < 0.85 ? failing : r.pick(p.failures)) : [0, ""];
            store.finishTask(t.id, code, tail ? `${tail}\n` : null);
          });
        }
        if (plan.cancelled) {
          at(cancelAt, () => store.cancelJob(jobId));
          continue;
        }
        if (finished < plan.tasks) live.push({ plan, jobId, waiting: ids.slice(finished) });
      }

      // ---- what runs now: urgent jobs first, then the oldest, the big one last
      live.sort((a, b) => (a.plan.project === BIG ? 1 : 0) - (b.plan.project === BIG ? 1 : 0) || Number(b.plan.urgent) - Number(a.plan.urgent) || a.plan.createdAt - b.plan.createdAt);
      const left: { plan: Plan; jobId: number; waiting: { id: number; idx: number }[] }[] = [];
      for (const { plan, jobId, waiting } of live) {
        if (plan.held) continue;
        const p = plan.project;
        let running = 0;
        for (const t of waiting) {
          if (running >= plan.width) break;
          const machine = ledger.place(p, declares(p, t.idx));
          if (!machine) break;
          const startedAt = now - r.next() * Math.min(p.minutes[1] * MINUTE, now - plan.createdAt);
          at(startedAt, () => start(jobId, t, machine));
          if (r.next() < 0.7) store.recordTaskPeak(t.id, declares(p, t.idx).memoryMb * r.log(0.3, 0.9));
          running++;
        }
        if (running < waiting.length) left.push({ plan, jobId, waiting: waiting.slice(running) });
      }

      // ---- what waits in the machines' queues: most other jobs have some tasks
      // there, on machines that suit them; the rest waits in the global queue.
      const ready = new Set(machines.filter((m) => m.state === "ready").map((m) => m.name));
      const inQueues = new Set<number>();
      for (const { plan, jobId, waiting } of left) {
        if (plan.project === BIG || r.next() < 0.3) continue;
        inQueues.add(jobId);
        const pool = pools.get(plan.project.label ?? "epyc")!.filter((m) => ready.has(m));
        const machine = r.pick(pool);
        const n = Math.min(waiting.length, r.int(1, 40));
        at(now - r.next() * Math.min(HOUR, now - plan.createdAt), () => {
          for (const t of waiting.slice(0, n)) enqueue(jobId, t, machine);
        });
      }
      // The big sweep's next tasks, spread over the epyc machines that are ready.
      const bigQueues: QueueChange[] = [];
      for (const machine of pools.get("epyc")!.filter((m) => ready.has(m))) {
        const tasks = at(now - r.next() * HOUR, () => store.enqueue({ machine, jobId: bigJobId, count: r.int(20, 120), fit: ANY }));
        bigQueues.push({ machine, jobId: bigJobId, tasks });
      }

      // Two open jobs of a dispatcher that picks its next runs from the last results: one waits for it, one still runs.
      const project = PROJECTS.find((p) => p.name === "cache-policy")!;
      const openJob = (hoursAgo: number, name: string, batches: number[], runningOfLast: number) => {
        const createdAt = now - hoursAgo * HOUR;
        const jobId = at(createdAt, () =>
          store.createJob({
            user: "syifan", name, intent: "Search the cache design space, each round around the best of the last one",
            os: "linux", arch: null, labels: [], token: `slaim_job_demo_${name}`, held: false, acceptsTasks: true, tasks: [],
          }),
        );
        batches.forEach((n, b) => {
          const addedAt = createdAt + b * HOUR;
          const sent = Array.from({ length: n }, (_, i) => ({ command: `./akita-cache --round ${b} --candidate ${i}`, env: {}, resources: declares(project, i) }));
          const tasks = sent.map(({ resources, ...t }) => ({ ...t, ...resources, fingerprint: fingerprint(t.command) }));
          at(addedAt, () => store.appendTasks(jobId, `round-${b}`, contentHash(sent), () => tasks));
          const added = store.listTasks({ jobId, limit: n, offset: taskCountOf(jobId) - n });
          const last = b === batches.length - 1;
          for (const t of last ? added.slice(0, runningOfLast || n) : added) {
            const machine = ledger.place(project, t);
            if (!machine) break;
            at(addedAt + MINUTE, () => {
              start(jobId, t, machine);
              store.recordTaskPeak(t.id, t.memoryMb * 0.6);
            });
            if (!last || !runningOfLast) at(addedAt + (10 + t.idx % 40) * MINUTE, () => store.finishTask(t.id, 0, null));
          }
          taskCount += n;
        });
      };
      const taskCountOf = (jobId: number) => store.countTasks({ jobId });
      openJob(5, "cache-search-a", [16, 8, 8], 0);
      openJob(2.5, "cache-search-b", [16, 12, 12], 6);

      // A few tasks of the big job were lost with epyc-112 and are queued again.
      const lost = store.listTasks({ jobId: bigJobId, state: "queued", limit: 2, order: "index" });
      for (const t of lost) {
        at(now - 3 * HOUR - 20 * MINUTE, () => start(bigJobId, t, "epyc-112"));
        at(now - 3 * HOUR - 12 * MINUTE, () => store.loseTask(t, { kill: false }));
      }

      // Jobs that waited long are reported as the monitor does, an hour after they came.
      at(now - 2 * HOUR, () => store.takeLongWaitingJobs(HOUR));
      store.takeLongWaitingJobs(HOUR);

      // ---- what the policy agent did lately
      const agent = (t: number, event: PolicyEvent, actions: [string, unknown, string][], summary: string) =>
        at(t, () => {
          store.addAgentEvent(event);
          const eventIds = store.takeAgentEvents(1).map((e) => e.id);
          const run = store.startAgentRun({ eventIds, provider: "openai", model: "gpt-6.2-sol", instructions: "(made up by the demo)", prompt: `## Events\n${JSON.stringify(event)}` });
          store.addAgentStep(run, { step: 1, reasoning: "(made up by the demo)", text: "", toolCalls: actions.map(([tool, detail, reason]) => ({ tool, input: { reason }, output: { ok: true, ...(detail as object) } })), inputTokens: 41_200, outputTokens: 310 });
          store.addAgentStep(run, { step: 2, reasoning: null, text: summary, toolCalls: [], inputTokens: 41_700, outputTokens: 60 });
          for (const [action, detail, reason] of actions) store.logAgentAction(run, action, detail, reason);
          store.finishAgentRun(run, { summary });
        });
      const changes = (action: string, list: QueueChange[], reason: string): [string, unknown, string][] =>
        list.filter((c) => c.tasks > 0).map((c) => [action, c, reason]);
      agent(
        now - 15 * HOUR, store.jobSubmitted(store.getJob(bigJobId)!),
        changes("enqueue", bigQueues.slice(0, 12), "The 100,000-task sweep would take the whole cluster for two days; its intent allows others to go first, so it gets about 16,000 cores"),
        "Put the sweep in the epyc machines' queues, a share of each.",
      );
      const jlee = left.find((l) => l.plan.user === "jlee" && inQueues.has(l.jobId));
      if (jlee) {
        const moved = at(now - 2 * HOUR - 5 * MINUTE, () => store.reorder({ jobId: jlee.jobId, to: "front" }));
        agent(now - 2 * HOUR - 5 * MINUTE, { type: "job_waiting_long", jobId: jlee.jobId }, changes("reorder", moved, "jlee's job has waited over an hour and its intent mentions tomorrow's deadline"), "Put one job first in its machine's queue.");
      }
      const back = at(now - 25 * MINUTE, () => store.dequeue({ machine: bigQueues[0]!.machine, jobId: bigJobId, count: 10 }));
      agent(now - 25 * MINUTE, { type: "global_note_changed" }, changes("dequeue", back, "Its intent says other people's short jobs may go first; three users have been waiting for over an hour"), "Took some of the big sweep back to the global queue.");

      // ---- a day of use, every five minutes, ending at what runs now
      const current = store.usageByUser();
      const held = new Map(machineViews(store, now).map((m) => [m.name, m]));
      /** What a machine held and measured `ago` hours before now: waves that end at what it holds now, and lower before the big sweep came. */
      const machineUse = (m: MachineSpec, k: number, t: number, ago: number) => {
        const v = held.get(m.name)!;
        // One that takes no tasks now was as busy as the others until it went down, or until it was drained an hour ago.
        const until = m.downSince ?? (m.state === "draining" ? now - HOUR : now);
        const full = m.state === "ready" ? v : { usedCores: 0.8 * m.cores, scheduledMemoryMb: 0.6 * m.memoryMb };
        const share = t > until ? 0 : (ago > 15.3 ? 0.35 : Math.min(1, 0.35 + (15.3 - ago) / 1.5)) * (1 - 0.45 * Math.sin((ago * Math.PI) / (3 + (k % 7))) ** 2);
        const use = { usedCores: Math.round(full.usedCores * share), scheduledMemoryMb: Math.round(full.scheduledMemoryMb * share) };
        const down = m.downSince !== undefined && t > until;
        return { id: v.id, ...use, ...(down ? { load1: null, memoryInUseMb: null } : measured(m.name, use, m.memoryMb)) };
      };
      const first = Math.ceil((now - DAY) / USAGE_SAMPLE_MS) * USAGE_SAMPLE_MS;
      for (let t = first; t <= now; t += USAGE_SAMPLE_MS) {
        const ago = (now - t) / HOUR;
        // Busier in the afternoon, and the big sweep started 15 hours ago.
        const daily = 0.82 + 0.12 * Math.sin(((t / HOUR) % 24 - 9) / 24 * 2 * Math.PI);
        const samples = current.map((u, k) => {
          const share = u.user === "syifan" ? (ago > 15.3 ? 0.15 : Math.min(1, (15.3 - ago) / 1.5)) : daily * (0.75 + 0.5 * r.next() ** 2);
          const waitingShare = u.user === "syifan" ? (ago > 15.3 ? 0 : 1) : Math.max(0, 0.5 + 0.5 * Math.sin(t / (5 * HOUR) + k));
          return { user: u.user, cores: Math.round(u.cores * share), running: Math.round(u.running * share), waiting: Math.round(u.waiting * waitingShare) };
        });
        store.addUsageSample(t, samples.filter((s) => s.cores > 0 || s.waiting > 0), machines.map((m, k) => machineUse(m, k, t, ago)));
      }
      clock = now;
      return { machines, bigJobId, jobs: plans.length + 2, tasks: taskCount };
    });
  } finally {
    Date.now = realNow;
  }
}
