import { Readable } from "node:stream";
import { STDERR_TAIL_BYTES } from "./scripts.ts";
import type { Executor, OutputFile, PollResult, ProbeResult, Target, TaskSpec, TaskStatus } from "./types.ts";

interface FakeTask {
  spec: TaskSpec;
  status: TaskStatus;
  files: Map<string, string>;
}

/** What a probe finds, apart from the load and free memory of the moment. */
type Hardware = Omit<ProbeResult, "load1" | "freeMemoryMb">;

export interface FakeWorker {
  probe: Hardware;
  reachable: boolean;
  load1: number;
  freeMemoryMb: number;
  tasks: Map<string, FakeTask>;
  killed: string[];
}

/** An in-memory cluster for tests. Workers are keyed by host name. */
export class FakeExecutor implements Executor {
  workers = new Map<string, FakeWorker>();
  /** The trusted host keys, by `host:port`. */
  hostKeys = new Map<string, string>();

  addWorker(host: string, probe: Partial<Hardware> = {}): FakeWorker {
    const worker: FakeWorker = {
      probe: { os: "linux", arch: "x86_64", cores: 8, memoryMb: 16384, freeDiskMb: 100_000, gpus: 0, missingTools: [], ...probe },
      reachable: true,
      load1: 0,
      freeMemoryMb: probe.memoryMb ?? 16384,
      tasks: new Map(),
      killed: [],
    };
    this.workers.set(host, worker);
    return worker;
  }

  private worker(target: Target): FakeWorker {
    const worker = this.workers.get(target.host);
    if (!worker || !worker.reachable) throw new Error(`cannot reach ${target.host}`);
    return worker;
  }

  /** The task attempt with this run directory, wherever it runs. */
  task(runDir: string): FakeTask | undefined {
    for (const w of this.workers.values()) {
      const t = w.tasks.get(runDir);
      if (t) return t;
    }
    return undefined;
  }

  /** Ends a running task, which leaves `files`; the end of a `stderr` among them is reported as a real worker does. */
  finish(runDir: string, exitCode: number, peakMemoryMb: number | null = null, files: Record<string, string> = {}): void {
    const t = this.task(runDir);
    if (!t) throw new Error(`no task ${runDir}`);
    for (const [path, content] of Object.entries(files)) t.files.set(path, content);
    const stderr = t.files.get("stderr");
    const stderrTail = stderr ? Buffer.from(stderr).subarray(-STDERR_TAIL_BYTES).toString("utf8") : null;
    t.status = { state: "exited", exitCode, peakMemoryMb, stderrTail };
  }

  trustHostKey({ host, port }: Pick<Target, "host" | "port">, hostKey: string): void {
    this.hostKeys.set(`${host}:${port ?? 22}`, hostKey);
  }

  async probe(target: Target): Promise<ProbeResult> {
    const w = this.worker(target);
    return { ...w.probe, load1: w.load1, freeMemoryMb: w.freeMemoryMb };
  }

  async startTask(target: Target, spec: TaskSpec, stillWanted = () => true): Promise<boolean> {
    if (!stillWanted()) return false;
    this.worker(target).tasks.set(spec.runDir, { spec, status: { state: "running", peakMemoryMb: null }, files: new Map() });
    return true;
  }

  async poll(target: Target, watch: string[], kill: string[]): Promise<PollResult> {
    const w = this.worker(target);
    for (const dir of kill) {
      w.killed.push(dir);
      const t = w.tasks.get(dir);
      if (t?.status.state === "running") t.status = { state: "gone", peakMemoryMb: t.status.peakMemoryMb };
    }
    const tasks = new Map<string, TaskStatus>();
    for (const dir of watch) tasks.set(dir, w.tasks.get(dir)?.status ?? { state: "gone", peakMemoryMb: null });
    return { tasks, load1: w.load1, freeMemoryMb: w.freeMemoryMb, freeDiskMb: w.probe.freeDiskMb };
  }

  async listFiles(target: Target, runDir: string): Promise<OutputFile[] | null> {
    const t = this.worker(target).tasks.get(runDir);
    return t ? [...t.files].map(([path, content]) => ({ path, size: content.length })) : null;
  }

  async readFile(target: Target, runDir: string, path: string): Promise<Readable | null> {
    const content = this.worker(target).tasks.get(runDir)?.files.get(path);
    return content === undefined ? null : Readable.from([Buffer.from(content)]);
  }

  async archive(target: Target, runDir: string): Promise<Readable | null> {
    if (!this.worker(target).tasks.has(runDir)) return null;
    return Readable.from([Buffer.from(`archive of ${runDir} on ${target.host}`)]);
  }

  async close(): Promise<void> {}
}
