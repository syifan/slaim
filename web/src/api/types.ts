/**
 * The shapes of the REST API's JSON, as the website uses them. They mirror
 * the server's types (src/db.ts, src/auth.ts, src/settings.ts, src/api.ts); the server's files
 * import Node modules, so the website cannot import them directly.
 * test/web-types.test.ts fails the type check if the two drift apart.
 */

/** `queued`: in the global queue, until the policy agent puts it in a machine's queue; `pending`: in a machine's queue, until the dispatcher starts it there. */
export type TaskState = "queued" | "pending" | "running" | "succeeded" | "failed" | "cancelled";
/** `held`: by its owner, until they start it. `queued` and `pending`: its first live tasks are, none running. */
export type JobState = "idle" | "held" | "queued" | "pending" | "running" | "succeeded" | "failed" | "cancelled";
export type MachineStatus = "unprobed" | "ready" | "unreachable" | "error";

export interface Info {
  devMode: boolean;
  agentEnabled: boolean;
}

export interface User {
  login: string;
  isAdmin: boolean;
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
  /** Where slaim keeps its files on the machine, relative to the SSH user's home. */
  workDir: string;
  labels: string[];
  capCores: number | null;
  capMemoryMb: number | null;
  capGpus: number | null;
  status: MachineStatus;
  /** By an admin: it starts nothing from its queue. */
  draining: boolean;
  /** What the admins say about it, in their words; may be empty. */
  note: string;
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
  /** Its pending tasks, which the policy agent put there: how many, the cores they declare together, and since when the one that has waited longest waits. Null if there are none. */
  queue: { tasks: number; cores: number; since: number } | null;
}

/** What a task declares. */
export interface Resources {
  cores: number;
  memoryMb: number;
  gpus: number;
  diskMb: number;
}

/** The least and the most that any of some tasks declares, of each resource by itself. */
export interface ResourceRange {
  min: Resources;
  max: Resources;
}

export interface Job {
  id: number;
  user: string;
  name: string;
  /** Its conversation with the policy agent, which its intent opens. */
  sessionId: number;
  os: string | null;
  arch: string | null;
  labels: string[];
  /** By its owner, until they start it: its tasks are queued, and may not be put in a machine's queue. */
  held: boolean;
  /** The job as a whole was cancelled. Its state is also `cancelled` if each of its tasks was. */
  cancelled: boolean;
  /** Tasks may be added: it was submitted as open, and neither closed nor cancelled since. */
  acceptsTasks: boolean;
  /** For its tasks that do not say otherwise, also those added later. */
  defaultResources: Partial<Resources>;
  /** The same for a task's `estimateMinutes`. */
  defaultEstimateMinutes: number | null;
  /** When the job last began to have pending tasks, or last had one started if that is later. */
  waitingSince: number;
  longWaitNotifiedAt: number | null;
  createdAt: number;
  state: JobState;
  taskCounts: Partial<Record<TaskState, number>>;
  /** Null for a job without tasks. */
  taskResources: ResourceRange | null;
  /** Held by the job's running tasks. */
  coresInUse: number;
  /** Where its pending tasks are: how many in each machine's queue, the most first. */
  pendingOn: { machine: string; tasks: number }[];
  /** What its owner said about it first, usually when submitting it: its session's `text`. */
  intent: string;
  /** In its session, the intent among them. */
  messages: number;
  /** The last of them is a question of the policy agent, and its owner can still answer. */
  awaitingReply: boolean;
}

/** A task, with the resources it declares. */
export interface Task extends Resources {
  id: number;
  jobId: number;
  idx: number;
  command: string;
  env: Record<string, string>;
  /** How long it takes, as its owner expects; null if they did not say. It limits nothing. */
  estimateMinutes: number | null;
  /** Names the program: tasks that differ only in argument values share it. */
  fingerprint: string;
  /** Names the exact command and environment. */
  commandKey: string;
  state: TaskState;
  /** Of a pending task the machine in whose queue it is; of a running or finished one, where it ran last. */
  machine: string | null;
  /** Of a pending task: its place in the machine's queue, the lowest first; a running one keeps the place it had. */
  queuePos: number | null;
  /** Of a pending task: when it was put in the machine's queue. */
  enqueuedAt: number | null;
  attempt: number;
  exitCode: number | null;
  peakMemoryMb: number | null;
  placedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** The last bytes of the task's stderr, read when it exited; null before that. */
  stderrTail: string | null;
  /** The last non-empty line of `stderrTail`: failures with the same exit code and line are grouped. */
  errorLine: string | null;
  /** Of a failed task: its failure group's key. */
  failureKey: string | null;
}

/** The groups the job list offers as filters, with how many jobs each holds. */
export type JobCounts = Record<"unfinished" | "running" | "pending" | "queued" | "idle" | "held" | "failures" | "finished", number>;

/** Failed tasks of a job that exited the same way. */
export interface FailureGroup {
  /** Names the group in a task filter (`failure=`), without its line. */
  key: string;
  exitCode: number | null;
  errorLine: string | null;
  tasks: number;
  lastAt: number;
}

/** How a job is getting on: `GET /api/jobs/<id>/summary`. */
export interface JobProgress {
  counts: Partial<Record<TaskState, number>>;
  bucketMs: number;
  finished: { at: number; succeeded: number; failed: number }[];
  /** Time left at the rate of the last hour; null if nothing finished in it. */
  etaMs: number | null;
  failureGroups: FailureGroup[];
  /** The groups past those listed, and their failed tasks. */
  otherFailures: { groups: number; tasks: number };
  machines: { machine: string; running: number; failed: number }[];
  otherMachines: { machines: number; running: number; failed: number };
}

/** What a user has in the cluster now. `waiting` are queued and pending tasks, not those of held jobs. */
export interface UserUsage {
  user: string;
  cores: number;
  gpus: number;
  running: number;
  waiting: number;
  jobs: number;
}

/** The cluster's use at one time: `GET /api/cluster/history`. */
export interface UsageSample {
  at: number;
  running: number;
  waiting: number;
  /** Cores in use, by user. */
  cores: Record<string, number>;
}

/** A machine's use: what slaim has booked on it, and what the whole machine measured, other processes included. */
export interface MachineUse {
  usedCores: number;
  scheduledMemoryMb: number;
  /** Null, as is the next one, if there was no current measurement. */
  load1: number | null;
  memoryInUseMb: number | null;
}

/**
 * Machines' use every few minutes: `GET /api/machines/history`. The times,
 * and for each machine by name a list per value, in the order of the times;
 * null where there is none.
 */
export interface MachineHistory {
  at: number[];
  machines: Record<string, { [K in keyof MachineUse]: (number | null)[] }>;
}

export interface AttentionMachine {
  name: string;
  /** `unprobed`: its probe has failed. */
  status: "unreachable" | "error" | "unprobed";
  error: string | null;
  lastSeen: number | null;
}

/** A job with failed tasks lately. */
export interface FailingJob {
  jobId: number;
  user: string;
  name: string;
  intent: string;
  failed: number;
  lastAt: number;
}

/** A job that was reported for waiting long in machines' queues, and still waits there with nothing running. */
export interface WaitingJob {
  jobId: number;
  user: string;
  name: string;
  intent: string;
  /** Of its pending tasks. */
  taskResources: ResourceRange;
  waiting: number;
  /** When it began to have pending tasks, or when one was last started if that is later. */
  since: number;
}

/** Something on the Cluster page's list of what needs attention. */
export type Attention =
  | { kind: "machines"; machines: AttentionMachine[] }
  | ({ kind: "failures" } & FailingJob)
  | ({ kind: "waiting" } & WaitingJob)
  | ({ kind: "agent" } & AgentChange);

/** `GET /api/cluster/summary`. */
export interface ClusterSummary {
  cores: { capacity: number; used: number };
  memoryMb: { capacity: number; scheduled: number };
  gpus: { capacity: number; used: number };
  machines: { total: number; ready: number; draining: number; down: number };
  /** `pending`: in machines' queues; `queued`: in the global queue, of jobs their owners do not hold. */
  tasks: { running: number; pending: number; queued: number };
  users: UserUsage[];
  attention: Attention[];
}

/** A job input or a task output file. */
export interface FileEntry {
  path: string;
  size: number;
}

export interface MemoryGroup {
  jobId: number;
  user: string;
  fingerprint: string;
  declaredMb: number;
  observedPeakMb: number;
  /** Tasks with a measured peak. */
  tasks: number;
  /** Tasks of the group that are queued, pending or running. */
  liveTasks: number;
  /** What the scheduler books now for such a task whose arguments have not been measured; null if none is left to run. */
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

export type SessionStatus = "open" | "done" | "declined" | "lasting" | "ended" | "withdrawn";

/** A conversation with the policy agent: every job's, and standalone ones that users start to ask for something. */
export interface Session {
  id: number;
  /** Who started it; of a job's, the job's owner. */
  user: string;
  /** The job it belongs to; null for a standalone one. */
  jobId: number | null;
  /** That job's name, which may be empty; null for a standalone one. */
  jobName: string | null;
  /** What a standalone one was started with, or the intent its job was submitted with; empty if the job had none, as a later message never becomes it. */
  text: string;
  /** Of a standalone one; null for a job's. `lasting`: in force, until it is `ended` or `withdrawn`. */
  status: SessionStatus | null;
  /** The agent's answer to a standalone one. */
  resolution: string | null;
  /** The run that answered it. */
  runId: number | null;
  createdAt: number;
  resolvedAt: number | null;
  /** When a lasting one ends by itself; null if it does not. */
  endsAt: number | null;
  endedAt: number | null;
  endReason: string | null;
  /** All of them, the first among them. */
  messages: number;
  /** The last of them is a question of the policy agent, and its user can still answer. */
  awaitingReply: boolean;
}

/** Something said in a session, also its first words. */
export interface Message {
  id: number;
  sessionId: number;
  /** Null: the policy agent. */
  author: string | null;
  /** The name of the API token it was sent with; null if it was written on the website, or by the agent. */
  token: string | null;
  text: string;
  /** The agent waits for a reply. */
  question: boolean;
  /** The run in which the agent wrote it. */
  runId: number | null;
  at: number;
}

export type Weekday = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

/** When a wake-up repeats: at a time of day on the head's clocks, on some weekdays. */
export interface Repeat {
  /** "HH:MM" on a 24-hour clock. */
  at: string;
  /** Null for every day. */
  days: Weekday[] | null;
}

/** A time at which the agent wants to be woken. */
export interface Wakeup {
  id: number;
  /** Of a repeating one, the next time it is due. */
  at: number;
  /** Null: once. */
  repeat: Repeat | null;
  /** What for, in the agent's words to itself. */
  note: string;
  reason: string;
  /** `fired`: one that is due once, when it was. A repeating one stays pending until it is cancelled. */
  status: "pending" | "fired" | "cancelled";
  runId: number;
  createdAt: number;
}

export interface AgentChange {
  id: number;
  runId: number;
  at: number;
  action: string;
  detail: unknown;
  reason: string;
}

/** What wakes the agent. */
export type PolicyEvent =
  | { type: "session_started"; sessionId: number; messageId: number; user: string; text: string }
  | { type: "job_submitted"; jobId: number; sessionId: number; messageId?: number; user: string; intent: string }
  | { type: "global_note_changed" }
  | { type: "job_started"; jobId: number; tasks: number }
  | { type: "tasks_queued"; jobId: number; tasks: number }
  | { type: "tasks_finished"; jobId: number; machine: string | null; succeeded: number; failed: number; cancelled: number }
  | { type: "tasks_lost"; jobId: number; machine: string; tasks: number }
  | { type: "tasks_returned"; jobId: number; machine: string; tasks: number }
  | { type: "machine_changed"; machine: string; status: string }
  | { type: "queue_empty"; machine: string }
  | { type: "job_waiting_long"; jobId: number }
  | { type: "session_ended"; sessionId: number; user: string }
  | { type: "message_posted"; messageId: number; user: string; sessionId: number; jobId?: number }
  | { type: "machine_note_changed"; machine: string }
  | { type: "wakeup_due"; wakeupId: number; at: number; note: string };

/** One attempt of the agent at the events that waited for it, as listed. */
export interface AgentRun {
  id: number;
  startedAt: number;
  finishedAt: number | null;
  /** 1, or one more than the attempts that have failed since the last run that succeeded. */
  attempt: number;
  provider: string;
  model: string;
  events: PolicyEvent[];
  summary: string | null;
  error: string | null;
  /** Of all its steps; null if the provider told none. */
  inputTokens: number | null;
  outputTokens: number | null;
  changes: AgentChange[];
}

export interface AgentToolCall {
  tool: string;
  input: unknown;
  output?: unknown;
  /** In place of an output: the tool could not be called like this, or it failed. */
  error?: string;
}

/** One answer of the model within a run, with the results of the tools it called. */
export interface AgentStep {
  step: number;
  /** When it ended. */
  at: number;
  /** What the provider told of the model's reasoning; null if nothing. */
  reasoning: string | null;
  text: string;
  toolCalls: AgentToolCall[];
  inputTokens: number | null;
  outputTokens: number | null;
}

/** `GET /api/agent/runs/:id`: everything that is on record about a run. */
export interface AgentRunDetail extends AgentRun {
  instructions: string;
  prompt: string;
  steps: AgentStep[];
}

/** `GET /api/agent/status`. */
export interface AgentStatus {
  enabled: boolean;
  /** Set from the first failed attempt until a run succeeds. */
  failing: {
    since: number;
    attempts: number;
    error: string;
    /** Null while an attempt is under way. */
    nextAttemptAt: number | null;
  } | null;
}

/** What an admin needs to add a machine; `sshUser` and `workDir` are the defaults a new machine gets. */
export interface JoinInfo {
  publicKey: string;
  sshUser: string;
  workDir: string;
  /** Prepares a machine and has it ask to join. */
  command: string;
  /** Only prepares it, for an admin to register. */
  accountCommand: string;
}

/** A machine that asks to join, as an admin sees it. */
export interface JoinRequest {
  name: string;
  /** `host:port`. */
  address: string;
  fingerprint: string;
  state: "waiting" | "checking" | "joined" | "failed" | "refused";
  /** How it ended, in a sentence; null until then. */
  outcome: string | null;
  /** Why it failed; null unless it did. */
  reason: string | null;
  /** A machine of this name is registered at this address: to approve means to trust this host key in place of the known one. */
  registered: boolean;
  /** Why it cannot be approved as things are, or null. */
  conflict: string | null;
}

/** One of the policy agent's models. */
export interface AgentModel {
  id: number;
  /** `chatgpt`: OpenAI's API, paid from the subscription of a ChatGPT account, without a key. */
  provider: "openai" | "anthropic" | "chatgpt";
  model?: string | undefined;
  baseURL?: string | undefined;
  /** The ID of its ChatGPT account, if it is on a subscription. */
  account?: string | undefined;
  /** The API key is write-only: the server says only how it ends. Null for a ChatGPT subscription, which has none; the others always have one. */
  apiKeyHint: string | null;
}

/** A ChatGPT account whose subscription can pay for the policy agent. */
export interface ChatGPTAccount {
  id: string;
  /** `none`: signed out, and known from before. `expired`: OpenAI ended the session, and somebody must sign in again. */
  state: "none" | "connected" | "expired";
  email: string | null;
  since: number | null;
  /** Set while the subscription is left alone, as OpenAI has said that it cannot be used; `restReason` is a sentence that says why. */
  restsUntil: number | null;
  restReason: string | null;
}

/** A sign-in to ChatGPT that this admin has begun: OpenAI's page, and the ID of the account if slaim knows it. */
export interface ChatGPTSignIn {
  url: string;
  account: string | null;
}

/** The settings admins edit in the Admin console, as `GET /api/admin/settings` returns them. */
export interface Settings {
  ssh: {
    /** Service account of newly added machines; also what the join script creates. */
    user: string;
    /** Work directory of newly added machines. */
    workDir: string;
    extraArgs: string[];
  };
  monitor: {
    pollIntervalSeconds: number;
    unreachableAfterPolls: number;
    longWaitMinutes: number;
    reprobeMinutes: number;
  };
  agent: { maxSteps: number; wakeMinutes: number };
  /** In the order the agent tries them in. */
  agentModels: AgentModel[];
  /** The accounts are those of the models on a subscription, and those that were signed out. */
  chatgpt: { accounts: ChatGPTAccount[]; signIn: ChatGPTSignIn | null };
}

/** One change an admin made to a setting; a secret value is masked. */
export interface AuditEntry {
  id: number;
  at: number;
  user: string;
  key: string;
  oldValue: string;
  newValue: string;
}
