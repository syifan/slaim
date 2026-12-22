import { createHash } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { addCounts, COUNT_EVENTS, isCount, type PolicyEvent } from "./policy/events.ts";
import { nextDue, type Repeat } from "./recurrence.ts";
import { DEFAULT_PARAMS, type Learnt, type MemoryHistory, type ProgramMemory, type Resources, type SchedulerParams } from "./scheduler.ts";

/**
 * Raise this with a change of SCHEMA that a database made before it does not
 * get, or that the slaim from before could not work with: a database of
 * another version is refused, but for the one that FROM_BEFORE converts. A
 * new table or index alone is no such change: it is made when the database is
 * next opened, and the slaim from before leaves it alone. The version is kept
 * in the file as SQLite's `user_version`, which is 0 in those from before
 * versions were counted.
 */
export const SCHEMA_VERSION = 8;

/**
 * Makes a database of the version before this one what this one says of it; all rows of the tables stay.
 *
 * The policy agent had a main model, in the row `agent`, and one to fall back
 * to, in `agentBackup`; now it has a list. Without a main model it was off
 * whatever the other was, and it must not begin to spend by itself: the other
 * one is taken over only along with a main one that was set up.
 */
const FROM_BEFORE = `
WITH
  given AS (
    SELECT iif(key = 'agent', 1, 2) AS id, value,
      value ->> 'apiKey' IS NOT NULL AS hasKey, ifnull(value ->> 'provider', '') = 'chatgpt' AS onPlan
    FROM params WHERE key IN ('agent', 'agentBackup')
  ),
  signedIn AS (SELECT 1 FROM params WHERE key = 'chatgpt' AND value ->> 'since' IS NOT NULL)
INSERT INTO params (key, value)
  SELECT 'agentModels', json_object('lastId', 2, 'models',
    json_group_array(json_remove(json_set(value, '$.id', id), '$.maxSteps', '$.wakeMinutes') ORDER BY id))
  FROM given
  WHERE (hasKey OR onPlan)
    AND (id = 1 OR EXISTS (SELECT 1 FROM given WHERE id = 1 AND (hasKey OR (onPlan AND EXISTS (SELECT 1 FROM signedIn)))));
UPDATE params SET value = json_remove(value, '$.provider', '$.model', '$.baseURL', '$.apiKey') WHERE key = 'agent';
DELETE FROM params WHERE key = 'agentBackup';
`;

/**
 * SQLite schema and data access. Column names are camelCase so rows map
 * straight onto the TypeScript types below; times are epoch milliseconds.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  login TEXT PRIMARY KEY COLLATE NOCASE,   -- GitHub logins are case-insensitive
  isAdmin INTEGER NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL REFERENCES users(login) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- 'api' (made by the user) | 'session' (website login)
  hash TEXT NOT NULL UNIQUE,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER
);
CREATE TABLE IF NOT EXISTS machines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- never reused: tells a registration from a later one of the same name
  name TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  port INTEGER,
  sshUser TEXT NOT NULL,
  workDir TEXT NOT NULL,                    -- relative to the SSH user's home
  labels TEXT NOT NULL DEFAULT '[]',
  capCores REAL, capMemoryMb REAL, capGpus INTEGER,
  status TEXT NOT NULL DEFAULT 'unprobed',  -- 'unprobed' | 'ready' | 'unreachable' | 'error'
  draining INTEGER NOT NULL DEFAULT 0,
  reportedStatus TEXT,                      -- as the policy agent was last told of it (Store.machineChanges)
  note TEXT NOT NULL DEFAULT '',            -- what the admins say about it, in their words
  error TEXT,
  os TEXT, arch TEXT, cores INTEGER, memoryMb REAL, gpus INTEGER,
  load1 REAL, freeMemoryMb REAL, freeDiskMb REAL, measuredAt INTEGER,
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  sessionId INTEGER NOT NULL UNIQUE REFERENCES sessions(id), -- its conversation, which its intent opens
  os TEXT, arch TEXT, labels TEXT NOT NULL DEFAULT '[]',
  token TEXT NOT NULL,             -- handed to the job's tasks; grants read access to its inputs only
  held INTEGER NOT NULL DEFAULT 0, -- by its owner, until they start it
  cancelled INTEGER NOT NULL DEFAULT 0,
  acceptsTasks INTEGER NOT NULL DEFAULT 0, -- submitted as open, and neither closed nor cancelled since
  defaultResources TEXT NOT NULL,  -- JSON; what its tasks declare unless they say otherwise
  defaultEstimateMinutes REAL,     -- the same for estimateMinutes; null: none
  waitingSince INTEGER NOT NULL,   -- when it last began to have pending tasks, or last had one started if that is later
  longWaitNotifiedAt INTEGER,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_user ON jobs(user COLLATE NOCASE);
CREATE TABLE IF NOT EXISTS batches (   -- tasks added to a job after it was submitted
  jobId INTEGER NOT NULL REFERENCES jobs(id),
  batchId TEXT NOT NULL,           -- chosen by the client
  firstIndex INTEGER NOT NULL,
  count INTEGER NOT NULL,
  contentHash TEXT NOT NULL,       -- of the tasks as they were sent, to tell a retry from another batch
  createdAt INTEGER NOT NULL,
  PRIMARY KEY (jobId, batchId)
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  jobId INTEGER NOT NULL REFERENCES jobs(id),
  idx INTEGER NOT NULL,
  command TEXT NOT NULL,
  env TEXT NOT NULL DEFAULT '{}',
  cores REAL NOT NULL, memoryMb REAL NOT NULL, gpus INTEGER NOT NULL, diskMb REAL NOT NULL,
  estimateMinutes REAL,            -- how long it takes, as its owner expects; null: not said
  fingerprint TEXT NOT NULL,       -- names the program, whatever its argument values
  commandKey TEXT NOT NULL,        -- names the exact command and environment
  state TEXT NOT NULL DEFAULT 'queued', -- see TaskState
  machine TEXT,                    -- pending: in whose queue; running and finished: where it ran last
  queuePos INTEGER,                -- pending: its place in the machine's queue, the lowest first, its own (queue_ends); running: the place it had, until the start is sent
  enqueuedAt INTEGER,              -- pending: since when
  attempt INTEGER NOT NULL DEFAULT 0,
  exitCode INTEGER,
  peakMemoryMb REAL,
  placedAt INTEGER,                -- the dispatcher began to start it
  startedAt INTEGER,               -- the worker confirmed the start
  finishedAt INTEGER,
  stderrTail TEXT,                 -- text decoded from the end of stderr, read when the task exited
  errorLine TEXT,                  -- the last line of that
  failureKey TEXT                  -- of a failed task: names its group, by exit code and that line
);
-- Holds all that is read of each task to sum up a job (Store.tasksByState) or
-- to learn a program's memory use in it (Store.programMemory).
CREATE INDEX IF NOT EXISTS tasks_job_state ON tasks(jobId, state, fingerprint, memoryMb, peakMemoryMb, cores, gpus, diskMb);
CREATE INDEX IF NOT EXISTS tasks_job_finished ON tasks(jobId, finishedAt);
CREATE INDEX IF NOT EXISTS tasks_state_finished ON tasks(state, finishedAt);
CREATE INDEX IF NOT EXISTS tasks_machine_state ON tasks(machine, state);
-- The global queue of each job, in submission order (Store.enqueue), and each machine's queue in its order.
CREATE INDEX IF NOT EXISTS tasks_queued ON tasks(jobId, idx) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS tasks_pending ON tasks(machine, queuePos, jobId, cores, enqueuedAt) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS tasks_fingerprint ON tasks(fingerprint, finishedAt);
-- The peaks of exact commands that ran to the end (Store.commandPeaks).
CREATE INDEX IF NOT EXISTS tasks_completed_command ON tasks(commandKey, finishedAt, jobId, state, peakMemoryMb)
  WHERE state = 'succeeded' AND peakMemoryMb > 0;
-- How long they took, also those too short for a peak (Store.expected); apart from the above, so that looking for a peak need not pass over many without one.
CREATE INDEX IF NOT EXISTS tasks_succeeded_command ON tasks(commandKey, finishedAt, startedAt) WHERE state = 'succeeded';
CREATE TABLE IF NOT EXISTS queue_ends (  -- the lowest and highest positions handed out so far in each machine's queue: new ones go beyond, so none is handed out twice
  machine TEXT PRIMARY KEY,
  first INTEGER NOT NULL DEFAULT 1,
  last INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pending_kills (
  machine TEXT NOT NULL,
  runDir TEXT NOT NULL,
  PRIMARY KEY (machine, runDir)
);
CREATE TABLE IF NOT EXISTS sessions (    -- conversations with the policy agent: each job's (jobs.sessionId), and those users start on their own
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL,                    -- who started it; of a job's, the job's owner
  -- Only of one started on its own; all null in a job's, which goes on while its job is unfinished.
  -- 'open' | 'done' | 'declined' | 'lasting' (in force) | 'ended' (was in force) | 'withdrawn'
  status TEXT,
  resolution TEXT,                       -- the agent's answer
  runId INTEGER,                         -- the run that answered it
  resolvedAt INTEGER,
  endsAt INTEGER,                        -- of a lasting one; null: until someone ends it
  endedAt INTEGER,
  endReason TEXT,
  openingId INTEGER,                     -- its first words, which its user wrote with it: what it was started with, or the job's intent; null for a job without one
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (    -- all that is said in a session, from its first words: what it was started with, or the job's intent
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sessionId INTEGER NOT NULL REFERENCES sessions(id),
  author TEXT,                           -- null: the policy agent
  token TEXT,                            -- the name of the API token it was sent with; null: on the website, or by the agent
  text TEXT NOT NULL,
  question INTEGER NOT NULL DEFAULT 0,   -- the agent waits for a reply
  runId INTEGER REFERENCES agent_runs(id), -- in which the agent wrote it
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_session ON messages(sessionId, id);
CREATE TABLE IF NOT EXISTS wakeups (     -- what the policy agent wants to be woken for
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,                   -- of a repeating one, the next time it is due
  repeat TEXT,                           -- JSON (recurrence.ts Repeat); null: once
  note TEXT NOT NULL,                    -- to itself
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- 'pending' | 'fired' (once) | 'cancelled'
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS params (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_log (     -- changes admins made to settings
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  user TEXT NOT NULL,
  key TEXT NOT NULL,
  oldValue TEXT NOT NULL,
  newValue TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_runs (     -- one row per attempt; kept for good, as a record of what the agent saw and did
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  startedAt INTEGER NOT NULL,
  finishedAt INTEGER,
  attempt INTEGER NOT NULL,                 -- 1, or one more than the failed attempts since the last run that succeeded
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  instructions TEXT NOT NULL,               -- with the prompt, exactly what the model was given
  prompt TEXT NOT NULL,
  summary TEXT,
  error TEXT                                -- null once finished: the run succeeded
);
CREATE TABLE IF NOT EXISTS agent_steps (    -- the model's answers in a run, each written as soon as its tools have run
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  step INTEGER NOT NULL,                    -- from 1
  at INTEGER NOT NULL,
  reasoning TEXT,                           -- null if the provider returned none
  text TEXT NOT NULL,
  toolCalls TEXT NOT NULL,                  -- JSON: [{tool, input, output} or {tool, input, error}]
  inputTokens INTEGER,
  outputTokens INTEGER,
  PRIMARY KEY (runId, step)
);
CREATE TABLE IF NOT EXISTS agent_events (   -- what wakes the agent
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,                      -- JSON, see policy/events.ts
  runId INTEGER REFERENCES agent_runs(id)   -- the run that handled it; null while it waits for one to succeed
);
CREATE INDEX IF NOT EXISTS agent_events_pending ON agent_events(id) WHERE runId IS NULL;
CREATE INDEX IF NOT EXISTS agent_events_job ON agent_events(json_extract(event, '$.jobId'));
CREATE INDEX IF NOT EXISTS agent_events_session ON agent_events(json_extract(event, '$.sessionId'));
CREATE TABLE IF NOT EXISTS agent_run_events ( -- the events each run was given, whether or not it succeeded
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  eventId INTEGER NOT NULL REFERENCES agent_events(id),
  PRIMARY KEY (runId, eventId)
);
CREATE INDEX IF NOT EXISTS agent_run_events_event ON agent_run_events(eventId);
CREATE TABLE IF NOT EXISTS agent_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_log_at ON agent_log(at);
CREATE INDEX IF NOT EXISTS agent_log_run ON agent_log(runId);
CREATE INDEX IF NOT EXISTS agent_log_job ON agent_log(json_extract(detail, '$.jobId'));
CREATE TABLE IF NOT EXISTS usage_samples (  -- the cluster's use every few minutes, for the history chart
  at INTEGER PRIMARY KEY,
  running INTEGER NOT NULL,
  waiting INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage_by_user (
  at INTEGER NOT NULL REFERENCES usage_samples(at) ON DELETE CASCADE,
  user TEXT NOT NULL,
  cores REAL NOT NULL,
  running INTEGER NOT NULL,
  waiting INTEGER NOT NULL,
  PRIMARY KEY (at, user)
);
CREATE TABLE IF NOT EXISTS machine_samples ( -- each machine's use at the same times
  at INTEGER NOT NULL REFERENCES usage_samples(at) ON DELETE CASCADE,
  machineId INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  usedCores REAL NOT NULL,         -- what its running tasks hold
  scheduledMemoryMb REAL NOT NULL, -- what is booked for them
  load1 REAL,                      -- measured on the whole machine, as is the next one; null: no current measurement
  memoryInUseMb REAL,
  PRIMARY KEY (at, machineId)
) WITHOUT ROWID;
`;

/**
 * `queued`: in the global queue, on no machine: it waits for the policy agent
 * to put it in a machine's queue. `pending`: in a machine's queue, until the
 * dispatcher starts it there. A task that was lost with its machine is queued
 * again, for a new attempt.
 */
export const TASK_STATES = ["queued", "pending", "running", "succeeded", "failed", "cancelled"] as const;
export type TaskState = (typeof TASK_STATES)[number];
/** `held`: by its owner, until they start it. `queued` and `pending`: its first live tasks are, none running. */
export type JobState = "idle" | "held" | "queued" | "pending" | "running" | "succeeded" | "failed" | "cancelled";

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

export interface Machine {
  /** Identifies this registration; a machine removed and added again under the same name gets a new one. */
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
  /** `error`: a task could not be started there; a successful probe makes it ready again. */
  status: "unprobed" | "ready" | "unreachable" | "error";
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
  token: string;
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
}

/** The least and the most that any of some tasks declares, of each resource by itself. */
export interface ResourceRange {
  min: Resources;
  max: Resources;
}

export interface JobSummary extends Omit<Job, "token"> {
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

/** Tasks that were added to a job together. Their indices follow each other. */
export interface Batch {
  batchId: string;
  firstIndex: number;
  count: number;
}

/**
 * What became of a batch: `added`, or with nothing changed: `replayed` (it
 * was added before), `conflict` (its id names a batch with other tasks) or
 * `refused` (the job takes no tasks).
 */
export type AppendResult = { outcome: "added" | "replayed"; batch: Batch } | { outcome: "conflict" } | { outcome: "refused" };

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
  /** Names the exact command and environment (see `commandKey`). */
  commandKey: string;
  state: TaskState;
  /** Of a pending task the machine in whose queue it is; of a running or finished one, where it ran last. */
  machine: string | null;
  /**
   * Of a pending task: its place in the machine's queue, the lowest first; no
   * other task is given it. A running task keeps it until its start is sent,
   * so that a start that is not sent puts it back there.
   */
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
  /** Of a failed task: its failure group's key (see `failureKey`). */
  failureKey: string | null;
}

const SCHEDULED_COLUMNS = ["id", "jobId", "fingerprint", "commandKey", "cores", "memoryMb", "gpus", "diskMb", "machine", "startedAt", "peakMemoryMb"] as const;
/** What the scheduler reads of a task, with its job's owner. */
export type ScheduledTask = Pick<Task, (typeof SCHEDULED_COLUMNS)[number]> & { user: string };

export const SESSION_STATES = ["open", "done", "declined", "lasting", "ended", "withdrawn"] as const;
export type SessionStatus = (typeof SESSION_STATES)[number];

/**
 * A conversation with the policy agent: every job has one, and users start
 * others on their own, standalone ones, to ask for something. Only a
 * standalone one has a status and an answer of the agent's; a job's goes on
 * while the job is unfinished.
 */
export interface Session {
  id: number;
  /** Who started it; of a job's, the job's owner. */
  user: string;
  /** The job it belongs to; null for a standalone one. */
  jobId: number | null;
  /** Its first message, if its user wrote it: what a standalone one was started with, or a job's intent. Empty if not. */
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

/** `standalone`: started by a user on their own; `job`: a job's. */
export type SessionKind = "standalone" | "job";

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

/** `user`: in that user's sessions. `after`: a message's id. */
export interface MessageFilter {
  session?: number;
  user?: string;
  after?: number;
}

/** A time at which the policy agent wants to be woken. */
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

/** How many pending tasks of a job a change of the queues moved in one machine's queue. */
export interface QueueChange {
  machine: string;
  jobId: number;
  tasks: number;
}

/** A job's tasks in a machine's queue. */
export interface QueuedJob {
  jobId: number;
  tasks: number;
  /** When the first of them that is still there was put there. */
  since: number;
}

/** What waits in a machine's queue. */
export interface MachineQueue {
  tasks: number;
  /** That its tasks declare together. */
  cores: number;
  /** When the task that has waited longest was put there. */
  since: number;
  /** The job first that has waited longest. */
  jobs: QueuedJob[];
}

/** Tasks of one job that follow each other in a machine's queue; what they declare is the most of any of them. */
export interface QueueRun extends QueuedJob {
  firstIndex: number;
  lastIndex: number;
  cores: number;
  memoryMb: number;
  gpus: number;
}

/** One attempt of the policy agent at the events that waited for it, as listed. */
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
  changes: AgentLogEntry[];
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

/** Everything that is on record about a run. */
export interface AgentRunDetail extends AgentRun {
  instructions: string;
  prompt: string;
  steps: AgentStep[];
}

/** An event that waits for the agent. */
export interface AgentEvent {
  id: number;
  at: number;
  event: PolicyEvent;
}

/** Runs that concern a job, a user or a session: woken by an event about it, or with a change to it. */
export interface AgentRunFilter {
  job?: number;
  user?: string;
  session?: number;
}

export interface AgentLogEntry {
  id: number;
  runId: number;
  at: number;
  action: string;
  detail: unknown;
  reason: string;
}

/** One change an admin made to a setting; the values are as shown, a secret masked. */
export interface AuditEntry {
  id: number;
  at: number;
  user: string;
  key: string;
  oldValue: string;
  newValue: string;
}

export interface NewJob {
  user: string;
  name: string;
  /** Opens its session if not empty. */
  intent: string;
  /** Of the API token it was submitted with; null (the default) for the website's. */
  tokenName?: string | null;
  os: string | null;
  arch: string | null;
  labels: string[];
  token: string;
  held: boolean;
  /** More tasks may be added later (default: no). */
  acceptsTasks?: boolean;
  /** Kept for tasks added later; `tasks` have them filled in already. */
  defaultResources?: Partial<Resources>;
  /** Likewise. */
  defaultEstimateMinutes?: number | null;
  tasks: NewTask[];
}

export interface NewTask extends Resources {
  command: string;
  env: Record<string, string>;
  /** How long it takes, as its owner expects (default: not said). */
  estimateMinutes?: number | null;
  fingerprint: string;
}

/** Memory declared against memory used, for the tasks of one job that run the same program and declare the same. */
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
}

/**
 * What a job list can be narrowed to. `state` is a job's state, or a group of
 * them: `unfinished` (idle, held, queued, pending or running), `finished` (the others) and
 * `failures` (any state, with at least one failed task). `days` keeps jobs
 * active within that many days: submitted, or with a task finished, since.
 * `q` is a job id ("#12" or "12"), or text in the name or intent.
 */
export interface JobFilter {
  user?: string;
  state?: JobFilterState;
  label?: string;
  q?: string;
  days?: number;
  awaitingReply?: boolean;
}

export const JOB_FILTER_STATES = ["idle", "held", "queued", "pending", "running", "succeeded", "failed", "cancelled", "unfinished", "finished", "failures"] as const;
export type JobFilterState = (typeof JOB_FILTER_STATES)[number];

/** The groups the job list offers as filters, with how many jobs each holds. */
export type JobCounts = Record<"unfinished" | "running" | "pending" | "queued" | "idle" | "held" | "failures" | "finished", number>;

/**
 * What a task list can be narrowed to. `waiting` is queued or pending: not
 * started yet. `failure` is a failure group's key. `q` is text in the
 * command, or in a machine's name.
 */
export interface TaskFilter {
  jobId?: number;
  state?: TaskState | "waiting";
  exitCode?: number;
  failure?: string;
  /** Tasks in this machine's queue, running there, or that ran there last. */
  machine?: string;
  q?: string;
}

/** `index`: in submission order; `newest`: most recently submitted first; `recent`: most recently finished, or started, or put in a queue, first. */
export type TaskOrder = "index" | "newest" | "recent";

/** Failed tasks of a job that exited the same way. */
export interface FailureGroup {
  /** Names the group in a task filter, without its line: lines may hold anything a task printed. */
  key: string;
  exitCode: number | null;
  errorLine: string | null;
  tasks: number;
  /** When the last of them finished. */
  lastAt: number;
}

/** How a job is getting on: what `GET /api/jobs/<id>/summary` returns. */
export interface JobProgress {
  counts: Partial<Record<TaskState, number>>;
  /** Tasks finished per `bucketMs`, oldest first, over the job's last day at most. */
  bucketMs: number;
  finished: { at: number; succeeded: number; failed: number }[];
  /** Time left for the unfinished tasks at the rate of the last hour; null if nothing finished in it. */
  etaMs: number | null;
  /** Most frequent first, at most FAILURE_GROUPS of them. */
  failureGroups: FailureGroup[];
  /** The groups past those, and their failed tasks. */
  otherFailures: { groups: number; tasks: number };
  /** Machines with the most running and failed tasks of the job, and the rest summed up. */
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

/** The cluster's use at one time, from `usage_samples`. */
export interface UsageSample {
  at: number;
  running: number;
  waiting: number;
  /** Cores in use, by user. */
  cores: Record<string, number>;
}

/** A machine's use at one time: what slaim has booked on it, and what the whole machine measured, other processes included. */
export interface MachineUse {
  usedCores: number;
  scheduledMemoryMb: number;
  /** Null, as is the next one, if there was no current measurement. */
  load1: number | null;
  memoryInUseMb: number | null;
}

/**
 * Machines' use over time, from `machine_samples`: the times, and for each
 * machine by name a list per value, in the order of the times; null where
 * there is none.
 */
export interface MachineHistory {
  at: number[];
  machines: Record<string, { [K in keyof MachineUse]: (number | null)[] }>;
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

/**
 * Names a group of failures: those with the same exit code and the same
 * whole last line of stderr. A hash, so that a filter by group puts no task
 * output in addresses or logs.
 */
export function failureKey(exitCode: number, line: string | null): string {
  return createHash("sha256").update(`${exitCode}\n${line ?? ""}`).digest("base64url").slice(0, 16);
}

const sortedEnv = (env: Record<string, string>) => Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1));

/** Names a command with its arguments and environment: equal for tasks that run exactly the same thing. */
export function commandKey(command: string, env: Record<string, string>): string {
  return createHash("sha256").update(JSON.stringify([command, sortedEnv(env)])).digest("base64url").slice(0, 16);
}

/**
 * Of tasks as a client sends them, before the job's defaults are filled in:
 * equal for the same tasks in the same order, however the JSON is written.
 */
export function contentHash(tasks: { command: string; env: Record<string, string>; resources: Partial<Resources>; estimateMinutes?: number | undefined }[]): string {
  const content = tasks.map(({ command, env, resources: r, estimateMinutes }) => [
    command, sortedEnv(env), r.cores, r.memoryMb, r.gpus, r.diskMb,
    // Only if given: a batch from before there were estimates keeps its hash.
    ...(estimateMinutes === undefined ? [] : [estimateMinutes]),
  ]);
  return createHash("sha256").update(JSON.stringify(content)).digest("base64url");
}

/** The last non-empty line of a text; what groups failures. */
export function lastLine(text: string | null): string | null {
  const lines = (text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Whole, so that failures differing late in a long line stay apart; pages shorten it for display.
  return lines.length ? lines.at(-1)! : null;
}

type Row = Record<string, unknown>;

/** What slaim may use of a machine: its probed size, limited by the admin's caps. */
export function capacity(m: Machine): { cores: number; memoryMb: number; gpus: number } {
  const limited = (probed: number | null, cap: number | null) => Math.min(probed ?? 0, cap ?? Infinity);
  return {
    cores: limited(m.cores, m.capCores),
    memoryMb: limited(m.memoryMb, m.capMemoryMb),
    gpus: limited(m.gpus, m.capGpus),
  };
}

/** The most a task may declare to run on a machine ever: its capacity, and its free disk. */
export const limits = (m: Machine): Resources => ({ ...capacity(m), diskMb: m.freeDiskMb ?? 0 });

/**
 * What a task may declare at most to be put in a machine's queue: the
 * machine's size, its caps included. Its free disk changes all the time, so
 * it counts only when the task is about to start (`limits`).
 */
export const admits = (m: Machine): Resources => ({ ...capacity(m), diskMb: Number.MAX_SAFE_INTEGER });

/**
 * Where a job's files are, on the head (under the data directory) and on
 * workers (under the work directory): one directory per user, in it one per
 * job. The user's part is the login in lower case, so that a user has one
 * directory however the login is spelled.
 */
export const jobDir = (job: Pick<Job, "id" | "user">) => `users/${userKey(job.user)}/jobs/${job.id}`;

/** Where a task attempt lives on its worker, under the work directory. It also identifies the attempt. */
export const runDir = (job: Pick<Job, "id" | "user">, t: { id: number; attempt: number }) => `${jobDir(job)}/${t.id}-${t.attempt}`;

/** The events that count tasks, in SQL. */
const COUNTS = `(${COUNT_EVENTS.map((t) => `'${t}'`).join(", ")})`;

/** Not started yet. */
const WAITING = "('queued', 'pending')";
const LIVE_STATES = ["queued", "pending", "running"] as const;
const LIVE = "('queued', 'pending', 'running')";
/** A live task's machine once it is cancelled: where it ran, none if it never started. */
const RAN_ON = "CASE WHEN state = 'running' THEN machine END";
/** Finished tasks that tell something about their program's memory use. */
const MEASURED = "state IN ('succeeded', 'failed') AND peakMemoryMb IS NOT NULL";
/**
 * Tasks that tell what their exact command needs; as in the index
 * tasks_completed_command. Not a failed one, which may have stopped before
 * it needed much, nor one too short to be sampled (a peak of 0).
 */
const COMPLETED = "state = 'succeeded' AND peakMemoryMb > 0";

/** A job (`jobs` in the query) has a task in one of these states. */
const has = (states: string) => `EXISTS (SELECT 1 FROM tasks WHERE jobId = jobs.id AND state IN ${states})`;

/** It has tasks to run, or may still get some. */
const UNFINISHED = `cancelled = 0 AND (acceptsTasks = 1 OR ${has(LIVE)})`;

export const UNFINISHED_STATES: readonly JobState[] = ["idle", "held", "queued", "pending", "running"];
/** Each job state, and group of them, in SQL; the same rules as `Store.summarize`. */
const JOB_STATE_SQL: Record<JobFilterState, string> = {
  cancelled: `(cancelled = 1 OR (acceptsTasks = 0 AND ${has("('cancelled')")} AND NOT ${has("('queued', 'pending', 'running', 'succeeded', 'failed')")}))`,
  running: `cancelled = 0 AND ${has("('running')")}`,
  pending: `cancelled = 0 AND NOT ${has("('running')")} AND ${has("('pending')")}`,
  // A held job has no pending tasks: they may only be put in a machine's queue once its owner has started it.
  held: `cancelled = 0 AND held = 1 AND NOT ${has("('running', 'pending')")} AND ${has("('queued')")}`,
  queued: `cancelled = 0 AND held = 0 AND NOT ${has("('running', 'pending')")} AND ${has("('queued')")}`,
  idle: `cancelled = 0 AND acceptsTasks = 1 AND NOT ${has(LIVE)}`,
  failed: `cancelled = 0 AND acceptsTasks = 0 AND NOT ${has(LIVE)} AND ${has("('failed')")}`,
  succeeded: `cancelled = 0 AND acceptsTasks = 0 AND NOT ${has(LIVE)} AND NOT ${has("('failed')")} AND (${has("('succeeded')")} OR NOT ${has("('cancelled')")})`,
  unfinished: UNFINISHED,
  finished: `NOT (${UNFINISHED})`,
  failures: has("('failed')"),
};

/** The last message of a session (`of` names its id) is a question of the policy agent. */
const asked = (of: string) => `coalesce((SELECT question FROM messages WHERE sessionId = ${of} ORDER BY id DESC LIMIT 1), 0) = 1`;
/** The words a session (`of` names its id) was opened with, else ''. */
const opening = (of: string) => `coalesce((SELECT m.text FROM sessions s JOIN messages m ON m.id = s.openingId WHERE s.id = ${of}), '')`;
/**
 * Sessions with their job, if they are a job's: what `Store.sessions` reads,
 * in which `jobs` names the job. One can write in a job's session while the
 * job is unfinished, in a standalone one until it is over.
 */
const SESSIONS = "sessions LEFT JOIN jobs ON jobs.sessionId = sessions.id";
const SESSION_GOES_ON = `(CASE WHEN jobs.id IS NULL THEN sessions.status NOT IN ('ended', 'withdrawn') ELSE ${UNFINISHED} END)`;
const SESSION_AWAITS_REPLY = `${SESSION_GOES_ON} AND ${asked("sessions.id")}`;
const SESSION_COLUMNS = `sessions.*, jobs.id AS jobId, coalesce((SELECT text FROM messages WHERE id = sessions.openingId), '') AS text,
  (SELECT count(*) FROM messages WHERE sessionId = sessions.id) AS messages, (${SESSION_AWAITS_REPLY}) AS awaitingReply`;
/** A job's intent, read from `jobs`. */
const JOB_INTENT = opening("jobs.sessionId");

/** How long a program's tasks take is judged by this many of its last runs. */
const RECENT_RUNS = 20;
/** And how long a job's tasks take by this many of them. */
const TYPICAL_OF = 20;

/** The middle one, or the mean of the two in the middle; null of nothing. */
function median(values: number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const half = sorted.length / 2;
  return sorted.length === 0 ? null : (sorted[Math.ceil(half) - 1]! + sorted[Math.floor(half)]!) / 2;
}

/** `text` for a LIKE pattern that matches it anywhere. */
const contains = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const DAY = 86_400_000;
/** How often the cluster's use is recorded, and for how long it is kept. */
export const USAGE_SAMPLE_MS = 5 * 60_000;
/** A job's summary lists this many groups of failures; it counts the rest. */
export const FAILURE_GROUPS = 20;
export const USAGE_KEEP_MS = 7 * DAY;

/**
 * Logins are case-insensitive, and the spelling stored with a job or a
 * session can differ from the user's current one: compare users by this.
 */
export const userKey = (login: string) => login.toLowerCase();

/** Some tasks of a job: how many, the cores they declare together, and the range of each resource. */
interface TasksInState {
  state: TaskState;
  n: number;
  cores: number;
  minCores: number; minMemoryMb: number; minGpus: number; minDiskMb: number;
  maxCores: number; maxMemoryMb: number; maxGpus: number; maxDiskMb: number;
}

/** Over the tasks of all these states; null if there are none. */
function resourceRange(rows: TasksInState[]): ResourceRange | null {
  if (rows.length === 0) return null;
  const min = (of: (r: TasksInState) => number) => Math.min(...rows.map(of));
  const max = (of: (r: TasksInState) => number) => Math.max(...rows.map(of));
  return {
    min: { cores: min((r) => r.minCores), memoryMb: min((r) => r.minMemoryMb), gpus: min((r) => r.minGpus), diskMb: min((r) => r.minDiskMb) },
    max: { cores: max((r) => r.maxCores), memoryMb: max((r) => r.maxMemoryMb), gpus: max((r) => r.maxGpus), diskMb: max((r) => r.maxDiskMb) },
  };
}

/** The database was made by a version of slaim with another schema. The message is for the admin. */
export class SchemaVersionError extends Error {}

/**
 * Refuses a database that is neither of this version nor of the one before;
 * a missing or empty one passes. Returns whether it is of the one before.
 * Reads only: opened for writing, SQLite might already change the file, by
 * moving what is left in its write-ahead log into it.
 */
function isFromBefore(path: string): boolean {
  if (!existsSync(path)) return false;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const { version, tables } = db
      .prepare("SELECT (SELECT user_version FROM pragma_user_version) AS version, (SELECT count(*) FROM sqlite_master) AS tables")
      .get() as { version: number; tables: number };
    if (tables > 0 && version !== SCHEMA_VERSION && version !== SCHEMA_VERSION - 1) {
      throw new SchemaVersionError(
        `${path} was made by another version of slaim (its schema is version ${version}, this slaim needs ${SCHEMA_VERSION}), and slaim cannot convert it. ` +
          "Start slaim with a new data directory. The old one was not changed and still works with the version that made it.",
      );
    }
    return tables > 0 && version !== SCHEMA_VERSION;
  } finally {
    db.close();
  }
}

export class Store {
  private db: DatabaseSync;

  /** Converts a database of the version before in place; throws a `SchemaVersionError` for any other version. */
  constructor(path: string) {
    const fromBefore = isFromBefore(path);
    this.db = new DatabaseSync(path);
    // The settings hold the policy agent's API key: the file is for the head's account only.
    chmodSync(path, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    // Together, so that a head stopped in between leaves no tables without their version, nor a database half converted.
    this.transaction(() => this.db.exec(`${fromBefore ? FROM_BEFORE : ""}${SCHEMA}; PRAGMA user_version = ${SCHEMA_VERSION};`));
  }

  close(): void {
    this.db.close();
  }

  /** Prepared statements by their SQL; the queries are few and fixed, apart from the filters' combinations. */
  private statements = new Map<string, StatementSync>();

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      if (this.statements.size >= 500) this.statements.clear();
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private all<T>(sql: string, ...args: SQLInputValue[]): T[] {
    return this.prepare(sql).all(...args) as T[];
  }

  private get<T>(sql: string, ...args: SQLInputValue[]): T | undefined {
    return this.prepare(sql).get(...args) as T | undefined;
  }

  private run(sql: string, ...args: SQLInputValue[]): { changes: number; id: number } {
    const r = this.prepare(sql).run(...args);
    return { changes: Number(r.changes), id: Number(r.lastInsertRowid) };
  }

  private inTransaction = false;

  /** Runs `fn` atomically. Inside another transaction it simply joins it. */
  transaction<T>(fn: () => T): T {
    if (this.inTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.inTransaction = true;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    } finally {
      this.inTransaction = false;
    }
  }

  // ---- users and tokens

  private toUser = (r: Row): User => ({ ...(r as unknown as User), isAdmin: !!r.isAdmin });

  getUser(login: string): User | undefined {
    const r = this.get<Row>("SELECT * FROM users WHERE login = ?", login);
    return r && this.toUser(r);
  }

  listUsers(): User[] {
    return this.all<Row>("SELECT * FROM users ORDER BY login").map(this.toUser);
  }

  /** Adds the user, or updates the admin flag of an existing one (whose spelling of the login is kept). */
  upsertUser(login: string, isAdmin: boolean): void {
    this.run(
      "INSERT INTO users (login, isAdmin, createdAt) VALUES (?, ?, ?) ON CONFLICT(login) DO UPDATE SET isAdmin = excluded.isAdmin",
      login,
      isAdmin ? 1 : 0,
      Date.now(),
    );
  }

  deleteUser(login: string): void {
    this.run("DELETE FROM users WHERE login = ?", login);
  }

  countAdmins(): number {
    return this.get<{ n: number }>("SELECT count(*) AS n FROM users WHERE isAdmin = 1")!.n;
  }

  addToken(user: string, name: string, kind: Token["kind"], hash: string): number {
    return this.run(
      "INSERT INTO tokens (user, name, kind, hash, createdAt) VALUES (?, ?, ?, ?, ?)",
      user, name, kind, hash, Date.now(),
    ).id;
  }

  /** The token with this hash and its owner; also records the use. */
  useToken(hash: string): { user: User; token: Pick<Token, "name" | "kind"> } | undefined {
    const t = this.get<Token>("SELECT id, user, name, kind FROM tokens WHERE hash = ?", hash);
    if (!t) return undefined;
    this.run("UPDATE tokens SET lastUsedAt = ? WHERE id = ?", Date.now(), t.id);
    return { user: this.getUser(t.user)!, token: { name: t.name, kind: t.kind } };
  }

  listTokens(user: string): Token[] {
    return this.all<Token>(
      "SELECT id, user, name, kind, createdAt, lastUsedAt FROM tokens WHERE user = ? ORDER BY id",
      user,
    );
  }

  deleteToken(user: string, id: number): boolean {
    return this.run("DELETE FROM tokens WHERE user = ? AND id = ?", user, id).changes > 0;
  }

  // ---- machines

  private toMachine = ({ reportedStatus: _, ...r }: Row): Machine => ({
    ...(r as unknown as Machine),
    labels: JSON.parse(r.labels as string),
    draining: !!r.draining,
  });

  listMachines(): Machine[] {
    return this.all<Row>("SELECT * FROM machines ORDER BY name").map(this.toMachine);
  }

  getMachine(name: string): Machine | undefined {
    const r = this.get<Row>("SELECT * FROM machines WHERE name = ?", name);
    return r && this.toMachine(r);
  }

  addMachine(m: Pick<Machine, "name" | "host" | "port" | "sshUser" | "workDir" | "labels" | "capCores" | "capMemoryMb" | "capGpus">): void {
    this.run(
      "INSERT INTO machines (name, host, port, sshUser, workDir, labels, capCores, capMemoryMb, capGpus, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      m.name, m.host, m.port, m.sshUser, m.workDir, JSON.stringify(m.labels), m.capCores, m.capMemoryMb, m.capGpus, Date.now(),
    );
  }

  /** True while this registration of the machine exists, i.e. it was not removed (and perhaps added anew) since it was read. */
  isRegistered(machine: Pick<Machine, "id" | "name">): boolean {
    return this.getMachine(machine.name)?.id === machine.id;
  }

  /**
   * The machine stopped answering: it is unreachable and all tasks running
   * there are lost, in one step; returns them. Its pending tasks stay in its
   * queue. Safe to repeat.
   */
  loseMachine(name: string, error: string): Task[] {
    return this.transaction(() => {
      this.updateMachine(name, { status: "unreachable", error });
      // The tasks may still be running there; their attempts are killed when the machine comes back.
      return this.runningTasks(name).filter((t) => this.loseTask(t, { kill: true }));
    });
  }

  /** Updates the given columns of a machine. */
  updateMachine(name: string, fields: Partial<Omit<Machine, "id" | "name" | "labels" | "draining">> & { draining?: boolean }): void {
    const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const values = entries.map(([, v]) => (typeof v === "boolean" ? Number(v) : v)) as SQLInputValue[];
    // A machine to be probed again is announced to the agent again once it has a status, also the one it had.
    const unannounced = fields.status === "unprobed" ? ", reportedStatus = NULL" : "";
    this.run(`UPDATE machines SET ${entries.map(([k]) => `${k} = ?`).join(", ")}${unannounced} WHERE name = ?`, ...values, name);
  }

  /**
   * Removes a machine, and with it the kills still pending there. The tasks
   * in its queue go back to the global queue; returns how many of each job.
   */
  deleteMachine(name: string): QueueChange[] {
    return this.transaction(() => {
      const back = this.dequeue({ machine: name });
      this.run("DELETE FROM machines WHERE name = ?", name);
      this.run("DELETE FROM pending_kills WHERE machine = ?", name);
      this.run("DELETE FROM queue_ends WHERE machine = ?", name);
      return back;
    });
  }

  /**
   * Machines whose status, as the policy agent sees it, has changed since it
   * was last told: with `draining` in place of the status of a draining one.
   * Not those that are yet to be probed, for the first time or again after a
   * change of their SSH settings. Marks them as told.
   */
  machineChanges(): { machine: string; status: string }[] {
    return this.transaction(() => {
      const changed = this.all<{ machine: string; status: string }>(
        `SELECT name AS machine, CASE WHEN draining = 1 THEN 'draining' ELSE status END AS status FROM machines
         WHERE status <> 'unprobed' AND reportedStatus IS NOT (CASE WHEN draining = 1 THEN 'draining' ELSE status END) ORDER BY name`,
      );
      for (const c of changed) this.run("UPDATE machines SET reportedStatus = ? WHERE name = ?", c.status, c.machine);
      return changed;
    });
  }

  // ---- jobs and tasks

  private toJob = (r: Row): Job => ({
    ...(r as unknown as Job),
    labels: JSON.parse(r.labels as string),
    held: !!r.held,
    cancelled: !!r.cancelled,
    acceptsTasks: !!r.acceptsTasks,
    defaultResources: JSON.parse(r.defaultResources as string),
  });

  // Rows are fresh objects: parsing in place saves copying tens of thousands of them.
  private toTask = (r: Row): Task => Object.assign(r, { env: JSON.parse(r.env as string) }) as unknown as Task;

  /** With its session, which its intent opens if it has one. */
  createJob(j: NewJob): number {
    return this.transaction(() => {
      const now = Date.now();
      const sessionId = this.run("INSERT INTO sessions (user, createdAt) VALUES (?, ?)", j.user, now).id;
      if (j.intent) this.opens(sessionId, { author: j.user, token: j.tokenName ?? null, text: j.intent });
      const jobId = this.run(
        `INSERT INTO jobs (user, name, sessionId, os, arch, labels, token, held, acceptsTasks, defaultResources, defaultEstimateMinutes, waitingSince, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        j.user, j.name, sessionId, j.os, j.arch,
        JSON.stringify(j.labels), j.token, j.held ? 1 : 0, j.acceptsTasks ? 1 : 0, JSON.stringify(j.defaultResources ?? {}), j.defaultEstimateMinutes ?? null, now, now,
      ).id;
      this.insertTasks(jobId, 0, j.tasks);
      return jobId;
    });
  }

  private insertTasks(jobId: number, firstIndex: number, tasks: NewTask[]): void {
    const insert = this.prepare(
      "INSERT INTO tasks (jobId, idx, command, env, cores, memoryMb, gpus, diskMb, estimateMinutes, fingerprint, commandKey) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    tasks.forEach((t, i) =>
      insert.run(jobId, firstIndex + i, t.command, JSON.stringify(t.env), t.cores, t.memoryMb, t.gpus, t.diskMb, t.estimateMinutes ?? null, t.fingerprint, commandKey(t.command, t.env)));
  }

  /**
   * Adds a batch of tasks to a job, all or none. `hash` is the
   * `contentHash` of the tasks as they were sent. A batch that was added
   * before is recognized whether or not the job still takes tasks, so that a
   * client that missed the answer can always ask again. Only for a batch that
   * is to be added does `complete` fill in the job's defaults; if it throws,
   * nothing is added.
   */
  appendTasks(jobId: number, batchId: string, hash: string, complete: (job: Job) => NewTask[]): AppendResult {
    return this.transaction(() => {
      const known = this.get<Batch & { contentHash: string }>(
        "SELECT batchId, firstIndex, count, contentHash FROM batches WHERE jobId = ? AND batchId = ?", jobId, batchId,
      );
      if (known) {
        const { contentHash, ...batch } = known;
        return contentHash === hash ? { outcome: "replayed", batch } : { outcome: "conflict" };
      }
      const job = this.getJob(jobId);
      if (!job?.acceptsTasks) return { outcome: "refused" };

      const tasks = complete(job);
      const now = Date.now();
      // Tasks are never removed, so their number is the next index.
      const batch: Batch = { batchId, firstIndex: this.countTasks({ jobId }), count: tasks.length };
      this.run(
        "INSERT INTO batches (jobId, batchId, firstIndex, count, contentHash, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
        jobId, batchId, batch.firstIndex, batch.count, hash, now,
      );
      this.insertTasks(jobId, batch.firstIndex, tasks);
      return { outcome: "added", batch };
    });
  }

  /** The job takes no more tasks; those it has still run. */
  closeJob(id: number): void {
    this.run("UPDATE jobs SET acceptsTasks = 0 WHERE id = ?", id);
  }

  getJob(id: number): Job | undefined {
    const r = this.get<Row>("SELECT * FROM jobs WHERE id = ?", id);
    return r && this.toJob(r);
  }

  /** The job's tasks in each state: how many, and what they declare. */
  private tasksByState(jobId: number): TasksInState[] {
    return this.all<TasksInState>(
      `SELECT state, count(*) AS n, total(cores) AS cores,
         min(cores) AS minCores, min(memoryMb) AS minMemoryMb, min(gpus) AS minGpus, min(diskMb) AS minDiskMb,
         max(cores) AS maxCores, max(memoryMb) AS maxMemoryMb, max(gpus) AS maxGpus, max(diskMb) AS maxDiskMb
       FROM tasks WHERE jobId = ? GROUP BY state`,
      jobId,
    );
  }

  private summarize(job: Job): JobSummary {
    const byState = this.tasksByState(job.id);
    const taskCounts: JobSummary["taskCounts"] = Object.fromEntries(byState.map((r) => [r.state, r.n]));
    let state: JobState;
    if (job.cancelled) state = "cancelled";
    else if (taskCounts.running) state = "running";
    else if (taskCounts.pending) state = "pending";
    else if (taskCounts.queued) state = job.held ? "held" : "queued";
    else if (job.acceptsTasks) state = "idle";
    else if (taskCounts.failed) state = "failed";
    // Every task was cancelled on its own. Without any task, the job succeeded.
    else state = taskCounts.cancelled && !taskCounts.succeeded ? "cancelled" : "succeeded";
    const { token: _token, ...rest } = job;
    const coresInUse = byState.find((r) => r.state === "running")?.cores ?? 0;
    const unfinished = UNFINISHED_STATES.includes(state);
    const pendingOn = taskCounts.pending
      ? this.all<{ machine: string; tasks: number }>(
          "SELECT machine, count(*) AS tasks FROM tasks WHERE jobId = ? AND state = 'pending' GROUP BY machine ORDER BY tasks DESC, machine",
          job.id,
        )
      : [];
    // `question` is that of the row with the highest id.
    const { messages, question, intent } = this.get<{ messages: number; question: number | null; intent: string }>(
      `SELECT count(*) AS messages, max(id), question, (SELECT ${JOB_INTENT} FROM jobs WHERE id = ?1) AS intent FROM messages WHERE sessionId = ?2`,
      job.id, job.sessionId,
    )!;
    const awaitingReply = unfinished && question === 1;
    return { ...rest, intent, state, taskCounts, taskResources: resourceRange(byState), coresInUse, pendingOn, messages, awaitingReply };
  }

  getJobSummary(id: number): JobSummary | undefined {
    const job = this.getJob(id);
    return job && this.summarize(job);
  }

  private jobWhere(filter: JobFilter, now: number): { where: string; args: SQLInputValue[] } {
    const where = ["1 = 1"];
    const args: SQLInputValue[] = [];
    if (filter.user) {
      where.push("user = ? COLLATE NOCASE");
      args.push(filter.user);
    }
    if (filter.state) where.push(JOB_STATE_SQL[filter.state]);
    if (filter.awaitingReply) where.push(UNFINISHED, asked("jobs.sessionId"));
    if (filter.label) {
      where.push("EXISTS (SELECT 1 FROM json_each(jobs.labels) WHERE value = ?)");
      args.push(filter.label);
    }
    const q = filter.q?.trim();
    if (q) {
      const id = /^#?(\d+)$/.exec(q);
      if (id) {
        where.push("id = ?");
        args.push(Number(id[1]));
      } else {
        where.push(`(name LIKE ? ESCAPE '\\' OR ${JOB_INTENT} LIKE ? ESCAPE '\\')`);
        args.push(contains(q), contains(q));
      }
    }
    if (filter.days !== undefined) {
      where.push("max(createdAt, coalesce((SELECT max(finishedAt) FROM tasks WHERE jobId = jobs.id), 0)) >= ?");
      args.push(now - filter.days * DAY);
    }
    return { where: where.join(" AND "), args };
  }

  /** Newest first. */
  listJobs(filter: JobFilter & { limit: number; offset?: number }, now = Date.now()): JobSummary[] {
    const { where, args } = this.jobWhere(filter, now);
    return this.all<Row>(`SELECT * FROM jobs WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...args, filter.limit, filter.offset ?? 0)
      .map(this.toJob)
      .map((j) => this.summarize(j));
  }

  /** Unfinished jobs after the one with the id `afterId`, oldest first. */
  unfinishedJobsAfter(afterId: number, user: string | undefined, limit: number): JobSummary[] {
    const { where, args } = this.jobWhere({ state: "unfinished", user }, Date.now());
    return this.all<Row>(`SELECT * FROM jobs WHERE ${where} AND id > ? ORDER BY id LIMIT ?`, ...args, afterId, limit)
      .map(this.toJob)
      .map((j) => this.summarize(j));
  }

  countJobs(filter: JobFilter, now = Date.now()): number {
    const { where, args } = this.jobWhere(filter, now);
    return this.get<{ n: number }>(`SELECT count(*) AS n FROM jobs WHERE ${where}`, ...args)!.n;
  }

  /** How many jobs each filter group of the job list holds; finished jobs and jobs with failures within `days`. */
  jobCounts(filter: Omit<JobFilter, "state" | "days">, days: number, now = Date.now()): JobCounts {
    const count = (state: JobFilterState, within?: number) => this.countJobs({ ...filter, state, days: within }, now);
    return {
      unfinished: count("unfinished"),
      running: count("running"),
      pending: count("pending"),
      queued: count("queued"),
      idle: count("idle"),
      held: count("held"),
      failures: count("failures", days),
      finished: count("finished", days),
    };
  }

  /** Unfinished jobs that no run of the policy agent has been told about, oldest first: submitted while it was off. */
  unannouncedJobs(): Job[] {
    return this.all<Row>(
      `SELECT * FROM jobs WHERE ${UNFINISHED} AND NOT EXISTS (SELECT 1 FROM agent_events
         WHERE json_extract(event, '$.jobId') = jobs.id AND json_extract(event, '$.type') = 'job_submitted' AND runId IS NOT NULL)
       ORDER BY id`,
    ).map(this.toJob);
  }

  /** Its owner starts a job they submitted with `hold`; returns its queued tasks, or null if it was not held. */
  startJob(id: number): number | null {
    return this.transaction(() => {
      if (this.run("UPDATE jobs SET held = 0 WHERE id = ? AND held = 1 AND cancelled = 0", id).changes === 0) return null;
      return this.countTasks({ jobId: id, state: "queued" });
    });
  }

  /**
   * Cancels a job: its queued, pending and running tasks become cancelled,
   * and each running one gets a pending kill for the monitor to carry out on
   * its worker. An open job takes no more tasks. Returns how many tasks were
   * cancelled where: on a machine, or (null) in the global queue.
   */
  cancelJob(id: number): { machine: string | null; tasks: number }[] {
    return this.transaction(() => {
      const job = this.getJob(id);
      if (!job) return [];
      const now = Date.now();
      this.run("UPDATE jobs SET cancelled = 1, acceptsTasks = 0 WHERE id = ?", id);
      for (const t of this.listTasks({ jobId: id, state: "running", limit: -1 })) this.addKill(t.machine!, runDir(job, t));
      const where = `jobId = ? AND state IN ${LIVE}`;
      const cancelled = this.all<{ machine: string | null; tasks: number }>(
        `SELECT CASE WHEN state = 'queued' THEN NULL ELSE machine END AS machine, count(*) AS tasks FROM tasks WHERE ${where}
         GROUP BY 1 ORDER BY 1 NULLS FIRST`,
        id,
      );
      // A task cancelled in a machine's queue never ran there.
      this.run(`UPDATE tasks SET state = 'cancelled', finishedAt = ?, queuePos = NULL, machine = ${RAN_ON} WHERE ${where}`, now, id);
      return cancelled;
    });
  }

  /**
   * Cancels one task, if it is not finished: it will not run, or not again,
   * and a running attempt gets a pending kill. The rest of the job goes on.
   * Returns the task as it was, or undefined, changing nothing, if it is
   * finished or unknown.
   */
  cancelTask(id: number): Task | undefined {
    return this.transaction(() => {
      const t = this.getTask(id);
      if (!t || !(LIVE_STATES as readonly string[]).includes(t.state)) return undefined;
      if (t.state === "running") this.addKill(t.machine!, runDir(this.getJob(t.jobId)!, t));
      this.run(`UPDATE tasks SET state = 'cancelled', finishedAt = ?, queuePos = NULL, machine = ${RAN_ON} WHERE id = ?`, Date.now(), id);
      return t;
    });
  }

  getTask(id: number): Task | undefined {
    const r = this.get<Row>("SELECT * FROM tasks WHERE id = ?", id);
    return r && this.toTask(r);
  }

  private taskWhere(filter: TaskFilter): { where: string; args: SQLInputValue[] } {
    const where = ["1 = 1"];
    const args: SQLInputValue[] = [];
    if (filter.jobId !== undefined) {
      where.push("jobId = ?");
      args.push(filter.jobId);
    }
    if (filter.state === "waiting") where.push(`state IN ${WAITING}`);
    else if (filter.state) {
      where.push("state = ?");
      args.push(filter.state);
    }
    if (filter.exitCode !== undefined) {
      where.push("exitCode = ?");
      args.push(filter.exitCode);
    }
    if (filter.failure !== undefined) {
      where.push("failureKey = ?");
      args.push(filter.failure);
    }
    if (filter.machine !== undefined) {
      where.push("machine = ?");
      args.push(filter.machine);
    }
    const q = filter.q?.trim();
    if (q) {
      where.push("(command LIKE ? ESCAPE '\\' OR machine LIKE ? ESCAPE '\\')");
      args.push(contains(q), contains(q));
    }
    return { where: where.join(" AND "), args };
  }

  /** By default in submission order within a job, and newest first across jobs. */
  listTasks(filter: TaskFilter & { limit: number; offset?: number; order?: TaskOrder }): Task[] {
    const { where, args } = this.taskWhere(filter);
    const order = filter.order ?? (filter.jobId !== undefined ? "index" : "newest");
    // Submission order is the job's, then the task's: across jobs, idx alone repeats.
    const by = { index: "jobId, idx, id", newest: "id DESC", recent: "coalesce(finishedAt, placedAt, enqueuedAt) DESC NULLS LAST, id DESC" }[order];
    return this.all<Row>(
      `SELECT * FROM tasks WHERE ${where} ORDER BY ${by} LIMIT ? OFFSET ?`,
      ...args, filter.limit, filter.offset ?? 0,
    ).map(this.toTask);
  }

  countTasks(filter: TaskFilter): number {
    const { where, args } = this.taskWhere(filter);
    return this.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE ${where}`, ...args)!.n;
  }

  /** Running tasks, optionally of one machine, each with its job. */
  runningTasks(machine?: string): (Task & { job: Job })[] {
    const jobs = new Map<number, Job>();
    return this.all<Row>(
      `SELECT * FROM tasks WHERE state = 'running'${machine === undefined ? "" : " AND machine = ?"} ORDER BY id`,
      ...(machine === undefined ? [] : [machine]),
    ).map((r) => {
      const task = this.toTask(r);
      if (!jobs.has(task.jobId)) jobs.set(task.jobId, this.getJob(task.jobId)!);
      return Object.assign(task, { job: jobs.get(task.jobId)! });
    });
  }

  /**
   * What the dispatcher works with: the running tasks, or those in machines'
   * queues, by machine in queue order. Read for every pass, so only what it
   * needs of each.
   */
  tasksToSchedule(state: "running" | "pending"): ScheduledTask[] {
    return this.all<ScheduledTask>(
      `SELECT ${SCHEDULED_COLUMNS.map((c) => `t.${c}`).join(", ")}, j.user FROM tasks t JOIN jobs j ON j.id = t.jobId
       WHERE t.state = ? ORDER BY ${state === "running" ? "t.id" : "t.machine, t.queuePos"}`,
      state,
    );
  }

  // ---- the machines' queues

  /**
   * Puts up to `count` queued tasks of a job, in submission order and within
   * the given range of indices, at the end of a machine's queue: those that
   * declare no more than `fit` allows, the others stay queued. Returns how
   * many were put there.
   */
  enqueue(e: { machine: string; jobId: number; count: number; firstIndex?: number; lastIndex?: number; fit: Resources }): number {
    return this.transaction(() => {
      const now = Date.now();
      const waited = this.get("SELECT 1 FROM tasks WHERE jobId = ? AND state = 'pending'", e.jobId) !== undefined;
      const { last } = this.queueEnds(e.machine);
      const tasks = this.run(
        `UPDATE tasks SET state = 'pending', machine = ?1, queuePos = ?2 + s.n, enqueuedAt = ?3
         FROM (SELECT id, row_number() OVER (ORDER BY idx) AS n FROM tasks
               WHERE jobId = ?4 AND state = 'queued' AND idx BETWEEN ?5 AND ?6
                 AND cores <= ?7 AND memoryMb <= ?8 AND gpus <= ?9 AND diskMb <= ?10
               ORDER BY idx LIMIT ?11) AS s
         WHERE tasks.id = s.id`,
        e.machine, last, now, e.jobId, e.firstIndex ?? 0, e.lastIndex ?? Number.MAX_SAFE_INTEGER,
        e.fit.cores, e.fit.memoryMb, e.fit.gpus, e.fit.diskMb, e.count,
      ).changes;
      if (tasks > 0) this.advanceQueueEnd(e.machine, "last", tasks);
      // A job's wait in the machines' queues begins with its first pending task.
      if (tasks > 0 && !waited) this.run("UPDATE jobs SET waitingSince = ? WHERE id = ?", now, e.jobId);
      return tasks;
    });
  }

  /**
   * How long a job's tasks that succeeded ran, by program (fingerprint), the
   * programs with the most such tasks first: how many, on average and at most.
   */
  taskDurations(jobId: number, limit: number): { program: string; succeeded: number; meanMs: number; maxMs: number }[] {
    return this.all<{ program: string; succeeded: number; meanMs: number; maxMs: number }>(
      `SELECT fingerprint AS program, count(*) AS succeeded, round(avg(finishedAt - startedAt)) AS meanMs, max(finishedAt - startedAt) AS maxMs
       FROM tasks WHERE jobId = ? AND state = 'succeeded' AND startedAt IS NOT NULL
       GROUP BY fingerprint ORDER BY succeeded DESC, fingerprint LIMIT ?`,
      jobId, limit,
    );
  }

  /**
   * How long pending and running tasks can be expected to take, start to
   * end, by task id: in ms, null if nothing tells.
   */
  expectedDurations(): Map<number, number | null> {
    return this.expected("state IN ('pending', 'running')");
  }

  /**
   * How long a task of the job can be expected to take, in ms: the median of
   * those the agent would get next from the global queue, or of those in
   * machines' queues or running if none is left there. Only of the first few,
   * and of those for which something tells; null if there is none.
   */
  typicalDuration(jobId: number): number | null {
    const some = (states: string, order: string) =>
      this.expected(`id IN (SELECT id FROM tasks WHERE jobId = ? AND state IN (${states}) ${order} LIMIT ${TYPICAL_OF})`, jobId);
    const next = some("'queued'", "ORDER BY idx");
    const tasks = next.size > 0 ? next : some("'pending', 'running'", "");
    return median([...tasks.values()].filter((ms) => ms !== null));
  }

  /**
   * What tells how long a task takes, the first of these that there is: what
   * its owner said, who knows what its arguments mean; the last run of the
   * exact command that succeeded; the median of the program's last runs that
   * succeeded, with whatever arguments and in whichever job. `which` is a
   * condition on tasks.
   */
  private expected(which: string, ...args: SQLInputValue[]): Map<number, number | null> {
    // Each program's and command's runs are looked up through an index, as for their memory (see programMemory and commandPeaks).
    const runs = new Map<string, number[]>();
    for (const { fingerprint, ms } of this.all<{ fingerprint: string; ms: number }>(
      `SELECT p.fingerprint, t.finishedAt - t.startedAt AS ms
       FROM (SELECT DISTINCT fingerprint FROM tasks WHERE estimateMinutes IS NULL AND ${which}) p CROSS JOIN tasks t ON t.id IN (
         SELECT id FROM tasks WHERE fingerprint = p.fingerprint AND state = 'succeeded' AND startedAt IS NOT NULL AND finishedAt IS NOT NULL
         ORDER BY finishedAt DESC LIMIT ${RECENT_RUNS}
       )`,
      ...args,
    )) {
      const of = runs.get(fingerprint);
      if (of) of.push(ms);
      else runs.set(fingerprint, [ms]);
    }
    const programs = new Map([...runs].map(([fingerprint, ms]) => [fingerprint, median(ms)]));
    return new Map(
      this.all<{ id: number; fingerprint: string; declaredMs: number | null; commandMs: number | null }>(
        `SELECT id, fingerprint, estimateMinutes * 60000 AS declaredMs, CASE WHEN estimateMinutes IS NULL THEN (
           SELECT finishedAt - startedAt FROM tasks INDEXED BY tasks_succeeded_command
           WHERE commandKey = l.commandKey AND state = 'succeeded' AND startedAt IS NOT NULL AND finishedAt IS NOT NULL ORDER BY finishedAt DESC LIMIT 1
         ) END AS commandMs
         FROM tasks l WHERE ${which}`,
        ...args,
      ).map((t) => [t.id, t.declaredMs ?? t.commandMs ?? programs.get(t.fingerprint) ?? null]),
    );
  }

  /** Whether nothing waits in a machine's queue. */
  queueIsEmpty(machine: string): boolean {
    return !this.get("SELECT 1 FROM tasks WHERE machine = ? AND state = 'pending' LIMIT 1", machine);
  }

  /** Whether nothing waits in the queue of some machine that takes tasks: it is ready and not draining. */
  someQueueIsEmpty(): boolean {
    return !!this.get(
      `SELECT 1 FROM machines m WHERE status = 'ready' AND draining = 0
         AND NOT EXISTS (SELECT 1 FROM tasks WHERE machine = m.name AND state = 'pending') LIMIT 1`,
    );
  }

  /** Whether tasks wait in the global queue that may be put in a machine's queue: of a job that its owner does not hold. */
  hasQueuedTasks(): boolean {
    return !!this.get("SELECT 1 FROM jobs WHERE held = 0 AND EXISTS (SELECT 1 FROM tasks WHERE jobId = jobs.id AND state = 'queued') LIMIT 1");
  }

  /** How many queued tasks of a job, within the range of indices, declare more than `fit` allows. */
  countTooLarge(e: { jobId: number; firstIndex?: number; lastIndex?: number; fit: Resources }): number {
    return this.get<{ n: number }>(
      `SELECT count(*) AS n FROM tasks WHERE jobId = ? AND state = 'queued' AND idx BETWEEN ? AND ?
         AND NOT (cores <= ? AND memoryMb <= ? AND gpus <= ? AND diskMb <= ?)`,
      e.jobId, e.firstIndex ?? 0, e.lastIndex ?? Number.MAX_SAFE_INTEGER, e.fit.cores, e.fit.memoryMb, e.fit.gpus, e.fit.diskMb,
    )!.n;
  }

  /**
   * Takes pending tasks out of machines' queues, back to the global queue: of
   * one machine or all, of one job or all; with `count` (and a machine) only
   * that many, from the end of its queue. Returns how many of each job left
   * each machine's queue.
   */
  dequeue(d: { machine?: string; jobId?: number; count?: number }): QueueChange[] {
    return this.transaction(() => {
      const where = ["state = 'pending'"];
      const args: SQLInputValue[] = [];
      if (d.machine !== undefined) (where.push("machine = ?"), args.push(d.machine));
      if (d.jobId !== undefined) (where.push("jobId = ?"), args.push(d.jobId));
      let chosen = where.join(" AND ");
      if (d.count !== undefined) {
        chosen = `id IN (SELECT id FROM tasks WHERE ${chosen} ORDER BY queuePos DESC LIMIT ?)`;
        args.push(d.count);
      }
      const changes = this.all<QueueChange>(
        `SELECT machine, jobId, count(*) AS tasks FROM tasks WHERE ${chosen} GROUP BY machine, jobId ORDER BY machine, jobId`,
        ...args,
      );
      this.run(`UPDATE tasks SET state = 'queued', machine = NULL, queuePos = NULL, enqueuedAt = NULL WHERE ${chosen}`, ...args);
      return changes;
    });
  }

  /**
   * Moves a job's pending tasks to the front or the end of a machine's queue,
   * or of each queue they are in, keeping their order. Returns how many moved
   * in each.
   */
  reorder(r: { jobId: number; machine?: string; to: "front" | "back" }): QueueChange[] {
    return this.transaction(() => {
      const changes = this.all<QueueChange>(
        `SELECT machine, jobId, count(*) AS tasks FROM tasks WHERE state = 'pending' AND jobId = ?1 AND (?2 IS NULL OR machine = ?2)
         GROUP BY machine ORDER BY machine`,
        r.jobId, r.machine ?? null,
      );
      for (const { machine, tasks } of changes) {
        // New positions, before the first or after the last ever handed out in this queue.
        const ends = this.queueEnds(machine);
        this.run(
          `UPDATE tasks SET queuePos = ?1 + s.n
           FROM (SELECT id, row_number() OVER (ORDER BY queuePos) AS n FROM tasks WHERE machine = ?2 AND state = 'pending' AND jobId = ?3) AS s
           WHERE tasks.id = s.id`,
          r.to === "front" ? ends.first - tasks - 1 : ends.last, machine, r.jobId,
        );
        this.advanceQueueEnd(machine, r.to === "front" ? "first" : "last", tasks);
      }
      return changes;
    });
  }

  /** The lowest and highest positions handed out so far in a machine's queue; before any, 1 and 0. */
  private queueEnds(machine: string): { first: number; last: number } {
    return this.get<{ first: number; last: number }>("SELECT first, last FROM queue_ends WHERE machine = ?", machine) ?? { first: 1, last: 0 };
  }

  /** Records that `n` (at least one) more positions were handed out at an end of a machine's queue. */
  private advanceQueueEnd(machine: string, end: "first" | "last", n: number): void {
    if (end === "first") {
      this.run("INSERT INTO queue_ends (machine, first) VALUES (?1, 1 - ?2) ON CONFLICT (machine) DO UPDATE SET first = first - ?2", machine, n);
    } else {
      this.run("INSERT INTO queue_ends (machine, last) VALUES (?1, ?2) ON CONFLICT (machine) DO UPDATE SET last = last + ?2", machine, n);
    }
  }

  /** What waits in each machine's queue, by job, the job first that has waited longest. */
  queues(): Map<string, MachineQueue> {
    const queues = new Map<string, MachineQueue>();
    for (const r of this.all<QueuedJob & { machine: string; cores: number }>(
      `SELECT machine, jobId, count(*) AS tasks, total(cores) AS cores, min(enqueuedAt) AS since FROM tasks
       WHERE state = 'pending' GROUP BY machine, jobId ORDER BY machine, since, jobId`,
    )) {
      const { machine, cores, ...job } = r;
      const q = queues.get(machine) ?? { tasks: 0, cores: 0, since: job.since, jobs: [] };
      q.tasks += job.tasks;
      q.cores += cores;
      q.since = Math.min(q.since, job.since);
      q.jobs.push(job);
      queues.set(machine, q);
    }
    return queues;
  }

  /**
   * A machine's queue in its order, as runs of tasks of one job whose indices
   * follow each other without a gap: at most `limit` runs, from the first task after queue
   * position `after` (from the start if not given). `tasks` counts the whole
   * queue, `tasksNotShown` the tasks after the runs; `next`, if there are any,
   * is the position to go on from. Positions stay with their tasks and are
   * never handed out twice: a later call shows tasks added or moved to the end
   * meanwhile, but not those moved to the front, and no longer those that
   * left the queue.
   */
  queueOrder(machine: string, limit: number, after?: number): { tasks: number; runs: QueueRun[]; tasksNotShown: number; next: number | null } {
    const runs: QueueRun[] = [];
    let tasksNotShown = 0;
    let next: number | null = null;
    for (const t of this.all<{ jobId: number; idx: number; cores: number; memoryMb: number; gpus: number; enqueuedAt: number; queuePos: number }>(
      "SELECT jobId, idx, cores, memoryMb, gpus, enqueuedAt, queuePos FROM tasks WHERE machine = ? AND state = 'pending' AND queuePos > ? ORDER BY queuePos",
      machine, after ?? Number.MIN_SAFE_INTEGER,
    )) {
      const run = runs.at(-1);
      if (tasksNotShown) {
        tasksNotShown++;
      } else if (run?.jobId === t.jobId && t.idx === run.lastIndex + 1) {
        run.tasks++;
        run.lastIndex = t.idx;
        run.cores = Math.max(run.cores, t.cores);
        run.memoryMb = Math.max(run.memoryMb, t.memoryMb);
        run.gpus = Math.max(run.gpus, t.gpus);
        run.since = Math.min(run.since, t.enqueuedAt);
        next = t.queuePos;
      } else if (runs.length < limit) {
        runs.push({ jobId: t.jobId, tasks: 1, firstIndex: t.idx, lastIndex: t.idx, cores: t.cores, memoryMb: t.memoryMb, gpus: t.gpus, since: t.enqueuedAt });
        next = t.queuePos;
      } else {
        tasksNotShown++;
      }
    }
    const tasks = this.get<{ n: number }>("SELECT count(*) AS n FROM tasks WHERE machine = ? AND state = 'pending'", machine)!.n;
    return { tasks, runs, tasksNotShown, next: tasksNotShown ? next : null };
  }

  /** The dispatcher begins to start a pending task. False if it is no longer pending. */
  startTask(id: number): boolean {
    return this.transaction(() => {
      const now = Date.now();
      const started = this.run(
        "UPDATE tasks SET state = 'running', placedAt = ?, startedAt = NULL, peakMemoryMb = NULL WHERE id = ? AND state = 'pending'",
        now, id,
      ).changes > 0;
      if (started) this.run("UPDATE jobs SET waitingSince = ? WHERE id = (SELECT jobId FROM tasks WHERE id = ?)", now, id);
      return started;
    });
  }

  /** The worker confirmed that the task's process exists. */
  confirmTaskStart(id: number): void {
    this.run("UPDATE tasks SET startedAt = ?, queuePos = NULL WHERE id = ? AND state = 'running' AND startedAt IS NULL", Date.now(), id);
  }

  recordTaskPeak(id: number, peakMemoryMb: number): void {
    this.run("UPDATE tasks SET peakMemoryMb = max(coalesce(peakMemoryMb, 0), ?) WHERE id = ?", peakMemoryMb, id);
  }

  /** The task exited; `stderrTail` is a text preview of the end of its stderr. */
  finishTask(id: number, exitCode: number, stderrTail: string | null = null): void {
    this.run(
      "UPDATE tasks SET state = ?, exitCode = ?, finishedAt = ?, stderrTail = ?, errorLine = ?, failureKey = ?, queuePos = NULL WHERE id = ? AND state = 'running'",
      exitCode === 0 ? "succeeded" : "failed", exitCode, Date.now(), stderrTail, lastLine(stderrTail),
      exitCode === 0 ? null : failureKey(exitCode, lastLine(stderrTail)), id,
    );
  }

  /**
   * The process or worker of a running task attempt is gone: the task is
   * lost and goes back to the global queue, for a new attempt that the
   * policy agent places again. With `kill`, whatever is left of this attempt
   * is killed once its worker is reachable again. Returns false, changing
   * nothing, if the task is no longer running this attempt, e.g. because it
   * was cancelled or already lost.
   */
  loseTask(attempt: { id: number; attempt: number }, opts: { kill: boolean }): boolean {
    return this.transaction(() => {
      const t = this.getTask(attempt.id);
      if (!t || t.state !== "running" || t.attempt !== attempt.attempt) return false;
      if (opts.kill) this.addKill(t.machine!, runDir(this.getJob(t.jobId)!, t));
      this.run(
        "UPDATE tasks SET state = 'queued', machine = NULL, queuePos = NULL, enqueuedAt = NULL, attempt = attempt + 1, placedAt = NULL, startedAt = NULL WHERE id = ?",
        t.id,
      );
      return true;
    });
  }

  /**
   * A start that was never sent to the worker: the task goes back to its
   * place in its machine's queue, which it kept while it was booked (nothing
   * moves a running task, and nothing else is given its place), so the
   * queue's order is as the agent left it.
   * False, changing nothing, if the task is no longer running this attempt.
   */
  putBack(attempt: { id: number; attempt: number }): boolean {
    return this.transaction(() => {
      const t = this.getTask(attempt.id);
      if (!t || t.state !== "running" || t.attempt !== attempt.attempt) return false;
      this.run("UPDATE tasks SET state = 'pending', attempt = attempt + 1, placedAt = NULL, startedAt = NULL WHERE id = ?", t.id);
      return true;
    });
  }

  /** Asks for a task attempt to be killed at the next poll of its worker. Ignored for a removed machine. */
  addKill(machine: string, dir: string): void {
    this.run(
      "INSERT OR IGNORE INTO pending_kills (machine, runDir) SELECT name, ? FROM machines WHERE name = ?",
      dir, machine,
    );
  }

  pendingKills(machine: string): string[] {
    return this.all<{ runDir: string }>("SELECT runDir FROM pending_kills WHERE machine = ?", machine).map((r) => r.runDir);
  }

  /** Machines on which a cancelled or lost attempt may still be running. */
  machinesWithKills(): string[] {
    return this.all<{ machine: string }>("SELECT DISTINCT machine FROM pending_kills").map((r) => r.machine);
  }

  clearKills(machine: string, runDirs: string[]): void {
    for (const d of runDirs) this.run("DELETE FROM pending_kills WHERE machine = ? AND runDir = ?", machine, d);
  }

  /**
   * Jobs that have had pending tasks for `waitMs` with none started, and
   * which were not reported within that time. Marks them as reported.
   */
  takeLongWaitingJobs(waitMs: number): number[] {
    const cutoff = Date.now() - waitMs;
    const ids = this.all<{ id: number }>(
      `SELECT j.id FROM jobs j
       WHERE j.cancelled = 0 AND j.waitingSince < ?1 AND coalesce(j.longWaitNotifiedAt, 0) < ?1
         AND EXISTS (SELECT 1 FROM tasks WHERE jobId = j.id AND state = 'pending')`,
      cutoff,
    ).map((r) => r.id);
    for (const id of ids) this.run("UPDATE jobs SET longWaitNotifiedAt = ? WHERE id = ?", Date.now(), id);
    return ids;
  }

  // ---- how a job is getting on

  jobProgress(jobId: number, now = Date.now()): JobProgress | undefined {
    const job = this.getJob(jobId);
    if (!job) return undefined;
    const counts: JobProgress["counts"] = {};
    for (const r of this.all<{ state: TaskState; n: number }>("SELECT state, count(*) AS n FROM tasks WHERE jobId = ? GROUP BY state", jobId)) {
      counts[r.state] = r.n;
    }

    const bucketMs = 10 * 60_000;
    const from = Math.floor(Math.max(job.createdAt, now - DAY) / bucketMs) * bucketMs;
    const byBucket = new Map(
      this.all<{ at: number; succeeded: number; failed: number }>(
        `SELECT finishedAt - finishedAt % ?1 AS at, sum(state = 'succeeded') AS succeeded, sum(state = 'failed') AS failed
         FROM tasks WHERE jobId = ?2 AND finishedAt >= ?3 AND state IN ('succeeded', 'failed') GROUP BY at`,
        bucketMs, jobId, from,
      ).map((r) => [r.at, r]),
    );
    const finished = [];
    for (let at = from; at <= now; at += bucketMs) finished.push(byBucket.get(at) ?? { at, succeeded: 0, failed: 0 });

    // The rate of the last hour, or of the job's life if it is younger.
    const window = Math.min(60 * 60_000, Math.max(now - job.createdAt, 1));
    const recent = this.get<{ n: number }>(
      "SELECT count(*) AS n FROM tasks WHERE jobId = ? AND finishedAt >= ? AND state IN ('succeeded', 'failed')",
      jobId, now - window,
    )!.n;
    const left = (counts.queued ?? 0) + (counts.pending ?? 0) + (counts.running ?? 0);
    const etaMs = job.cancelled || left === 0 ? 0 : recent > 0 ? Math.round((left / recent) * window) : null;

    const failureGroups = this.all<FailureGroup>(
      `SELECT failureKey AS key, min(exitCode) AS exitCode, min(errorLine) AS errorLine, count(*) AS tasks, max(finishedAt) AS lastAt FROM tasks
       WHERE jobId = ? AND state = 'failed' GROUP BY failureKey ORDER BY tasks DESC, lastAt DESC LIMIT ?`,
      jobId, FAILURE_GROUPS,
    );
    const allGroups = this.get<{ n: number }>(
      "SELECT count(DISTINCT failureKey) AS n FROM tasks WHERE jobId = ? AND state = 'failed'",
      jobId,
    )!.n;
    const otherFailures = {
      groups: allGroups - failureGroups.length,
      tasks: (counts.failed ?? 0) - failureGroups.reduce((n, g) => n + g.tasks, 0),
    };

    const SHOWN = 8;
    const byMachine = this.all<{ machine: string; running: number; failed: number }>(
      `SELECT machine, sum(state = 'running') AS running, sum(state = 'failed') AS failed FROM tasks
       WHERE jobId = ? AND machine IS NOT NULL AND state IN ('running', 'failed') GROUP BY machine
       ORDER BY running + failed DESC, machine`,
      jobId,
    );
    const rest = byMachine.slice(SHOWN);
    return {
      counts,
      bucketMs,
      finished,
      etaMs,
      failureGroups,
      otherFailures,
      machines: byMachine.slice(0, SHOWN),
      otherMachines: {
        machines: rest.length,
        running: rest.reduce((n, m) => n + m.running, 0),
        failed: rest.reduce((n, m) => n + m.failed, 0),
      },
    };
  }

  // ---- the cluster's use: now, in the past, and what needs attention

  /** Users with running or waiting tasks, those using the most cores first. */
  usageByUser(): UserUsage[] {
    return this.all<UserUsage>(
      `SELECT min(j.user) AS user,
         total(CASE WHEN t.state = 'running' THEN t.cores END) AS cores,
         total(CASE WHEN t.state = 'running' THEN t.gpus END) AS gpus,
         sum(t.state = 'running') AS running,
         sum(t.state IN ${WAITING}) AS waiting,
         count(DISTINCT t.jobId) AS jobs
       FROM tasks t JOIN jobs j ON j.id = t.jobId
       WHERE t.state IN ${LIVE} AND NOT (j.held = 1 AND t.state = 'queued')
       GROUP BY lower(j.user) ORDER BY cores DESC, waiting DESC, user`,
    );
  }

  /**
   * Records the use of the cluster and of its `machines` now, unless that was
   * done less than `USAGE_SAMPLE_MS` ago, and forgets samples older than
   * `USAGE_KEEP_MS`.
   */
  sampleUsage(machines: (MachineUse & { id: number })[], now = Date.now()): void {
    this.transaction(() => {
      const last = this.get<{ at: number | null }>("SELECT max(at) AS at FROM usage_samples")!.at;
      // A little early is fine: a timer set to the interval fires a little late or early.
      if (last !== null && now - last < USAGE_SAMPLE_MS * 0.9) return;
      this.addUsageSample(now, this.usageByUser(), machines);
      this.run("DELETE FROM usage_samples WHERE at < ?", now - USAGE_KEEP_MS);
    });
  }

  /** Records the use of each user and of each machine at `at`. */
  addUsageSample(at: number, users: Pick<UserUsage, "user" | "cores" | "running" | "waiting">[], machines: (MachineUse & { id: number })[]): void {
    this.transaction(() => {
      const sum = (of: (u: (typeof users)[number]) => number) => users.reduce((n, u) => n + of(u), 0);
      this.run("INSERT INTO usage_samples (at, running, waiting) VALUES (?, ?, ?)", at, sum((u) => u.running), sum((u) => u.waiting));
      const insert = this.prepare("INSERT INTO usage_by_user (at, user, cores, running, waiting) VALUES (?, ?, ?, ?, ?)");
      for (const u of users) insert.run(at, u.user, u.cores, u.running, u.waiting);
      const insertMachine = this.prepare("INSERT INTO machine_samples (at, machineId, usedCores, scheduledMemoryMb, load1, memoryInUseMb) VALUES (?, ?, ?, ?, ?, ?)");
      for (const m of machines) insertMachine.run(at, m.id, m.usedCores, m.scheduledMemoryMb, m.load1, m.memoryInUseMb);
    });
  }

  /** Samples since `since`, oldest first. */
  usageHistory(since: number): UsageSample[] {
    const samples = this.all<{ at: number; running: number; waiting: number }>(
      "SELECT * FROM usage_samples WHERE at >= ? ORDER BY at",
      since,
    ).map((s) => ({ ...s, cores: {} as Record<string, number> }));
    const byAt = new Map(samples.map((s) => [s.at, s]));
    for (const r of this.all<{ at: number; user: string; cores: number }>("SELECT at, user, cores FROM usage_by_user WHERE at >= ?", since)) {
      byAt.get(r.at)!.cores[r.user] = r.cores;
    }
    return samples;
  }

  /** The use of all machines, or of one, since `since`, oldest first. Cores and load have two decimals, memory is in whole MB. */
  machineHistory(since: number, machineId?: number): MachineHistory {
    const rows = this.all<MachineUse & { at: number; name: string }>(
      `SELECT s.at, m.name, round(s.usedCores, 2) AS usedCores, round(s.scheduledMemoryMb) AS scheduledMemoryMb,
         round(s.load1, 2) AS load1, round(s.memoryInUseMb) AS memoryInUseMb
       FROM machine_samples s JOIN machines m ON m.id = s.machineId
       WHERE s.at >= ? AND s.machineId = ifnull(?, s.machineId) ORDER BY s.at`,
      since, machineId ?? null,
    );
    const at = [...new Set(rows.map((r) => r.at))];
    const place = new Map(at.map((t, i) => [t, i]));
    const none = () => new Array<number | null>(at.length).fill(null);
    const machines = new Map<string, MachineHistory["machines"][string]>();
    for (const r of rows) {
      if (!machines.has(r.name)) machines.set(r.name, { usedCores: none(), scheduledMemoryMb: none(), load1: none(), memoryInUseMb: none() });
      const m = machines.get(r.name)!;
      const i = place.get(r.at)!;
      m.usedCores[i] = r.usedCores;
      m.scheduledMemoryMb[i] = r.scheduledMemoryMb;
      m.load1[i] = r.load1;
      m.memoryInUseMb[i] = r.memoryInUseMb;
    }
    return { at, machines: Object.fromEntries(machines) };
  }

  /** Jobs with tasks that failed since `since`, those with the most failures first. */
  failingJobs(since: number, limit: number): FailingJob[] {
    return this.all<FailingJob>(
      `SELECT t.jobId, jobs.user, jobs.name, ${JOB_INTENT} AS intent, count(*) AS failed, max(t.finishedAt) AS lastAt
       FROM tasks t JOIN jobs ON jobs.id = t.jobId
       WHERE t.state = 'failed' AND t.finishedAt >= ? GROUP BY t.jobId ORDER BY failed DESC, lastAt DESC LIMIT ?`,
      since, limit,
    );
  }

  /**
   * Jobs whose tasks wait in machines' queues with nothing running, and that
   * were reported for waiting long (see `takeLongWaitingJobs`) during this
   * wait: a report from before it began was about an earlier one.
   */
  waitingJobs(limit: number): WaitingJob[] {
    return this.all<Omit<WaitingJob, "waiting" | "taskResources">>(
      `SELECT jobs.id AS jobId, user, name, ${JOB_INTENT} AS intent, waitingSince AS since
       FROM jobs WHERE longWaitNotifiedAt > waitingSince AND ${JOB_STATE_SQL.pending} ORDER BY since LIMIT ?`,
      limit,
    ).map((job) => {
      const pending = this.tasksByState(job.jobId).filter((r) => r.state === "pending");
      return { ...job, waiting: pending.reduce((n, r) => n + r.n, 0), taskResources: resourceRange(pending)! };
    });
  }

  /**
   * What the policy agent changed since `since`, newest first: not how it
   * fills the machines' queues, which it does all the time, nor what it only
   * said.
   */
  agentActions(since: number, limit: number): AgentLogEntry[] {
    return this.all<Row>(
      "SELECT * FROM agent_log WHERE at >= ? AND action NOT IN ('enqueue', 'dequeue', 'reorder', 'send_message') ORDER BY id DESC LIMIT ?",
      since, limit,
    ).map(this.toAgentLogEntry);
  }

  // ---- memory history

  /**
   * What finished tasks tell about the memory use of those in machines'
   * queues or running: in the same job, and over the most recent `recent` of
   * any job.
   */
  memoryHistory({ runningOnly = false, groups, recent = 20 }: {
    /** Only for running tasks: what running tasks book. */
    runningOnly?: boolean;
    /** Only these programs, e.g. those a page lists, and no exact commands. */
    groups?: { jobId: number; fingerprint: string }[];
    recent?: number;
  } = {}): MemoryHistory {
    // By default for every pending and running task: starting pending tasks needs them all.
    const live = runningOnly ? "('running')" : "('pending', 'running')";
    return {
      programs: this.programMemory(live, groups, recent),
      commands: groups ? { sameJob: new Map(), anyJob: new Map() } : this.commandPeaks(live, recent),
    };
  }

  private programMemory(live: string, groups: { jobId: number; fingerprint: string }[] | undefined, recent: number): Learnt<ProgramMemory> {
    const pairs = groups
      ? "SELECT DISTINCT value ->> '$.jobId' AS jobId, value ->> '$.fingerprint' AS fingerprint FROM json_each(?1)"
      : `SELECT DISTINCT jobId, fingerprint FROM tasks WHERE state IN ${live}`;
    const given = groups ? JSON.stringify(groups) : null;
    // Each query starts from the few programs that still have work and looks
    // up their finished tasks through an index, rather than reading every
    // finished task: there may be hundreds of thousands. Within a job that
    // index is tasks_job_state, which holds all that is read here: only the
    // program's own finished tasks are visited, however many others the job has.
    const sameJob = new Map<string, ProgramMemory>();
    const inJob = `FROM tasks WHERE jobId = l.jobId AND fingerprint = l.fingerprint AND ${MEASURED}`;
    for (const r of this.all<{ jobId: number; fingerprint: string; peakMb: number | null; overrun: number }>(
      `SELECT l.jobId, l.fingerprint, (SELECT max(peakMemoryMb) ${inJob}) AS peakMb, (SELECT max(peakMemoryMb / memoryMb) ${inJob}) AS overrun
       FROM (${pairs}) l`,
      ...(groups ? [given] : []),
    )) {
      if (r.peakMb !== null) sameJob.set(`${r.jobId}|${r.fingerprint}`, { peakMb: r.peakMb, overrun: r.overrun });
    }
    const anyJob = new Map<string, ProgramMemory>();
    for (const r of this.all<{ fingerprint: string } & ProgramMemory>(
      `SELECT l.fingerprint, max(t.peakMemoryMb) AS peakMb, max(t.peakMemoryMb / t.memoryMb) AS overrun
       FROM (SELECT DISTINCT fingerprint FROM (${pairs})) l CROSS JOIN tasks t ON t.id IN (
         SELECT id FROM tasks WHERE fingerprint = l.fingerprint AND ${MEASURED} ORDER BY finishedAt DESC LIMIT ?2
       )
       GROUP BY l.fingerprint`,
      given, recent,
    )) {
      anyJob.set(r.fingerprint, { peakMb: r.peakMb, overrun: r.overrun });
    }
    return { sameJob, anyJob };
  }

  private commandPeaks(live: string, recent: number): Learnt<number> {
    const sameJob = new Map<string, number>();
    const anyJob = new Map<string, number>();
    // In a sweep hardly any command has run before: one lookup per live task
    // tells, and only those that have are looked at further. The index is
    // named because SQLite would otherwise read the whole job for `inJob`.
    // LIMIT 1 matters too: without it SQLite makes the EXISTS a join, and reads
    // every success of a command again for each live task that runs it.
    const completed = `tasks INDEXED BY tasks_completed_command WHERE commandKey = l.commandKey AND ${COMPLETED}`;
    for (const r of this.all<{ jobId: number; commandKey: string; inJob: number | null; inAnyJob: number }>(
      `SELECT l.jobId, l.commandKey,
         (SELECT max(peakMemoryMb) FROM ${completed} AND jobId = l.jobId) AS inJob,
         (SELECT max(peakMemoryMb) FROM (SELECT peakMemoryMb FROM ${completed} ORDER BY finishedAt DESC LIMIT ?)) AS inAnyJob
       FROM (SELECT DISTINCT jobId, commandKey FROM tasks l WHERE state IN ${live} AND EXISTS (SELECT 1 FROM ${completed} LIMIT 1)) l`,
      recent,
    )) {
      if (r.inJob !== null) sameJob.set(`${r.jobId}|${r.commandKey}`, r.inJob);
      anyJob.set(r.commandKey, r.inAnyJob);
    }
    return { sameJob, anyJob };
  }

  /** Declared against observed memory, for each program and declaration in the most recent jobs. */
  memoryGroups(limit: number): MemoryGroup[] {
    return this.all<MemoryGroup>(
      `SELECT t.jobId, j.user, t.fingerprint, t.memoryMb AS declaredMb, max(t.peakMemoryMb) AS observedPeakMb, count(*) AS tasks,
         (SELECT count(*) FROM tasks l WHERE l.jobId = t.jobId AND l.fingerprint = t.fingerprint AND l.memoryMb = t.memoryMb
            AND l.state IN ${LIVE}) AS liveTasks
       FROM tasks t JOIN jobs j ON j.id = t.jobId
       WHERE t.peakMemoryMb IS NOT NULL AND t.state IN ('succeeded', 'failed', 'running')
       GROUP BY t.jobId, t.fingerprint, t.memoryMb ORDER BY t.jobId DESC LIMIT ?`,
      limit,
    );
  }

  // ---- sessions and their messages

  /** A standalone session, opened by the user's first message; returns both. */
  startSession(user: string, first: Pick<Message, "text" | "token">): { sessionId: number; message: Message } {
    return this.transaction(() => {
      const sessionId = this.run("INSERT INTO sessions (user, status, createdAt) VALUES (?, 'open', ?)", user, Date.now()).id;
      return { sessionId, message: this.opens(sessionId, { author: user, ...first }) };
    });
  }

  /** Adds the words that open a session. */
  private opens(sessionId: number, m: Pick<Message, "author" | "token" | "text">): Message {
    const message = this.addMessage(sessionId, m);
    this.run("UPDATE sessions SET openingId = ? WHERE id = ?", message.id, sessionId);
    return message;
  }

  private toSession = (r: Row): Session => {
    const { openingId: _, ...session } = r;
    return { ...(session as unknown as Session), awaitingReply: !!r.awaitingReply };
  };

  private sessions(where: string, ...args: SQLInputValue[]): Session[] {
    return this.all<Row>(`SELECT ${SESSION_COLUMNS} FROM ${SESSIONS} WHERE ${where}`, ...args).map(this.toSession);
  }

  getSession(id: number): Session | undefined {
    return this.sessions("sessions.id = ?", id)[0];
  }

  /** Newest first. */
  listSessions(filter: { user?: string; kind?: SessionKind; status?: SessionStatus; awaitingReply?: boolean; limit: number }): Session[] {
    const kind = { standalone: "jobs.id IS NULL", job: "jobs.id IS NOT NULL" }[filter.kind ?? "standalone"];
    return this.sessions(
      `(?1 IS NULL OR sessions.user = ?1 COLLATE NOCASE) AND ${filter.kind ? kind : "1"} AND (?2 IS NULL OR sessions.status = ?2)
         AND ${filter.awaitingReply ? SESSION_AWAITS_REPLY : "1"} ORDER BY sessions.id DESC LIMIT ?3`,
      filter.user ?? null, filter.status ?? null, filter.limit,
    );
  }

  /** Standalone ones, oldest first. */
  openSessions(): Session[] {
    return this.sessions("sessions.status = 'open' ORDER BY sessions.id");
  }

  /** Those in force, oldest first. */
  lastingSessions(): Session[] {
    return this.sessions("sessions.status = 'lasting' ORDER BY sessions.id");
  }

  /**
   * The agent's answer to a standalone session, also in place of an earlier
   * one; one in force stays in force. False, changing nothing, if the session
   * cannot get it: it is over, or a job's.
   */
  resolveSession(id: number, status: "done" | "declined" | "lasting", resolution: string, runId: number, endsAt: number | null = null): boolean {
    return (
      this.run(
        `UPDATE sessions SET status = ?1, resolution = ?2, runId = ?3, resolvedAt = ?4, endsAt = ?5
         WHERE id = ?6 AND (status IN ('open', 'done', 'declined') OR (status = 'lasting' AND ?1 = 'lasting'))`,
        status, resolution, runId, Date.now(), endsAt, id,
      ).changes > 0
    );
  }

  /** An answered standalone session is open again; one in force stays so. */
  reopenSession(id: number): void {
    this.run(
      "UPDATE sessions SET status = 'open', resolution = NULL, runId = NULL, resolvedAt = NULL, endsAt = NULL WHERE id = ? AND status IN ('done', 'declined')",
      id,
    );
  }

  /** Takes a lasting session out of force, or an open one back. False, changing nothing, if it is neither. */
  endSession(id: number, status: "ended" | "withdrawn", reason: string): boolean {
    const from = status === "withdrawn" ? "('open', 'lasting')" : "('lasting')";
    return this.run(`UPDATE sessions SET status = ?, endedAt = ?, endReason = ? WHERE id = ? AND status IN ${from}`, status, Date.now(), reason, id).changes > 0;
  }

  /** Ends the lasting sessions whose end has come and returns them. */
  expireSessions(now: number): Session[] {
    const due = this.sessions("sessions.status = 'lasting' AND sessions.endsAt <= ?", now);
    for (const r of due) this.endSession(r.id, "ended", "its end has come");
    return due;
  }

  /** The words a session was opened with: what it was started with, or a job's intent. */
  private openingOf(sessionId: number): Message | undefined {
    const r = this.get<Row>("SELECT m.* FROM sessions s JOIN messages m ON m.id = s.openingId WHERE s.id = ?", sessionId);
    return r && this.toMessage(r);
  }

  /** The event that hands a job to the policy agent, with its intent. */
  jobSubmitted(job: Pick<Job, "id" | "user" | "sessionId">): PolicyEvent {
    const intent = this.openingOf(job.sessionId);
    return { type: "job_submitted", jobId: job.id, sessionId: job.sessionId, ...(intent && { messageId: intent.id }), user: job.user, intent: intent?.text ?? "" };
  }

  /** The event that hands a standalone session to the policy agent, with its first words. */
  sessionStarted(session: Pick<Session, "id" | "user">): PolicyEvent {
    const first = this.openingOf(session.id)!;
    return { type: "session_started", sessionId: session.id, messageId: first.id, user: session.user, text: first.text };
  }

  private toMessage = (r: Row): Message => ({ ...(r as unknown as Message), question: !!r.question });

  addMessage(sessionId: number, m: Pick<Message, "text"> & Partial<Pick<Message, "author" | "token" | "question" | "runId">>): Message {
    const { id } = this.run(
      "INSERT INTO messages (sessionId, author, token, text, question, runId, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      sessionId, m.author ?? null, m.token ?? null, m.text, m.question ? 1 : 0, m.runId ?? null, Date.now(),
    );
    return this.getMessage(id)!;
  }

  getMessage(id: number): Message | undefined {
    const r = this.get<Row>("SELECT * FROM messages WHERE id = ?", id);
    return r && this.toMessage(r);
  }

  /** Oldest first; with `latest` the last ones rather than the first, still oldest first. */
  listMessages(filter: MessageFilter & { limit: number; latest?: boolean }): Message[] {
    const where = ["id > ?"];
    const args: SQLInputValue[] = [filter.after ?? 0];
    if (filter.session !== undefined) (where.push("sessionId = ?"), args.push(filter.session));
    if (filter.user !== undefined) (where.push("(SELECT user FROM sessions WHERE sessions.id = sessionId) = ? COLLATE NOCASE"), args.push(filter.user));
    const found = this.all<Row>(`SELECT * FROM messages WHERE ${where.join(" AND ")} ORDER BY id ${filter.latest ? "DESC" : ""} LIMIT ?`, ...args, filter.limit);
    return (filter.latest ? found.reverse() : found).map(this.toMessage);
  }

  /** How many messages of a session were sent with API tokens since the last one from the website. */
  tokenMessages(sessionId: number): number {
    return this.get<{ n: number }>(
      `SELECT count(*) AS n FROM messages WHERE sessionId = ?1 AND token IS NOT NULL
         AND id > coalesce((SELECT max(id) FROM messages WHERE sessionId = ?1 AND author IS NOT NULL AND token IS NULL), 0)`,
      sessionId,
    )!.n;
  }

  /**
   * The messages of a session (?1) that a run (?2) has read: it was given the
   * events that carry them, or an earlier run was and has handled them. One
   * that only a failed attempt was given does not count: its job may have been
   * cancelled since, to take the text back. The words a session was opened
   * with count as read by a run that is under way, and by a finished one
   * that started after they came: the agent is shown them with the job or
   * the session wherever it sees that, also of one that came while the agent
   * was off. A finished run that started before had its prompt without them.
   * One that never finished, as the head stopped, counts as having had them.
   * Not so a cancelled job's intent: cancelling takes it back, as no run is
   * given its events any more. But for the run that cancelled it itself.
   */
  private static readonly READ =
    `SELECT json_extract(event, '$.messageId') FROM agent_events e
     WHERE json_extract(event, '$.sessionId') = ?1 AND json_extract(event, '$.messageId') IS NOT NULL
       AND (e.runId < ?2 OR EXISTS (SELECT 1 FROM agent_run_events WHERE eventId = e.id AND runId = ?2))
     UNION SELECT m.id FROM sessions s JOIN messages m ON m.id = s.openingId
     WHERE s.id = ?1
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.sessionId = s.id AND j.cancelled = 1 AND NOT EXISTS
         (SELECT 1 FROM agent_log l WHERE l.runId = ?2 AND l.action = 'cancel_job' AND json_extract(l.detail, '$.jobId') = j.id))
       AND m.at <= coalesce((SELECT CASE WHEN finishedAt IS NULL THEN NULL ELSE startedAt END FROM agent_runs WHERE id = ?2), ${Number.MAX_SAFE_INTEGER})`;

  /** Whether a user's message had been read by the time of a run. */
  wasRead(message: Message, runId: number): boolean {
    return this.get(`SELECT 1 WHERE ?3 IN (${Store.READ})`, message.sessionId, runId, message.id) !== undefined;
  }

  /** Whether a session has a user's message that a run has not read: it came during the run, or its event waits for a later one. */
  hasUnread(sessionId: number, runId: number): boolean {
    return this.get(`SELECT 1 FROM messages WHERE sessionId = ?1 AND author IS NOT NULL AND id NOT IN (${Store.READ})`, sessionId, runId) !== undefined;
  }

  // ---- wake-ups, the global note, params

  addWakeup(w: Pick<Wakeup, "at" | "repeat" | "note" | "reason" | "runId">): number {
    return this.run(
      "INSERT INTO wakeups (at, repeat, note, reason, runId, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
      w.at, w.repeat && JSON.stringify(w.repeat), w.note, w.reason, w.runId, Date.now(),
    ).id;
  }

  /** Cancels a pending wake-up; one that repeats is not due again. */
  cancelWakeup(id: number): boolean {
    return this.run("UPDATE wakeups SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id).changes > 0;
  }

  private toWakeup = (r: Row): Wakeup => ({ ...(r as unknown as Wakeup), repeat: r.repeat === null ? null : JSON.parse(r.repeat as string) });

  /** The next one first. */
  pendingWakeups(): Wakeup[] {
    return this.all<Row>("SELECT * FROM wakeups WHERE status = 'pending' ORDER BY at, id").map(this.toWakeup);
  }

  /**
   * The wake-ups whose time has come, as they were due. One that is due once
   * is marked as fired; one that repeats is due next at its first time after
   * `now`, in `timeZone`: after an outage it is due only once for the times it missed.
   */
  fireWakeups(now: number, timeZone: string): Wakeup[] {
    return this.transaction(() => {
      const due = this.pendingWakeups().filter((w) => w.at <= now);
      for (const w of due) {
        if (w.repeat) this.run("UPDATE wakeups SET at = ? WHERE id = ?", nextDue(w.repeat, now, timeZone), w.id);
        else this.run("UPDATE wakeups SET status = 'fired' WHERE id = ?", w.id);
      }
      return due;
    });
  }

  /** What the admins say about the whole cluster, in their words; may be empty. */
  getGlobalNote(): string {
    return (this.getParam("globalNote") as string | undefined) ?? "";
  }

  setGlobalNote(note: string): void {
    this.setParam("globalNote", note);
  }

  /** A stored JSON value: the scheduler's parameters, or a section of the admins' settings (settings.ts). */
  getParam(key: string): unknown {
    const row = this.get<{ value: string }>("SELECT value FROM params WHERE key = ?", key);
    return row && JSON.parse(row.value);
  }

  setParam(key: string, value: unknown): void {
    this.run("INSERT INTO params (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, JSON.stringify(value));
  }

  getParams(): SchedulerParams {
    return { ...DEFAULT_PARAMS, ...(this.getParam("scheduler") as Partial<SchedulerParams> | undefined) };
  }

  setParams(changes: Partial<SchedulerParams>): SchedulerParams {
    const params = { ...this.getParams(), ...changes };
    this.setParam("scheduler", params);
    return params;
  }

  // ---- audit log

  addAudit(user: string, key: string, oldValue: string, newValue: string): void {
    this.run("INSERT INTO audit_log (at, user, key, oldValue, newValue) VALUES (?, ?, ?, ?, ?)", Date.now(), user, key, oldValue, newValue);
  }

  /** Newest first. */
  listAudit(limit: number): AuditEntry[] {
    return this.all<AuditEntry>("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?", limit);
  }

  // ---- policy agent runs and log

  // ---- the policy agent: the events that wake it, its runs, and what it changed

  /**
   * Records an event for the agent. A new session or job that still waits for
   * it is not recorded again. Counts of tasks are added to those of the same
   * kind, job and machine that wait and that no run has been given yet: the
   * agent hears of thousands of tasks in a few lines.
   */
  addAgentEvent(event: PolicyEvent): void {
    const [key, id] = event.type === "session_started" ? ["sessionId", event.sessionId] : event.type === "job_submitted" ? ["jobId", event.jobId] : [];
    if (
      key &&
      this.get(`SELECT 1 FROM agent_events WHERE runId IS NULL AND json_extract(event, '$.${key}') = ? AND json_extract(event, '$.type') = ?`, id!, event.type)
    ) return;
    if (isCount(event)) {
      const waiting = this.get<{ id: number; event: string }>(
        `SELECT id, event FROM agent_events e WHERE runId IS NULL AND json_extract(event, '$.jobId') = ? AND json_extract(event, '$.type') = ?
           AND json_extract(event, '$.machine') IS ? AND NOT EXISTS (SELECT 1 FROM agent_run_events WHERE eventId = e.id)`,
        event.jobId, event.type, "machine" in event ? event.machine : null,
      );
      if (waiting) {
        this.run("UPDATE agent_events SET event = ? WHERE id = ?", JSON.stringify(addCounts(JSON.parse(waiting.event), event)), waiting.id);
        return;
      }
    }
    this.run("INSERT INTO agent_events (at, event) VALUES (?, ?)", Date.now(), JSON.stringify(event));
  }

  /**
   * The events the next run is given, oldest first. Call it between runs
   * only: of events that say the same it keeps the first, as the next run
   * sees the state after all of them; counts of tasks all add up. A
   * standalone session that a successful run has answered meanwhile needs no
   * other run. Left out are new standalone sessions and messages in them
   * that are over by now, and all about jobs that were cancelled but their
   * finished tasks: so a text that a provider refuses can be taken out of the
   * way, while the agent still hears of the room the tasks made.
   */
  takeAgentEvents(limit: number): AgentEvent[] {
    return this.transaction(() => {
      this.run(
        `DELETE FROM agent_events WHERE runId IS NULL AND json_extract(event, '$.type') NOT IN ${COUNTS}
           AND id NOT IN (SELECT min(id) FROM agent_events WHERE runId IS NULL GROUP BY event)`,
      );
      this.run(
        `UPDATE agent_events SET runId = (SELECT a.id FROM sessions x JOIN agent_runs a ON a.id = x.runId
           WHERE x.id = json_extract(event, '$.sessionId') AND a.finishedAt IS NOT NULL AND a.error IS NULL)
         WHERE runId IS NULL AND json_extract(event, '$.type') = 'session_started'`,
      );
      return this.all<Row>(
        `SELECT id, at, event FROM agent_events WHERE runId IS NULL
           AND NOT (json_extract(event, '$.type') <> 'tasks_finished'
             AND EXISTS (SELECT 1 FROM jobs WHERE jobs.id = json_extract(event, '$.jobId') AND cancelled = 1))
           AND NOT (json_extract(event, '$.type') IN ('session_started', 'message_posted')
             AND EXISTS (SELECT 1 FROM sessions WHERE sessions.id = json_extract(event, '$.sessionId') AND status IN ('withdrawn', 'ended')))
         ORDER BY id LIMIT ?`,
        limit,
      ).map((r) => ({
        id: r.id as number,
        at: r.at as number,
        event: JSON.parse(r.event as string),
      }));
    });
  }

  /** The runs since the last one that succeeded: failed attempts, and one that may be under way. */
  private static readonly SINCE_SUCCESS = "id > coalesce((SELECT max(id) FROM agent_runs WHERE finishedAt IS NOT NULL AND error IS NULL), 0)";

  startAgentRun(run: Pick<AgentRunDetail, "provider" | "model" | "instructions" | "prompt"> & { eventIds: number[] }): number {
    return this.transaction(() => {
      const { id } = this.run(
        `INSERT INTO agent_runs (startedAt, attempt, provider, model, instructions, prompt)
         VALUES (?, (SELECT count(*) + 1 FROM agent_runs WHERE ${Store.SINCE_SUCCESS}), ?, ?, ?, ?)`,
        Date.now(), run.provider, run.model, run.instructions, run.prompt,
      );
      for (const eventId of run.eventIds) this.run("INSERT INTO agent_run_events (runId, eventId) VALUES (?, ?)", id, eventId);
      return id;
    });
  }

  addAgentStep(runId: number, step: Omit<AgentStep, "at">): void {
    this.run(
      "INSERT INTO agent_steps (runId, step, at, reasoning, text, toolCalls, inputTokens, outputTokens) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      runId, step.step, Date.now(), step.reasoning, step.text, JSON.stringify(step.toolCalls), step.inputTokens, step.outputTokens,
    );
  }

  /** Ends a run. Only if it succeeded (no error) are its events handled; else they wait for the next attempt. */
  finishAgentRun(id: number, result: { summary: string } | { error: string }): void {
    this.transaction(() => {
      const { summary, error } = { summary: null, error: null, ...result };
      this.run("UPDATE agent_runs SET finishedAt = ?, summary = ?, error = ? WHERE id = ?", Date.now(), summary, error, id);
      if (error === null) this.run("UPDATE agent_events SET runId = ?1 WHERE id IN (SELECT eventId FROM agent_run_events WHERE runId = ?1)", id);
    });
  }

  /** Marks the runs a crash left unfinished as failed. */
  failUnfinishedAgentRuns(error: string): void {
    this.run("UPDATE agent_runs SET finishedAt = ?, error = ? WHERE finishedAt IS NULL", Date.now(), error);
  }

  /** The failed attempts since the last run that succeeded, if any; those with one of the errors `except` do not count. */
  agentFailures(...except: string[]): { since: number; attempts: number; error: string } | null {
    const failed = `FROM agent_runs WHERE ${Store.SINCE_SUCCESS} AND error IS NOT NULL AND error NOT IN (SELECT value FROM json_each(?1))`;
    const r = this.get<{ since: number | null; attempts: number; error: string }>(
      `SELECT min(finishedAt) AS since, count(*) AS attempts, (SELECT error ${failed} ORDER BY id DESC LIMIT 1) AS error ${failed}`,
      JSON.stringify(except),
    )!;
    return r.since === null ? null : { since: r.since, attempts: r.attempts, error: r.error };
  }

  /** Whether a run was given the event before. */
  wasTried(eventId: number): boolean {
    return this.get("SELECT 1 FROM agent_run_events WHERE eventId = ?", eventId) !== undefined;
  }

  /** What failed runs that were given any of these events had changed, oldest first. */
  changesOfFailedRuns(eventIds: number[]): AgentLogEntry[] {
    return this.all<Row>(
      `SELECT * FROM agent_log WHERE runId IN (
         SELECT re.runId FROM agent_run_events re JOIN agent_runs r ON r.id = re.runId
         WHERE r.error IS NOT NULL AND re.eventId IN (SELECT value FROM json_each(?))
       ) ORDER BY id`,
      JSON.stringify(eventIds),
    ).map(this.toAgentLogEntry);
  }

  /**
   * What the agent says about a session: what it changed in the runs that
   * were given events about it and in the one that answered it, which may
   * have found it by itself; and the summary of the one that answered it, or
   * if there is none, of the last one that was given an event about it.
   */
  agentAnswer(sessionId: number): { agentSummary: string | null; agentChanges: AgentLogEntry[] } {
    const events = "SELECT id FROM agent_events WHERE json_extract(event, '$.sessionId') = ?1";
    const answering = "SELECT runId FROM sessions WHERE id = ?1";
    const { summary } = this.get<{ summary: string | null }>(
      `SELECT coalesce(
         (SELECT summary FROM agent_runs WHERE id = (${answering})),
         (SELECT summary FROM agent_runs WHERE id = (SELECT max(runId) FROM agent_events WHERE id IN (${events})))
       ) AS summary`,
      sessionId,
    )!;
    const changes = this.all<Row>(
      `SELECT * FROM agent_log WHERE runId IN (SELECT runId FROM agent_run_events WHERE eventId IN (${events}) UNION ${answering}) ORDER BY id`,
      sessionId,
    );
    return { agentSummary: summary, agentChanges: changes.map(this.toAgentLogEntry) };
  }

  /** The changes that may have been made because of a session, oldest first: those of `agentAnswer`, and later ones whose reason names it ("session 3"). */
  changesForSession(sessionId: number): AgentLogEntry[] {
    const named = new RegExp(`session\\s*#?${sessionId}(?!\\d)`, "i");
    const byId = new Map(this.agentAnswer(sessionId).agentChanges.map((c) => [c.id, c]));
    for (const r of this.all<Row>("SELECT * FROM agent_log WHERE reason LIKE '%session%' || ? || '%'", String(sessionId))) {
      if (named.test(r.reason as string)) byId.set(r.id as number, this.toAgentLogEntry(r));
    }
    return [...byId.values()].sort((a, b) => a.id - b.id);
  }

  /** Whether the agent may have changed something because of a session, not only said something, or may be about to: a run in progress may have read it. */
  mayHaveActedOn(sessionId: number): boolean {
    return this.get("SELECT 1 FROM agent_runs WHERE finishedAt IS NULL") !== undefined || this.changesForSession(sessionId).some((c) => c.action !== "send_message");
  }

  /** The columns of a run as listed: without what it was given, which may be long. */
  private static readonly RUN_COLUMNS = `id, startedAt, finishedAt, attempt, provider, model, summary, error,
    (SELECT sum(inputTokens) FROM agent_steps WHERE runId = agent_runs.id) AS inputTokens,
    (SELECT sum(outputTokens) FROM agent_steps WHERE runId = agent_runs.id) AS outputTokens`;

  private toAgentRun = (r: Row): AgentRun => ({
    ...(r as unknown as Omit<AgentRun, "events" | "changes">),
    events: this.all<{ event: string }>(
      "SELECT event FROM agent_run_events JOIN agent_events ON agent_events.id = eventId WHERE agent_run_events.runId = ? ORDER BY eventId",
      r.id as number,
    ).map((e) => JSON.parse(e.event)),
    changes: this.agentLog(r.id as number),
  });

  getAgentRun(id: number): AgentRunDetail | undefined {
    const r = this.get<Row>(`SELECT ${Store.RUN_COLUMNS}, instructions, prompt FROM agent_runs WHERE id = ?`, id);
    if (!r) return undefined;
    const steps = this.all<Row>("SELECT step, at, reasoning, text, toolCalls, inputTokens, outputTokens FROM agent_steps WHERE runId = ? ORDER BY step", id);
    return {
      ...(this.toAgentRun(r) as Omit<AgentRunDetail, "steps">),
      steps: steps.map((s) => ({ ...(s as unknown as AgentStep), toolCalls: JSON.parse(s.toolCalls as string) })),
    };
  }

  private agentRunWhere({ job, user, session }: AgentRunFilter): { where: string; args: SQLInputValue[] } {
    const conditions = ["1"];
    const args: SQLInputValue[] = [];
    /** Runs given an event, or with a change, whose JSON matches; the condition is written for `COLUMN`. */
    const about = (condition: string, value: SQLInputValue) => {
      const on = (column: string) => condition.replaceAll("COLUMN", column);
      conditions.push(`id IN (
        SELECT re.runId FROM agent_run_events re JOIN agent_events e ON e.id = re.eventId WHERE ${on("event")}
        UNION SELECT runId FROM agent_log WHERE ${on("detail")})`);
      args.push(value, value);
    };
    if (job !== undefined) about("json_extract(COLUMN, '$.jobId') = ?", job);
    if (session !== undefined) about("json_extract(COLUMN, '$.sessionId') = ?", session);
    // What is about a job or a session may not name its owner.
    if (user !== undefined) {
      about(
        `coalesce(json_extract(COLUMN, '$.user'), (SELECT user FROM jobs WHERE jobs.id = json_extract(COLUMN, '$.jobId')),
           (SELECT user FROM sessions WHERE sessions.id = json_extract(COLUMN, '$.sessionId'))) = ? COLLATE NOCASE`,
        user,
      );
    }
    return { where: conditions.join(" AND "), args };
  }

  /** Newest first. */
  listAgentRuns(filter: AgentRunFilter & { limit: number; offset?: number }): AgentRun[] {
    const { where, args } = this.agentRunWhere(filter);
    return this.all<Row>(`SELECT ${Store.RUN_COLUMNS} FROM agent_runs WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`, ...args, filter.limit, filter.offset ?? 0)
      .map(this.toAgentRun);
  }

  countAgentRuns(filter: AgentRunFilter): number {
    const { where, args } = this.agentRunWhere(filter);
    return this.get<{ n: number }>(`SELECT count(*) AS n FROM agent_runs WHERE ${where}`, ...args)!.n;
  }

  private toAgentLogEntry = (r: Row): AgentLogEntry => ({ ...(r as unknown as AgentLogEntry), detail: JSON.parse(r.detail as string) });

  logAgentAction(runId: number, action: string, detail: unknown, reason: string): void {
    this.run(
      "INSERT INTO agent_log (runId, at, action, detail, reason) VALUES (?, ?, ?, ?, ?)",
      runId, Date.now(), action, JSON.stringify(detail), reason,
    );
  }

  /** What the agent changed in one run, oldest first. */
  agentLog(runId: number): AgentLogEntry[] {
    return this.all<Row>("SELECT * FROM agent_log WHERE runId = ? ORDER BY id", runId).map(this.toAgentLogEntry);
  }
}
