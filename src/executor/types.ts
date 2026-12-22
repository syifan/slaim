import type { Readable } from "node:stream";

/** How to reach a worker over SSH, and where slaim keeps its files there. */
export interface Target {
  host: string;
  port: number | null;
  user: string;
  /** Relative to the SSH user's home. */
  workDir: string;
}

export interface ProbeResult {
  os: string; // "linux" | "macos"
  arch: string; // "x86_64" | "arm64" | whatever `uname -m` says
  cores: number;
  memoryMb: number;
  freeDiskMb: number;
  /** Load and free memory at the time of the probe. */
  load1: number;
  freeMemoryMb: number;
  gpus: number;
  /** Tools slaim needs on the worker that were not found. */
  missingTools: string[];
}

export interface TaskSpec {
  /** Directory of this task attempt, relative to the worker's work directory. */
  runDir: string;
  command: string;
  env: Record<string, string>;
}

export type TaskStatus = (
  | { state: "running" }
  /** `stderrTail`: text decoded from the last bytes of the task's stderr, null if it wrote none or they could not be read. */
  | { state: "exited"; exitCode: number; stderrTail: string | null }
  /** No live process and no exit code: never started, or died with its worker. */
  | { state: "gone" }
) & { peakMemoryMb: number | null };

export interface PollResult {
  tasks: Map<string, TaskStatus>;
  load1: number;
  freeMemoryMb: number;
  freeDiskMb: number;
}

export interface OutputFile {
  path: string;
  size: number;
}

/**
 * Everything the head does on workers. Every method rejects if the worker
 * cannot be reached.
 */
export interface Executor {
  /**
   * With `hostKey` (`ssh-ed25519 AAAA…`), over a connection of its own and
   * only if the machine shows this host key; it is not remembered.
   */
  probe(target: Target, hostKey?: string): Promise<ProbeResult>;
  /**
   * From now on this host key is the only one accepted at the address,
   * whatever was known before. An address for which this was never called is
   * trusted at the first connection.
   */
  trustHostKey(address: Pick<Target, "host" | "port">, hostKey: string): void;
  /**
   * Starts a task detached from the connection. The start may have to wait
   * for its turn; `stillWanted` is asked right before the command is sent,
   * and if it says no, nothing is sent and the result is false.
   */
  startTask(target: Target, spec: TaskSpec, stillWanted?: () => boolean): Promise<boolean>;
  /**
   * One round trip per worker: kills the task attempts in `kill`, then
   * reports the status and peak memory of those in `watch`, and the worker's
   * load, free memory and free disk.
   */
  poll(target: Target, watch: string[], kill: string[]): Promise<PollResult>;
  /** Files in a task's directory, or null if the directory does not exist. */
  listFiles(target: Target, runDir: string): Promise<OutputFile[] | null>;
  /**
   * Streams one file of a task's directory, or null if there is no such file.
   * The stream ends without an error only if the whole file was delivered.
   */
  readFile(target: Target, runDir: string, path: string): Promise<Readable | null>;
  /** Streams a task's directory as a gzipped tar archive, or null if the directory does not exist. */
  archive(target: Target, runDir: string): Promise<Readable | null>;
  /** Releases connections. */
  close(): Promise<void>;
}
