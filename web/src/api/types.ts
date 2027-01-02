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

export interface SlurmCluster {
  registration: string;
  name: string;
  host: string;
  port: number | null;
  workDir: string;
  jumpHost: { user: string; host: string; port: number | null } | null;
  transfer: { host: string; port: number | null } | null;
  transferLimit: number;
}

/** A machine as `GET /api/machines` returns it: the registration plus capacity and current use. */
export interface Machine {
  /** The shared configuration of this partition, absent for standalone or ungrouped registrations. */
  cluster?: string;
  id: number;
  name: string;
  host: string;
  port: number | null;
  /** Null for a partition, where each user has an account of their own. */
  sshUser: string | null;
  /** Null for a machine on which slaim runs the tasks itself. Of a partition, `host` and `port` are the login node's, and what follows from `os` on is said of its nodes. */
  slurm: Partition | null;
  /** Where slaim keeps its files on the machine, relative to the home of the account it uses. That of a partition may also be an absolute path, with `{user}` for the account's username. */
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
  /** What is booked for them as the policy agent decided, or what a task uses if that is more. */
  scheduledMemoryMb: number;
  usedGpus: number;
  /** Its pending tasks, which the policy agent put there: how many, the cores they declare together, and since when the one that has waited longest waits. Null if there are none. */
  queue: { tasks: number; cores: number; since: number } | null;
  /** Null for a machine that is no partition of a Slurm cluster. */
  inSlurm: InSlurm | null;
}

/** Of a machine that is one partition of a Slurm cluster: how jobs are given to it, as an admin entered it. */
export interface Partition {
  /** Its name in Slurm. */
  partition: string;
  /** The login on another machine through which the head gets to the login node; null if it needs none. */
  jumpHost: { user: string; host: string; port: number | null } | null;
  /** A line of shell that makes Slurm's commands available; null if none is needed. */
  setup: string | null;
  /** Further arguments for `sbatch`; null for none. */
  sbatchArgs: string | null;
  /** What Slurm last said of it; null until it was first asked. */
  size: {
    nodes: number;
    /** The idle cores of nodes that take jobs now. Null if Slurm did not say, as are the next two. */
    freeCores: number | null;
    /**
     * When Slurm expected at the last probe to start a new small task that asks
     * for an hour, and one that asks for the longest time. That is usually too
     * late: Slurm takes others' tasks to run for as long as they may.
     */
    hourStartsAt: number | null;
    longestStartsAt: number | null;
    /** The nodes that no other surpasses in both, those with most cores first: a job must fit one of them. */
    largestNodes: { cores: number; memoryMb: number }[];
    /** The longest that a job may run; null: as long as it takes. */
    maxMinutes: number | null;
  } | null;
}

/** What there is to show of a partition besides. */
export interface InSlurm {
  /** Of its running tasks and the cores they hold, those that wait in Slurm. */
  waitingTasks: number;
  waitingCores: number;
  /** How many users have connected an account there, and with how many of these tasks can start. */
  accounts: { connected: number; working: number };
}

/** `GET /api/slurm`: a user's own accounts on the clusters of which partitions are registered. */
export interface SlurmView {
  /** What the user adds to ~/.ssh/authorized_keys in these accounts; null until they connect the first. */
  publicKey: string | null;
  /** By cluster name, formerly the address of the login node. */
  clusters: {
    address: string;
    registration?: string;
    login?: string;
    transfer?: string | null;
    /** Null if no account is connected. */
    username: string | null;
    /** The Slurm account that their jobs are charged to; null: as the cluster has it. */
    account: string | null;
    /** `machine`: its name in slaim. `works`: the user's tasks can start there; if not, `error` says why, or there was no check yet. */
    partitions: { machine: string; partition: string; works: boolean; error: string | null; checkedAt: number | null }[];
  }[];
}

/** `GET /api/sources`: a service from which slaim fetches work for the user. */
export interface TaskSource {
  id: number;
  name: string;
  url: string;
  /** The end of the token, which is never given out. */
  tokenHint: string;
  /** Nothing new is taken from it. */
  paused: boolean;
  /** When it last answered a call as it should; null: never. */
  contactAt: number | null;
  /** Why the last call of a kind failed, for those that did. */
  errors: { claim?: string; renew?: string; report?: string };
  createdAt: number;
  /** Its runs that are not settled: they wait for a machine, their files being fetched among them; run; or have ended, and the source is still to be told. */
  runs: { waiting: number; running: number; ended: number };
}

/** `GET /api/notifications`: where the user is told what happens, outside the website. */
export interface Notifications {
  webhook: {
    url: string;
    /** When it last took something; null: never. */
    deliveredAt: number | null;
    /** Why the last attempt failed; null: it did not. */
    error: string | null;
    /** How much it is still to be told. */
    waiting: number;
  } | null;
  /** Null: no admin has set up a mail server. `asked`: an address that the user has yet to confirm. */
  mail: { address: string | null; asked: string | null; error: string | null } | null;
}

/** An account that a user has connected, on one partition, as admins see it. */
export interface SlurmAccess {
  user: string;
  address: string;
  username: string;
  account: string | null;
  /** Why the user's tasks may not start there. */
  error: string | null;
  /** Null: not looked at yet, so they may not start there either. */
  checkedAt: number | null;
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
  /** The same for each name in a task's `inputs`. */
  defaultInputs: Record<string, string>;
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
  /** How many of its running tasks wait in Slurm (see `Task.waitsInSlurm`). */
  waitingInSlurm: number;
  /** Where its pending tasks are: how many in each machine's queue, the most first. */
  pendingOn: { machine: string; tasks: number }[];
  /** What its owner said about it first, usually when submitting it: its session's `text`. */
  intent: string;
  /** In its session, the intent among them. */
  messages: number;
  /** The last of them is a question of the policy agent, and its owner can still answer. */
  awaitingReply: boolean;
  /** The name of the task source that its tasks come from; null for a job that was submitted. */
  source: string | null;
}

/** A task, with the resources it declares. */
export interface Task extends Resources {
  id: number;
  jobId: number;
  idx: number;
  command: string;
  env: Record<string, string>;
  /** How long it takes, as its owner expects; null if they did not say. On a partition of a Slurm cluster it may run for three times as long, unless the policy agent decides otherwise (`askMinutes`); elsewhere it limits nothing. */
  estimateMinutes: number | null;
  /**
   * The files that slaim puts in its directory before it starts: by their
   * names there, their paths among the job's uploads, in which `{os}` and
   * `{arch}` stand for the machine's.
   */
  inputs: Record<string, string>;
  /** Names the program: tasks that differ only in argument values share it. */
  fingerprint: string;
  /** Names the exact command, environment and inputs. */
  commandKey: string;
  state: TaskState;
  /** Of a pending task the machine in whose queue it is; of a running or finished one, where it ran last. */
  machine: string | null;
  /** On a partition of a Slurm cluster: the node on which it runs or ran, once that is known. */
  node: string | null;
  /** It is `running` as slaim's dispatcher has handed it to Slurm, or is about to, but Slurm has not been seen to start it. */
  waitsInSlurm: boolean;
  /** Why it waits there, in Slurm's words, e.g. "Priority"; null if Slurm has not said, or if it does not wait there. */
  slurmReason: string | null;
  /** When Slurm expects to start it, usually too late; null as above. */
  slurmStartsAt: number | null;
  /** Of a pending task: its place in the machine's queue, the lowest first; a running one keeps the place it had. */
  queuePos: number | null;
  /** Of a pending task: when it was put in the machine's queue. */
  enqueuedAt: number | null;
  attempt: number;
  /** The random end of the name of this attempt's directory on the machine, `<id>-<attempt>-<runTag>`. Null until the attempt begins; also in one that began before there were tags, whose directory is `<id>-<attempt>`. */
  runTag: string | null;
  /** Null until it exited; also in a task that failed without having run, as an input file was missing. */
  exitCode: number | null;
  peakMemoryMb: number | null;
  placedAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  /** The end of the task's stderr, read when it exited: of a failed one up to 3 KB, or all of it if that is no more than 4 KB; of others, and of those that failed before more was kept, up to 500 bytes. Null before it exited, and if it wrote none. */
  stderrTail: string | null;
  /** This and the next three only of a failed task, else null: the first 1 KB of a stderr of more than 4 KB. */
  stderrHead: string | null;
  /** How much it wrote to stderr; null also if it failed before this was recorded. */
  stderrBytes: number | null;
  /** The last 1 KB of its stdout, and how much it wrote there. */
  stdoutTail: string | null;
  stdoutBytes: number | null;
  /** The last non-empty line of `stderrTail`, or why the task failed without having run: failures with the same exit code and a line that is alike are grouped. */
  errorLine: string | null;
  /** Of a failed task: its failure group's key. */
  failureKey: string | null;
  /** Memory set aside for it on its machine, as the policy agent decided; null while it is queued, and in tasks that finished before this was recorded. */
  bookedMemoryMb: number | null;
  /** On a partition of a Slurm cluster: for how many minutes Slurm is asked to let it run, if the policy agent decided that; null if not, and while it is queued. */
  askMinutes: number | null;
}

/** Why a task's state changed. */
export type TaskEventReason =
  | "submitted" | "enqueued" | "dequeued" | "machine_removed" | "too_large" | "access_lost" | "started" | "handed_to_slurm" | "start_not_sent"
  | "start_failed" | "low_memory" | "machine_lost" | "process_gone" | "time_limit" | "memory_limit" | "exited" | "input_missing" | "cancelled";

/** One change of a task's state, with what was known then. What does not apply or was not known is null. */
export interface TaskEvent {
  id: number;
  taskId: number;
  jobId: number;
  /** The attempt it is about: of one that ended, that one. */
  attempt: number;
  at: number;
  /** The state it entered. */
  state: TaskState;
  reason: TaskEventReason;
  machine: string | null;
  /** The run in which the policy agent did it, and why, in its words. */
  runId: number | null;
  agentReason: string | null;
  bookedMemoryMb: number | null;
  /** What it used at that moment, if it was stopped for memory. */
  memoryMb: number | null;
  /** The most it was seen to use in this attempt. */
  peakMemoryMb: number | null;
  /** The machine's, as last measured: this and the next one if the task began or ceased to run. */
  freeMemoryMb: number | null;
  /** slaim's on that machine, itself among them. */
  runningTasks: number | null;
  ranMs: number | null;
  exitCode: number | null;
  /** On a partition of a Slurm cluster: the node on which it runs or ran, once that is known. */
  node: string | null;
  /** When it was handed to Slurm, and again when Slurm started it: the time that was asked for (null also for no limit), and how long a task like it was expected to wait there. */
  askedMinutes: number | null;
  expectedWaitMs: number | null;
  /** When Slurm started it: how long it did wait. */
  waitedMs: number | null;
}

/** The groups the job list offers as filters, with how many jobs each holds. */
export type JobCounts = Record<"unfinished" | "running" | "pending" | "queued" | "idle" | "held" | "failures" | "finished", number>;

/** Failed tasks of a job that exited the same way, or did not run for the same reason. */
export interface FailureGroup {
  /** Names the group in a task filter (`failure=`), without its line. */
  key: string;
  /** Null if they did not run. */
  exitCode: number | null;
  /** That of one of them: the others' may have other numbers and paths. */
  errorLine: string | null;
  tasks: number;
  lastAt: number;
}

/** How a job is getting on: `GET /api/jobs/<id>/summary`. */
export interface JobProgress {
  counts: Partial<Record<TaskState, number>>;
  /** How many of the running ones wait in Slurm (see `Task.waitsInSlurm`). */
  waitingInSlurm: number;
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
  /** Null for a machine that is no partition. */
  partition: PartitionUse | null;
}

/** What there is to say of a partition's use at one time, besides. */
export interface PartitionUse {
  /** How many of `usedCores` belong to tasks that wait in Slurm. */
  waitingCores: number;
  /** Of the whole partition all but the free ones (see `Partition.size`), whoever has them; null if Slurm has not said for a while. */
  takenCores: number | null;
}

type Series<T> = { [K in keyof T]: (number | null)[] };

/**
 * Machines' use every few minutes: `GET /api/machines/history`. The times,
 * and for each machine by name a list per value, in the order of the times;
 * null where there is none.
 */
export interface MachineHistory {
  at: number[];
  machines: Record<string, Series<Omit<MachineUse, "partition">> & { partition?: Series<PartitionUse> }>;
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
  /** `waitingInSlurm`: of the running ones, those that Slurm has not started yet. `pending`: in machines' queues; `queued`: in the global queue, of jobs their owners do not hold. */
  tasks: { running: number; waitingInSlurm: number; pending: number; queued: number };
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
  /** Empty if the job has no name. */
  jobName: string;
  user: string;
  fingerprint: string;
  declaredMb: number;
  observedPeakMb: number;
  /** Tasks with a measured peak; one too short to be sampled has none. */
  tasks: number;
  /** Tasks of the group that are queued, pending or running. */
  liveTasks: number;
  /** The most that is booked for any of them; null if none is in a machine's queue or runs. */
  scheduledMb: number | null;
  mismatch: "over" | "under" | null;
}

export interface SchedulerParams {
  memoryReserve: number;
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
  /** The agent says that somebody has to do something, e.g. on a machine. */
  needsAction: boolean;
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
  | { type: "tasks_briefed"; jobId: number; tasks: number }
  | { type: "tasks_finished"; jobId: number; machine: string | null; succeeded: number; failed: number; cancelled: number }
  | { type: "tasks_lost"; jobId: number; machine: string; tasks: number }
  | { type: "tasks_returned"; jobId: number; machine: string; tasks: number }
  | { type: "tasks_stopped"; jobId: number; machine: string; tasks: number }
  | { type: "tasks_too_large"; jobId: number; machine: string; tasks: number }
  | { type: "tasks_shut_out"; jobId: number; machine: string; tasks: number }
  | { type: "account_works"; user: string; machine: string }
  | { type: "machine_changed"; machine: string; status: string }
  | { type: "machine_limits_changed"; machine: string }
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
  /** Of all its steps, as are the next three; null if the provider told none. */
  inputTokens: number | null;
  /** The part of the input that was read from the provider's cache; null also for steps from before this was recorded. */
  cachedInputTokens: number | null;
  /** The part of the input that was written to the cache. */
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  /** What the tokens cost at the API's prices of then, in US dollars; null unless it is known of every step. A ChatGPT subscription is not charged for each run. */
  costUsd: number | null;
  changes: AgentChange[];
  /** The job whose waiting tasks it wrote a briefing on; null if it was a run of the policy agent itself. */
  briefs: number | null;
}

/** Waiting tasks that a job's briefings take for one kind, or that have none yet (`kind` null). */
export interface WaitingKind {
  kind: string | null;
  tasks: number;
  /** How many of them came back after an attempt or from a machine's queue, by why they did last. */
  cameBack: Record<string, number>;
  /** What they are estimated to need, in MB, as far as that is known; null if it is of none. */
  memoryMb: { lowest: number; median: number; highest: number } | null;
  /** Of how many it is not known. */
  withoutEstimate: number;
}

/** `GET /api/jobs/:id/briefing`. */
export interface JobBriefing {
  /** What the briefings on the job's waiting tasks say: how many there are, the run and the time of the last, and the notes of the latest 20, the same only once. Null if there is none. */
  briefing: { count: number; runId: number; at: number; notes: { kind: string; text: string }[] } | null;
  /** The job's tasks in the global queue as they are now, the largest kinds first. */
  waiting: WaitingKind[];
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
  /** As for the whole run. */
  inputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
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
  /** Writes the briefings; without it slaim chooses: see `smallModelOf` in components/AgentModels.tsx. */
  briefingModel?: string | undefined;
  baseURL?: string | undefined;
  /** In US dollars per million tokens. Without them slaim goes by OpenAI's list prices, if it knows them. */
  prices?: { input: number; cachedInput?: number | undefined; cacheWrite?: number | undefined; output: number } | undefined;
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
    slurmPollSeconds: number;
    unreachableAfterPolls: number;
    longWaitMinutes: number;
    reprobeMinutes: number;
  };
  agent: { maxSteps: number; wakeMinutes: number };
  /** The server that slaim sends mail through; without a `host` there is none. */
  mail: { host?: string | undefined; port: number; username?: string | undefined; hasPassword: boolean; from?: string | undefined };
  /** How sending went since the head started. */
  mailStatus: { sentAt: number | null; error: string | null };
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
