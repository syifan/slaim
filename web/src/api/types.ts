/**
 * The shapes of the REST API's JSON, as the website uses them. They mirror
 * the server's types (src/db.ts, src/auth.ts, src/api.ts); the server's files
 * import Node modules, so the website cannot import them directly.
 * test/web-types.test.ts fails the type check if the two drift apart.
 */

export type TaskState = "pending" | "running" | "succeeded" | "failed" | "lost" | "cancelled";
export type JobState = "held" | "pending" | "running" | "succeeded" | "failed" | "cancelled";
export type MachineStatus = "unprobed" | "ready" | "unreachable" | "error";

export interface Info {
  devMode: boolean;
  agentEnabled: boolean;
  retentionDays: number;
}

export interface User {
  login: string;
  isAdmin: boolean;
  quotaCores: number | null;
  createdAt: number;
}

export interface Token {
  id: number;
  user: string;
  name: string;
  kind: "api" | "session";
  createdAt: number;
  lastUsedAt: number | null;
}

export interface NewToken {
  id: number;
  token: string;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Seconds to wait between polls. */
  interval: number;
  expiresIn: number;
}

export type LoginResult =
  | { status: "ok"; token: string; login: string }
  | { status: "pending"; interval?: number }
  | { status: "failed"; error: string }
  | { status: "not_allowed"; login: string };

/** A machine as `GET /api/machines` returns it: the registration plus capacity and current use. */
export interface Machine {
  id: number;
  name: string;
  host: string;
  port: number | null;
  sshUser: string;
  labels: string[];
  capCores: number | null;
  capMemoryMb: number | null;
  capGpus: number | null;
  /** Higher is used first. */
  preference: number;
  status: MachineStatus;
  draining: boolean;
  error: string | null;
  os: string | null;
  arch: string | null;
  cores: number | null;
  memoryMb: number | null;
  gpus: number | null;
  load1: number | null;
  freeMemoryMb: number | null;
  freeDiskMb: number | null;
  measuredAt: number | null;
  createdAt: number;
  /** What slaim may use: the probed size, limited by the admin's caps. */
  capacity: { cores: number; memoryMb: number; gpus: number };
  runningTasks: number;
  usedCores: number;
  /** Memory as the running tasks declared it. */
  usedMemoryMb: number;
  /** Memory as the scheduler books it, after learning the tasks' real use. */
  scheduledMemoryMb: number;
  usedGpus: number;
}

export interface Job {
  id: number;
  user: string;
  name: string;
  intent: string;
  priority: number;
  cores: number;
  memoryMb: number;
  gpus: number;
  diskMb: number;
  os: string | null;
  arch: string | null;
  labels: string[];
  held: boolean;
  cancelled: boolean;
  longWaitNotifiedAt: number | null;
  createdAt: number;
  state: JobState;
  taskCounts: Partial<Record<TaskState, number>>;
}

export interface Task {
  id: number;
  jobId: number;
  idx: number;
  command: string;
  env: Record<string, string>;
  fingerprint: string;
  state: TaskState;
  machine: string | null;
  attempt: number;
  exitCode: number | null;
  peakMemoryMb: number | null;
  placedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
}

/** A job input or a task output file. */
export interface FileEntry {
  path: string;
  size: number;
}

export interface Reservation {
  id: number;
  machine: string;
  user: string;
  startsAt: number;
  endsAt: number;
  reason: string;
  status: "active" | "cancelled" | "expired";
  createdAt: number;
}

export interface MemoryGroup {
  jobId: number;
  user: string;
  fingerprint: string;
  declaredMb: number;
  observedPeakMb: number;
  tasks: number;
  liveTasks: number;
  /** What the scheduler books for a task of the group now; null if none is left to run. */
  scheduledMb: number | null;
  mismatch: "over" | "under" | null;
}

export interface SchedulerParams {
  slowStartTasks: number;
  slowStartProbeSeconds: number;
  memoryMargin: number;
  maxLoadFactor: number;
  loadToleranceCores: number;
}

export interface AgentRequest {
  id: number;
  user: string;
  text: string;
  status: "open" | "done" | "declined";
  resolution: string | null;
  runId: number | null;
  createdAt: number;
  resolvedAt: number | null;
}

export interface AgentChange {
  id: number;
  runId: number;
  at: number;
  action: string;
  detail: unknown;
  reason: string;
}

export interface AgentRun {
  id: number;
  startedAt: number;
  finishedAt: number | null;
  /** The events that woke the agent; each has at least a `type`. */
  events: unknown[];
  summary: string | null;
  error: string | null;
  changes: AgentChange[];
}

export interface Policy {
  id: number;
  text: string;
  author: string;
  createdAt: number;
}

export interface JoinInfo {
  publicKey: string;
  sshUser: string;
  command: string;
}
