import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync } from "node:fs";
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { addressKey, NOTHING_KEPT, type KeptOutput, type Login, type PartitionSize } from "./executor/types.ts";
import { addCounts, COUNT_EVENTS, isCount, type PolicyEvent } from "./policy/events.ts";
import { nextDue, type Repeat } from "./recurrence.ts";
import { DEFAULT_PARAMS, type Resources, type SchedulerParams } from "./scheduler.ts";

/** The oldest version of the database that slaim still converts. The first release, v0.1.0, has version 15. */
export const OLDEST_SCHEMA_VERSION = 14;

/**
 * The steps that make a database of an earlier version what SCHEMA says: the
 * first makes version 15 of OLDEST_SCHEMA_VERSION, each other one the next
 * version of the one before it. All rows of the tables stay.
 *
 * A change of SCHEMA that an existing database does not get by itself, or that
 * the slaim from before could not work with, needs a step at the end of this
 * list, which also raises SCHEMA_VERSION. Never change or remove a step: with
 * them all, any later slaim converts any database since the first release.
 *
 * A new table or index alone needs no step: SCHEMA runs after the steps, and
 * whenever a database is opened, and the slaim from before leaves it alone. So a
 * database may lack one that came that way. A step that alters such a table must
 * therefore first make it if it is missing, as it was before the step; one that
 * drops such an index must not fail if there is none.
 */
const STEPS = [
  // To 15: how long Slurm is asked to let a task run is now also the policy
  // agent's to decide. It has decided it for none of the tasks that are there.
  "ALTER TABLE tasks ADD COLUMN askMinutes INTEGER;",
  // To 16: the name of an attempt's directory ends in a random tag. Those that
  // are there have none, and keep their names.
  "ALTER TABLE tasks ADD COLUMN runTag TEXT;",
  // To 17: named Slurm clusters. Bind compatible registrations after creating the cluster table.
  "ALTER TABLE machines ADD COLUMN cluster TEXT REFERENCES slurm_clusters(name);",
  // To 18: more is kept of what a failed task printed, and failures are grouped by what is alike in their lines
  // (Store.groupFailures). Of the failed tasks that are there no more is known.
  `ALTER TABLE tasks ADD COLUMN stderrHead TEXT;
   ALTER TABLE tasks ADD COLUMN stderrBytes INTEGER;
   ALTER TABLE tasks ADD COLUMN stdoutTail TEXT;
   ALTER TABLE tasks ADD COLUMN stdoutBytes INTEGER;`,
  // To 19: the policy agent marks a message that somebody has to act on. It marked none of those that are there.
  "ALTER TABLE messages ADD COLUMN needsAction INTEGER NOT NULL DEFAULT 0;",
  // To 20: some runs write a briefing instead of making decisions. None of those that are there did.
  "ALTER TABLE agent_runs ADD COLUMN briefs INTEGER REFERENCES jobs(id);",
  // To 21: a job has many briefings, each on some of its tasks. The one that each job had is that of all its tasks with an estimate.
  `CREATE TABLE IF NOT EXISTS briefings (jobId INTEGER PRIMARY KEY REFERENCES jobs(id), runId INTEGER NOT NULL REFERENCES agent_runs(id),
     at INTEGER NOT NULL, estimate TEXT NOT NULL, notes TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS task_briefings (taskId INTEGER PRIMARY KEY REFERENCES tasks(id), attempt INTEGER NOT NULL,
     kind TEXT NOT NULL, memoryMb REAL, basis TEXT NOT NULL);
   ALTER TABLE briefings RENAME TO briefings_before;
   CREATE TABLE briefings (id INTEGER PRIMARY KEY AUTOINCREMENT, jobId INTEGER NOT NULL REFERENCES jobs(id),
     runId INTEGER NOT NULL REFERENCES agent_runs(id), at INTEGER NOT NULL, estimate TEXT NOT NULL, notes TEXT NOT NULL);
   INSERT INTO briefings (jobId, runId, at, estimate, notes) SELECT jobId, runId, at, estimate, notes FROM briefings_before ORDER BY at;
   DROP TABLE briefings_before;
   ALTER TABLE task_briefings ADD COLUMN briefingId INTEGER REFERENCES briefings(id);
   ALTER TABLE task_briefings ADD COLUMN givenTo INTEGER REFERENCES agent_runs(id);
   UPDATE task_briefings SET briefingId = (SELECT b.id FROM tasks t CROSS JOIN briefings b ON b.jobId = t.jobId WHERE t.id = taskId);
   DROP INDEX IF EXISTS task_events_sent_back_job;`,
];

/** Kept in the file as SQLite's `user_version`, which is 0 in those from before versions were counted. */
export const SCHEMA_VERSION = OLDEST_SCHEMA_VERSION + STEPS.length;

/** Why a task's state changed, as its history has it. */
export const TASK_EVENT_REASONS = [
  "submitted",
  /** By the policy agent, in a machine's queue; and taken back from there. */
  "enqueued", "dequeued",
  /** Back in the global queue from a machine's: the machine was removed, or can no longer hold what is booked for the task. */
  "machine_removed", "too_large",
  /** The same: its owner's account on the cluster does not work there any more. */
  "access_lost",
  "started",
  /** On a partition of a Slurm cluster, once its input files are there; `started` follows when Slurm has started it. */
  "handed_to_slurm",
  /** Back at its place in the machine's queue: the machine could no longer take it when the start was to be sent. */
  "start_not_sent",
  /** Back in the global queue after an attempt: it could not be started, it was stopped as the machine ran short of memory, its machine stopped answering, or its process vanished. */
  "start_failed", "low_memory", "machine_lost", "process_gone",
  /** The same: Slurm ended it, as its time was up, or for using more memory than was booked for it. */
  "time_limit", "memory_limit",
  "exited",
  /** Failed without having run: an input file it names was not uploaded. */
  "input_missing",
  "cancelled",
] as const;
export type TaskEventReason = (typeof TASK_EVENT_REASONS)[number];

/**
 * In SQL: after such an event the policy agent has something to learn from the
 * task's history before it places it again. The removal of a machine says nothing of the task.
 */
const SENT_BACK = "reason IN ('start_failed', 'low_memory', 'machine_lost', 'process_gone', 'time_limit', 'memory_limit', 'too_large', 'access_lost')";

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
CREATE TABLE IF NOT EXISTS slurm_clusters (
  name TEXT PRIMARY KEY,
  settings TEXT NOT NULL                    -- JSON (SlurmCluster without its name)
);
CREATE TABLE IF NOT EXISTS machines (
  cluster TEXT REFERENCES slurm_clusters(name), -- null for standalone or ungrouped legacy registrations
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- never reused: tells a registration from a later one of the same name
  name TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  port INTEGER,
  sshUser TEXT,                             -- null for a partition of a Slurm cluster, where each user has an account of their own
  slurm TEXT,                               -- JSON (Partition); null for a machine that slaim runs tasks on itself
  workDir TEXT NOT NULL,                    -- see Machine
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
CREATE TABLE IF NOT EXISTS slurm_accounts ( -- users' own accounts on Slurm clusters, by cluster (formerly by login address)
  user TEXT NOT NULL COLLATE NOCASE REFERENCES users(login) ON DELETE CASCADE,
  address TEXT NOT NULL,                    -- cluster name or legacy address
  username TEXT NOT NULL,
  account TEXT,                             -- whom Slurm charges; null: as the cluster has it
  PRIMARY KEY (user, address)
);
CREATE TABLE IF NOT EXISTS slurm_transfers (
  user TEXT NOT NULL COLLATE NOCASE,
  address TEXT NOT NULL,
  checkId TEXT NOT NULL,                    -- only the latest check may update the proof
  verifiedAt INTEGER,                       -- independent of Slurm submission and polling
  PRIMARY KEY (user, address),
  FOREIGN KEY (user, address) REFERENCES slurm_accounts(user, address) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS slurm_access (   -- how the last look at such an account on one of the cluster's partitions ended; none before the first
  user TEXT NOT NULL COLLATE NOCASE REFERENCES users(login) ON DELETE CASCADE,
  machineId INTEGER NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  error TEXT,                               -- null: the user's tasks may start there
  checkedAt INTEGER NOT NULL,
  PRIMARY KEY (user, machineId)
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
  defaultInputs TEXT NOT NULL DEFAULT '{}', -- the same for inputs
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
  inputs TEXT NOT NULL DEFAULT '{}', -- JSON; the files to put in its directory: the path of each among the job's uploads, by name
  fingerprint TEXT NOT NULL,       -- names the program, whatever its argument values
  commandKey TEXT NOT NULL,        -- names the exact command, environment and inputs
  state TEXT NOT NULL DEFAULT 'queued', -- see TaskState
  machine TEXT,                    -- pending: in whose queue; running and finished: where it ran last
  queuePos INTEGER,                -- pending: its place in the machine's queue, the lowest first, its own (queue_ends); running: the place it had, until the start is sent
  enqueuedAt INTEGER,              -- pending: since when
  attempt INTEGER NOT NULL DEFAULT 0,
  runTag TEXT,                     -- the random part of the name of this attempt's directory (runDir); null: it has not begun, or did so before version 16
  exitCode INTEGER,
  peakMemoryMb REAL,
  placedAt INTEGER,                -- the dispatcher began to start it; on a partition: it was sent to Slurm
  startedAt INTEGER,               -- the worker confirmed the start; on a partition: Slurm started it
  finishedAt INTEGER,
  stderrTail TEXT,                 -- text decoded from the end of stderr, read when the task exited
  errorLine TEXT,                  -- the last line of that; of a task that failed without having run, why
  failureKey TEXT,                 -- of a failed task: names its group, by exit code and what is alike in that line
  bookedMemoryMb REAL,             -- set aside for it on its machine, as the policy agent decided when it put it in the machine's queue; null while queued
  askMinutes INTEGER,              -- on a partition of a Slurm cluster: how long Slurm is to let it run, if the policy agent decided that then; null: it did not
  node TEXT,                       -- on a partition of a Slurm cluster: the node on which it runs or ran, once known
  slurmReason TEXT,                -- this and the next one count only while it waits in Slurm: why, in Slurm's words
  slurmStartsAt INTEGER,           -- and when Slurm expects to start it
  takeBackUntil INTEGER,           -- the last answer of Slurm was that it waits there, and counts until then (Store.dequeue); null: there was none, or another
  stderrHead TEXT,                 -- this and the next ones only of a task that exited with an error, and not of one from before version 18 (KeptOutput)
  stderrBytes INTEGER,
  stdoutTail TEXT,
  stdoutBytes INTEGER
);
-- Holds all that is read of each task to sum up a job (Store.tasksByState) or
-- what its tasks were seen to use (Store.taskPeaks).
CREATE INDEX IF NOT EXISTS tasks_job_state ON tasks(jobId, state, fingerprint, memoryMb, peakMemoryMb, cores, gpus, diskMb);
CREATE INDEX IF NOT EXISTS tasks_job_finished ON tasks(jobId, finishedAt);
-- Holds all that is read of each task to tell where a job's tasks fail and where they succeed (Store.failures, Store.countSucceeded).
CREATE INDEX IF NOT EXISTS tasks_job_ended ON tasks(jobId, state, machine, failureKey, finishedAt) WHERE state = 'succeeded' OR state = 'failed';
CREATE INDEX IF NOT EXISTS tasks_state_finished ON tasks(state, finishedAt);
CREATE INDEX IF NOT EXISTS tasks_machine_state ON tasks(machine, state);
-- The global queue of each job, in submission order (Store.enqueue), and each machine's queue in its order.
CREATE INDEX IF NOT EXISTS tasks_queued ON tasks(jobId, idx) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS tasks_pending ON tasks(machine, queuePos, jobId, cores, enqueuedAt) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS tasks_fingerprint ON tasks(fingerprint, finishedAt);
-- How long exact commands took that ran to the end (Store.expected).
CREATE INDEX IF NOT EXISTS tasks_succeeded_command ON tasks(commandKey, finishedAt, startedAt) WHERE state = 'succeeded';
CREATE TABLE IF NOT EXISTS task_events (  -- each change of a task's state, one row for good; none for what came before they were recorded
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  taskId INTEGER NOT NULL REFERENCES tasks(id),
  jobId INTEGER NOT NULL,          -- its job, to find a job's by
  attempt INTEGER NOT NULL,        -- which it is about: of one that ended, that one
  at INTEGER NOT NULL,
  state TEXT NOT NULL,             -- the state it entered, see TaskState
  reason TEXT NOT NULL,            -- see TASK_EVENT_REASONS
  machine TEXT,                    -- where it was put, ran or waited
  runId INTEGER REFERENCES agent_runs(id), -- the run in which the policy agent did it, if it did
  agentReason TEXT,                -- why, in the agent's words
  bookedMemoryMb REAL,             -- for it there
  memoryMb REAL,                   -- what it used at that moment, if it was stopped for memory
  peakMemoryMb REAL,               -- the most it was seen to use in this attempt
  freeMemoryMb REAL,               -- as the machine last measured; this and the next one if it began or ceased to run
  runningTasks INTEGER,            -- slaim's on that machine, itself among them
  ranMs INTEGER,                   -- since its start was confirmed
  exitCode INTEGER,
  node TEXT,                       -- this and the next ones only on a partition of a Slurm cluster: where it runs or ran
  askedMinutes INTEGER,            -- the time that Slurm was asked for, when it was handed over; null: no limit, or not recorded
  expectedWaitMs INTEGER,          -- how long it was expected then to wait in Slurm; null: Slurm had not said
  waitedMs INTEGER                 -- how long it did, once Slurm has started it
);
CREATE INDEX IF NOT EXISTS task_events_task ON task_events(taskId, id);
-- Those that call for another look at the task (Store.waitingByKind), and how often a job's were stopped for memory (Store.taskPeaks).
CREATE INDEX IF NOT EXISTS task_events_sent_back ON task_events(taskId, reason) WHERE ${SENT_BACK};
CREATE INDEX IF NOT EXISTS task_events_low_memory ON task_events(jobId, taskId) WHERE reason IN ('low_memory', 'memory_limit');
-- How often a job's tasks ran out of time, and where (Store.countOutOfTime, Store.taskDurationsByMachine).
CREATE INDEX IF NOT EXISTS task_events_time_limit ON task_events(jobId, machine) WHERE reason = 'time_limit';
CREATE INDEX IF NOT EXISTS task_events_waited ON task_events(machine, at) WHERE waitedMs IS NOT NULL;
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
  needsAction INTEGER NOT NULL DEFAULT 0, -- the agent says that somebody has to do something, e.g. on a machine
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
  error TEXT,                               -- null once finished: the run succeeded
  briefs INTEGER REFERENCES jobs(id)        -- the run wrote a briefing on this job's waiting tasks (policy/briefer.ts); null: it was the policy agent's own
);
CREATE INDEX IF NOT EXISTS agent_runs_briefs ON agent_runs(briefs) WHERE briefs IS NOT NULL;
CREATE TABLE IF NOT EXISTS briefings (      -- each on some waiting tasks of a job
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  jobId INTEGER NOT NULL REFERENCES jobs(id),
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  at INTEGER NOT NULL,                      -- when the run began: of what has happened since it may know nothing
  estimate TEXT NOT NULL,                   -- the SELECT that gave each task its row in task_briefings
  notes TEXT NOT NULL                       -- JSON: [{kind, text}]
);
CREATE INDEX IF NOT EXISTS briefings_job ON briefings(jobId, at);
CREATE TABLE IF NOT EXISTS task_briefings ( -- what the latest briefing that was about a task said of it
  taskId INTEGER PRIMARY KEY REFERENCES tasks(id),
  attempt INTEGER NOT NULL,                 -- it holds for this one only: of a task that came back since, it does not know why
  kind TEXT NOT NULL,
  memoryMb REAL,                            -- what the task is estimated to need; null if nothing told it
  basis TEXT NOT NULL,                      -- what that goes by, in the model's words
  briefingId INTEGER REFERENCES briefings(id), -- null: several attempts at a briefing failed, and the policy agent is given the task without
  givenTo INTEGER REFERENCES agent_runs(id)   -- the last run of the policy agent that was given the task since; null: none yet
);
CREATE TABLE IF NOT EXISTS agent_steps (    -- the model's answers in a run, each written as soon as its tools have run
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  step INTEGER NOT NULL,                    -- from 1
  at INTEGER NOT NULL,
  reasoning TEXT,                           -- null if the provider returned none
  text TEXT NOT NULL,
  toolCalls TEXT NOT NULL,                  -- JSON: [{tool, input, output} or {tool, input, error}]
  inputTokens INTEGER,                      -- all of the input; the next two are parts of it
  cachedInputTokens INTEGER,                -- read from the provider's cache
  cacheWriteTokens INTEGER,                 -- written to it
  outputTokens INTEGER,
  costUsd REAL,                             -- at the prices of that moment; null if it cannot be told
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
  waitingCores REAL,               -- this and the next one only of a partition: how many of usedCores belong to tasks that waited in Slurm
  takenCores INTEGER,              -- by anybody, as Slurm said last; null: it had not said for a while
  PRIMARY KEY (at, machineId)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS sources (     -- services from which slaim fetches work for a user (see sources.ts)
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL COLLATE NOCASE REFERENCES users(login) ON DELETE CASCADE,
  name TEXT NOT NULL,
  url TEXT NOT NULL,               -- the base address, without a slash at its end
  token TEXT NOT NULL,             -- what slaim shows there; never given out
  paused INTEGER NOT NULL DEFAULT 0,
  contactAt INTEGER,               -- when it last answered a call as it should
  errors TEXT NOT NULL DEFAULT '{}', -- JSON: by call, why the last one failed; without those that went well
  createdAt INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS source_jobs ( -- the jobs in which slaim runs what sources gave it
  jobId INTEGER PRIMARY KEY REFERENCES jobs(id),
  sourceId INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  key TEXT NOT NULL,               -- the source's name for the job; once this one takes no more tasks, another one gets it
  files TEXT NOT NULL DEFAULT '{}', -- JSON: the SHA-256 of each file that was fetched for it, by path
  givenAt INTEGER NOT NULL         -- when the source last gave a run for it
);
CREATE INDEX IF NOT EXISTS source_jobs_key ON source_jobs(sourceId, key);
CREATE TABLE IF NOT EXISTS source_runs ( -- what sources gave slaim; kept, so that nothing is taken twice
  id INTEGER PRIMARY KEY AUTOINCREMENT, -- never used again: an answer about a run may come after its source was removed
  sourceId INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  runId TEXT NOT NULL,             -- the source's name for the run
  taskId INTEGER UNIQUE REFERENCES tasks(id), -- null: refused
  refusal TEXT,                    -- why it was refused
  results TEXT NOT NULL,           -- JSON: the names of the files that the source wants
  settledAt INTEGER,               -- when the source was told the run's end, or said that it is no longer slaim's; null: neither yet
  UNIQUE (sourceId, runId)
);
CREATE INDEX IF NOT EXISTS source_runs_open ON source_runs(sourceId, id) WHERE settledAt IS NULL;
CREATE INDEX IF NOT EXISTS source_runs_taken ON source_runs(sourceId, id, taskId) WHERE taskId IS NOT NULL;
CREATE TABLE IF NOT EXISTS webhooks (    -- where users want to be told what happens (see notifier.ts)
  user TEXT PRIMARY KEY COLLATE NOCASE REFERENCES users(login) ON DELETE CASCADE,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,            -- with which slaim signs; a new one with each address
  deliveredAt INTEGER,             -- when it last took something
  error TEXT                       -- why the last attempt failed; null: it did not
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mail_addresses (
  user TEXT PRIMARY KEY COLLATE NOCASE REFERENCES users(login) ON DELETE CASCADE,
  address TEXT,                    -- to which the user's mail goes; null: none is confirmed
  sentAt INTEGER,                  -- when the last one went out
  error TEXT,                      -- why the last one did not; null: it did
  asked TEXT,                      -- an address that the user has yet to confirm
  askedCode TEXT,                  -- SHA-256 of the code that was sent there
  askedAt INTEGER
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS notices (     -- what users are still to be told: a message of the policy agent's, or the end of a job
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL COLLATE NOCASE REFERENCES users(login) ON DELETE CASCADE,
  channel TEXT NOT NULL,           -- 'webhook' | 'mail'
  messageId INTEGER REFERENCES messages(id),
  jobId INTEGER REFERENCES jobs(id),
  ended TEXT,                      -- of a job's end: its state and taskCounts then, as JSON; it can still be cancelled afterwards
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notices_user ON notices(channel, user, id);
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

/** Of a machine that is one partition of a Slurm cluster: how jobs are given to it, as an admin entered it. */
export interface Partition {
  /** Its name in Slurm. */
  partition: string;
  /** The login on another machine through which the head gets to the login node; null if it needs none. */
  jumpHost: Login | null;
  /** A line of shell that makes Slurm's commands available; null if none is needed. */
  setup: string | null;
  /** Further arguments for `sbatch`; null for none. */
  sbatchArgs: string | null;
  /** What Slurm last said of it; null until it was first asked. */
  size: PartitionSize | null;
}

/** A user's own account on a Slurm cluster. */
export interface SlurmAccount {
  user: string;
  /** Cluster name. Older clusters keep their login address as their name. */
  address: string;
  username: string;
  /** The Slurm account that their jobs are charged to; null: as the cluster has it. */
  account: string | null;
}

/** What slaim wants of a task source all the time: work, to keep what it has, and to tell what came of it. Each takes one or more calls. It also asks for the files of the work, but only once a run needs them. */
export type SourceCall = "claim" | "renew" | "report";

/** A service from which slaim fetches work for a user (see sources.ts). */
export interface Source {
  id: number;
  user: string;
  name: string;
  /** The base address, without a slash at its end. */
  url: string;
  token: string;
  /** Nothing new is taken from it. */
  paused: boolean;
  /** When it last answered a call as it should; null: never. */
  contactAt: number | null;
  /** Why it last failed, for what did. Why a file could not be had is only told to the source, with the run that it was for. */
  errors: Partial<Record<SourceCall, string>>;
  createdAt: number;
}

/** A piece of work that a source gave slaim, and that is not settled between them yet. */
export interface SourceRun {
  id: number;
  /** The source's name for it. */
  runId: string;
  /** The source's name for the job that it is from; null for a refused run. */
  job: string | null;
  /** Null for one that slaim refused, as `refusal` says. */
  taskId: number | null;
  refusal: string | null;
  /** The names of the files that the source wants. */
  results: string[];
  /** The task's; null for a refused run. */
  state: TaskState | null;
}

/** Such an account on one of the cluster's partitions. */
export interface SlurmAccess extends SlurmAccount {
  /** Why the user's tasks may not start there. */
  error: string | null;
  /** Null: not looked at yet, so they may not start there either. */
  checkedAt: number | null;
}

/** Whether the tasks of the user whose access it is may start there. */
export const accessWorks = (a: Pick<SlurmAccess, "error" | "checkedAt">): boolean => a.checkedAt !== null && a.error === null;

/** No administrator-chosen name contains a colon, so it cannot alias a legacy host:port. */
export const accountKey = (m: Pick<Machine, "host" | "port" | "cluster">) => m.cluster ?? addressKey(m);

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

export interface Machine {
  /** The shared configuration of this partition, absent for standalone or ungrouped registrations. */
  cluster?: string;
  /** Identifies this registration; a machine removed and added again under the same name gets a new one. */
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
  /** The same for each name in a task's `inputs`. */
  defaultInputs: Record<string, string>;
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
  /** Names the exact command, environment and inputs (see `commandKey`). */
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
  /** Of a failed task: its failure group's key (see `failureKey`). */
  failureKey: string | null;
  /** Memory set aside for it on its machine, as the policy agent decided; null while it is queued, and in tasks that finished before this was recorded. */
  bookedMemoryMb: number | null;
  /** On a partition of a Slurm cluster: for how many minutes Slurm is asked to let it run, if the policy agent decided that; null if not, and while it is queued. */
  askMinutes: number | null;
  /** On a partition of a Slurm cluster: the node on which it runs or ran, once that is known. */
  node: string | null;
  /** It is `running` as slaim's dispatcher has handed it to Slurm, or is about to, but Slurm has not been seen to start it. */
  waitsInSlurm: boolean;
  /** Why it waits there, in Slurm's words, e.g. "Priority"; null if Slurm has not said, or if it does not wait there. */
  slurmReason: string | null;
  /** When Slurm expects to start it, usually too late; null as above. */
  slurmStartsAt: number | null;
}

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

/** What a task is handed to Slurm with: the time it asks for, in minutes (null: no limit), and how long it is expected to wait there (null if Slurm has not said). */
export interface HandedOver {
  askedMinutes: number | null;
  expectedWaitMs: number | null;
}

/** Tasks of one job that were handed to Slurm together and that it started at about the same time. */
export interface SlurmStart extends HandedOver {
  at: number;
  jobId: number;
  tasks: number;
  /** Of each. */
  cores: number;
  waitedMs: number;
}

/** The policy agent's run that makes a change, and its reason: for the tasks' history. */
export interface ByAgent {
  runId: number;
  reason: string;
}

/** Tasks by job, each by its index there. */
export type Selection = Map<number, number[]>;

/** What a small model wrote about waiting tasks of a job, 100 at most: see policy/briefer.ts. */
export interface Briefing {
  id: number;
  runId: number;
  /** It knows what had happened until then. */
  at: number;
  /** The SELECT that gave each task its estimate. */
  estimate: string;
  notes: BriefingNote[];
}
/** What there is to say of a kind of tasks beyond the numbers. */
export interface BriefingNote {
  kind: string;
  text: string;
}

/** What several briefings noted, the same thing said twice only once, with the time of the latest that says so. */
export function distinctNotes(briefings: Pick<Briefing, "at" | "notes">[]): (BriefingNote & { at: number })[] {
  const notes = new Map<string, BriefingNote & { at: number }>();
  for (const { at, notes: of } of briefings) {
    for (const { kind, text } of of) {
      const key = JSON.stringify([kind, text]);
      if ((notes.get(key)?.at ?? 0) < at) notes.set(key, { kind, text, at });
    }
  }
  return [...notes.values()];
}

/** What a briefing says of one task. */
export interface Estimate {
  taskId: number;
  attempt: number;
  kind: string;
  /** Null if nothing told it: then what the task declares is booked. */
  memoryMb: number | null;
  basis: string;
}

/** Waiting tasks of a job that their briefings take for one kind, or that have none (`kind` null). */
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

/** What tasks were seen to use at most, in MB. */
export interface TaskPeaks {
  /** Finished tasks whose peak was measured; the next three are of these. */
  measured: number;
  medianMb: number | null;
  highestMb: number | null;
  /** How many used more than they declared. */
  aboveDeclared: number;
  /** The highest so far of those that run now: they may still use more. */
  runningMb: number | null;
  /** How often one was stopped as its machine ran short of memory. */
  stoppedForMemory: number;
}

/** How long a job's tasks ran on a machine. */
export interface MachineDurations {
  machine: string;
  /** Tasks that succeeded; the next three are of these. */
  succeeded: number;
  medianMs: number | null;
  /** Nine of ten took no longer. */
  p90Ms: number | null;
  longestMs: number | null;
  /** How often Slurm ended one there as its time was up. */
  ranOutOfTime: number;
}

const SCHEDULED_COLUMNS = ["id", "jobId", "cores", "memoryMb", "gpus", "diskMb", "machine", "startedAt", "peakMemoryMb", "bookedMemoryMb"] as const;
/** What the scheduler reads of a task that is pending or running. */
export type ScheduledTask = Pick<Task, (typeof SCHEDULED_COLUMNS)[number]> & { machine: string; bookedMemoryMb: number };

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
  /** That job's name, which may be empty; null for a standalone one. */
  jobName: string | null;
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
  /** The agent says that somebody has to do something, e.g. on a machine. */
  needsAction: boolean;
  /** The run in which the agent wrote it. */
  runId: number | null;
  at: number;
}

/** Where a user wants to be told what happens. */
export interface Webhook {
  user: string;
  url: string;
  secret: string;
  deliveredAt: number | null;
  error: string | null;
}

/** A user's mail address, and the one they have yet to confirm. */
export interface MailAddress {
  user: string;
  address: string | null;
  sentAt: number | null;
  error: string | null;
  asked: string | null;
  askedCode: string | null;
  askedAt: number | null;
}

/** Something a user is still to be told: a message, or the end of a job. */
export interface Notice {
  id: number;
  user: string;
  messageId: number | null;
  jobId: number | null;
  /** Of a job's end: how it ended, as JSON. */
  ended: string | null;
  at: number;
}
export type Channel = "webhook" | "mail";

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

/** Tasks of one job that follow each other in a machine's queue and need the same: each of them this much. */
export interface QueueRun extends QueuedJob {
  firstIndex: number;
  lastIndex: number;
  cores: number;
  /** What is booked for each. */
  bookedMemoryMb: number;
  /** Of each; see `Task.askMinutes`. */
  askMinutes: number | null;
  gpus: number;
  diskMb: number;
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
  /** Of all its steps, as are the next three; null if the provider told none. */
  inputTokens: number | null;
  /** The part of the input that was read from the provider's cache; null also for steps from before this was recorded. */
  cachedInputTokens: number | null;
  /** The part of the input that was written to the cache. */
  cacheWriteTokens: number | null;
  outputTokens: number | null;
  /** What the tokens cost at the API's prices of then, in US dollars; null unless it is known of every step. A ChatGPT subscription is not charged for each run. */
  costUsd: number | null;
  changes: AgentLogEntry[];
  /** The job whose waiting tasks it wrote a briefing on; null if it was a run of the policy agent itself. */
  briefs: number | null;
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

/** Runs that concern a job, a user or a session: woken by an event about it, with a change to it, or that wrote a briefing on it. */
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
  /** Likewise. */
  defaultInputs?: Record<string, string>;
  tasks: NewTask[];
}

export interface NewTask extends Resources {
  command: string;
  env: Record<string, string>;
  /** How long it takes, as its owner expects (default: not said). */
  estimateMinutes?: number | null;
  /** See `Task.inputs` (default: none). */
  inputs?: Record<string, string>;
  fingerprint: string;
}

/** Memory declared against memory used, for the tasks of one job that run the same program and declare the same. */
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

/** Failed tasks of a job that exited the same way, or did not run for the same reason. */
export interface FailureGroup {
  /** Names the group in a task filter, without its line: lines may hold anything a task printed. */
  key: string;
  /** Null if they did not run. */
  exitCode: number | null;
  /** That of one of them: the others' may have other numbers and paths (see `failureKey`). */
  errorLine: string | null;
  tasks: number;
  /** When the last of them finished. */
  lastAt: number;
}

/** Those of a failure group on one machine; with null those that did not run. */
export interface FailuresThere {
  machine: string | null;
  key: string;
  tasks: number;
  firstAt: number;
  lastAt: number;
  /** One of them. */
  taskId: number;
}

/** How a job is getting on: what `GET /api/jobs/<id>/summary` returns. */
export interface JobProgress {
  counts: Partial<Record<TaskState, number>>;
  /** How many of the running ones wait in Slurm (see `Task.waitsInSlurm`). */
  waitingInSlurm: number;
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
  /** What its running tasks hold; on a partition also those that wait in Slurm. */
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
  /** Of the whole partition all but the free ones (see `PartitionSize`), whoever has them; null if Slurm has not said for a while. */
  takenCores: number | null;
}

/**
 * Machines' use over time, from `machine_samples`: the times, and for each
 * machine by name a list per value, in the order of the times; null where
 * there is none.
 */
export interface MachineHistory {
  at: number[];
  machines: Record<string, Series<Omit<MachineUse, "partition">> & { partition?: Series<PartitionUse> }>;
}
type Series<T> = { [K in keyof T]: (number | null)[] };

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

/** An absolute path, but not what follows the host in a web address. */
const PATH = /(?<![\w./]|:(?=\/\/))\/(?:[^\s'",:;()[\]<>/]*\/)+([^\s'",:;()[\]<>/]+)/g;
/** First a number that says what went wrong, which stays; then what does not: names of temporary files, hex strings, and other numbers. */
const VARIES =
  /((?<![a-z])(?:exit|return|error|status)?[ _-]?(?:status|code|signal|errno)["']?[\s:=(]{0,3}(?:0x[\da-f]+|-?\d+))|(?<![\da-z])(?:tmp[.\w]?\w{6,}|(?:0x[\da-f]+|[\da-f]{8,}(?:-[\da-f]{4,})*)(?![\da-z]|\.\d))|-?\d+(?:\.\d+)*(?:e[-+]?\d+)?/gi;

/** An error line without what may differ from task to task though the error is the same: of paths only the last part stays, of numbers and random names nothing. */
export const alikeLine = (line: string): string => line.replace(PATH, "…/$1").replace(VARIES, (_, stays?: string) => stays ?? "#");

/**
 * Names a group of failures: those with the same exit code whose last lines
 * of stderr are alike (`alikeLine`); without an exit code, tasks that did not
 * run for the same reason. A hash, so that a filter by group puts no task
 * output in addresses or logs. A change of what is alike needs a step (see
 * STEPS) that names all groups anew: else one error shows as two.
 */
export function failureKey(exitCode: number | null, line: string | null): string {
  return createHash("sha256").update(`${exitCode}\n${line === null ? "" : alikeLine(line)}`).digest("base64url").slice(0, 16);
}

const sorted = (record: Record<string, string>) => Object.entries(record).sort(([a], [b]) => (a < b ? -1 : 1));

/** What the inputs of a task add to its hashes: nothing if it has none, so that those from before there were inputs stay. */
const hashedInputs = (inputs: Record<string, string> = {}) => (Object.keys(inputs).length > 0 ? [sorted(inputs)] : []);

/** Names a command with its arguments, environment and inputs: equal for tasks that run exactly the same thing. */
export function commandKey(command: string, env: Record<string, string>, inputs?: Record<string, string>): string {
  return createHash("sha256").update(JSON.stringify([command, sorted(env), ...hashedInputs(inputs)])).digest("base64url").slice(0, 16);
}

/**
 * Of tasks as a client sends them, before the job's defaults are filled in:
 * equal for the same tasks in the same order, however the JSON is written.
 */
export function contentHash(
  tasks: { command: string; env: Record<string, string>; resources: Partial<Resources>; estimateMinutes?: number | undefined; inputs?: Record<string, string> }[],
): string {
  const content = tasks.map(({ command, env, resources: r, estimateMinutes, inputs }) => [
    command, sorted(env), r.cores, r.memoryMb, r.gpus, r.diskMb,
    // Only if given: a batch from before there were estimates keeps its hash.
    ...(estimateMinutes === undefined ? [] : [estimateMinutes]),
    ...hashedInputs(inputs),
  ]);
  return createHash("sha256").update(JSON.stringify(content)).digest("base64url");
}

/** The last non-empty line of a text; what groups failures. */
export function lastLine(text: string | null): string | null {
  const lines = (text ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // Whole, so that failures differing late in a long line stay apart; it is shortened where it is shown.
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

/** Memory that is kept free on a machine, for its system and for tasks that use more than is booked for them. None on a partition: Slurm gives each task what is booked and no more. */
export const reservedMemoryMb = (m: Pick<Machine, "memoryMb" | "slurm">, params: Pick<SchedulerParams, "memoryReserve">): number => (m.slurm ? 0 : (m.memoryMb ?? 0) * params.memoryReserve);

/** What tasks may hold of a machine together: its capacity but for the reserved memory, and its free disk. */
export const limits = (m: Machine, params: Pick<SchedulerParams, "memoryReserve">): Resources => {
  const size = capacity(m);
  return { ...size, memoryMb: Math.min(size.memoryMb, (m.memoryMb ?? 0) - reservedMemoryMb(m, params)), diskMb: m.freeDiskMb ?? 0 };
};

/**
 * What a single task may need at most to be put in a machine's queue: no more
 * than one of these. On most machines that is what tasks may hold together, on
 * a partition no more than one of its nodes has. The free disk changes all the
 * time, so it counts only when the task is about to start. `maxMinutes` is for
 * how long the task's owner expects it to run, if they say; null: no limit.
 */
export const admits = (m: Machine, params: Pick<SchedulerParams, "memoryReserve">): (Resources & { maxMinutes?: number | null })[] => {
  const all = { ...limits(m, params), diskMb: Number.MAX_SAFE_INTEGER, maxMinutes: m.slurm?.size?.maxMinutes ?? null };
  if (!m.slurm) return [all];
  return (m.slurm.size?.largestNodes ?? []).map((node) => ({ ...all, cores: Math.min(all.cores, node.cores), memoryMb: Math.min(all.memoryMb, node.memoryMb) }));
};

/**
 * Where a job's files are, on the head (under the data directory) and on
 * workers (under the work directory): one directory per user, in it one per
 * job. The user's part is the login in lower case, so that a user has one
 * directory however the login is spelled.
 */
export const jobDir = (job: Pick<Job, "id" | "user">) => `users/${userKey(job.user)}/jobs/${job.id}`;

/**
 * Where a task attempt lives on its worker, under the work directory. It also
 * identifies the attempt, once that has begun. No other one ever gets the same,
 * not even from another database: a new one, or a copy that was put back,
 * counts its tasks through the same numbers again.
 */
export const runDir = (job: Pick<Job, "id" | "user">, t: Pick<Task, "id" | "attempt" | "runTag">) =>
  `${jobDir(job)}/${t.id}-${t.attempt}${t.runTag === null ? "" : `-${t.runTag}`}`;

/** Whose task attempt a run directory is, as a `userKey`. */
export const ownerOf = (dir: string): string => dir.split("/")[1]!;
/** Of which task it is one, by id. */
const taskOf = (dir: string): number => Number.parseInt(dir.split("/").at(-1)!);

/** Of a task: it is on a partition, and Slurm has not been seen to start it. */
const WAITS_IN_SLURM = "(state = 'running' AND startedAt IS NULL AND machine IN (SELECT name FROM machines WHERE slurm IS NOT NULL))";
/** Of a task that is put in a queue: what is booked for it, the amount given (null if none is), else what its briefing says, else what it declares. */
const booking = (given: string) =>
  `coalesce(${given}, (SELECT b.memoryMb FROM task_briefings b WHERE b.taskId = tasks.id AND b.attempt = tasks.attempt), tasks.memoryMb)`;
/** Of a task `t` and a row `b` of task_briefings: that is what a briefing says of the task's next attempt. */
const BRIEFED = "b.taskId = t.id AND b.attempt = t.attempt AND b.briefingId IS NOT NULL";
/**
 * The order in which the policy agent is given a job's waiting tasks `t`, by their rows `b` of task_briefings: first those that
 * it was not given yet, then those that it was given longest ago, or tasks that fit nowhere would keep all later ones from it;
 * and of these first those that came back.
 */
const NEXT = "b.givenTo, t.attempt = 0, t.idx";
/** Of a task: with this much memory booked for it it needs no more than one of a JSON list of what `admits` returns allows. */
const fitsOneOf = (memoryMb: string, list: string) =>
  `EXISTS (SELECT 1 FROM json_each(${list}) f WHERE cores <= f.value ->> 'cores' AND ${memoryMb} <= f.value ->> 'memoryMb'
     AND gpus <= f.value ->> 'gpus' AND diskMb <= f.value ->> 'diskMb'
     AND coalesce(estimateMinutes <= f.value ->> 'maxMinutes', 1))`;
/** Of a task: its index is in a JSON list, which is null if any will do. In two forms, as SQLite looks tasks up by their index only in the first. */
const among = (list: string, given: unknown[] | undefined) => (given ? `idx IN (SELECT value FROM json_each(${list}))` : `${list} IS NULL`);
/** What is read of a task (`Store.toTask`). */
const TASK_COLUMNS = `tasks.*, ${WAITS_IN_SLURM} AS waitsInSlurm`;

/** The events that count tasks, in SQL. */
const COUNTS = `(${COUNT_EVENTS.map((t) => `'${t}'`).join(", ")})`;

/** Not started yet. */
const WAITING = "('queued', 'pending')";
const LIVE_STATES = ["queued", "pending", "running"] as const;
const LIVE = "('queued', 'pending', 'running')";
/** A live task's machine once it is cancelled: where it ran, none if it never started. */
const RAN_ON = "CASE WHEN state = 'running' THEN machine END";
/** Finished tasks whose memory use was measured; one too short to be sampled has a peak of 0. */
const MEASURED = "state IN ('succeeded', 'failed') AND peakMemoryMb > 0";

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
const SESSION_COLUMNS = `sessions.*, jobs.id AS jobId, jobs.name AS jobName, coalesce((SELECT text FROM messages WHERE id = sessions.openingId), '') AS text,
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
 * The steps that the database still needs; none if it is of this version,
 * missing or empty. Refuses one that is newer than this slaim or older than
 * OLDEST_SCHEMA_VERSION. Reads only: opened for writing, SQLite might already
 * change the file, by moving what is left in its write-ahead log into it.
 */
function stepsFor(path: string): string[] {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const { version, tables } = db
      .prepare("SELECT (SELECT user_version FROM pragma_user_version) AS version, (SELECT count(*) FROM sqlite_master) AS tables")
      .get() as { version: number; tables: number };
    if (tables === 0) return [];
    if (version < OLDEST_SCHEMA_VERSION || version > SCHEMA_VERSION) {
      throw new SchemaVersionError(
        `${path} was made by another version of Slaim (its schema is version ${version}, this Slaim needs ${SCHEMA_VERSION}), and Slaim cannot convert it. ` +
          "Start Slaim with a new data directory. The old one was not changed and still works with the version that made it.",
      );
    }
    return STEPS.slice(version - OLDEST_SCHEMA_VERSION);
  } finally {
    db.close();
  }
}

export class Store {
  private db: DatabaseSync;
  /** Of its file. */
  readonly path: string;

  /** Converts a database of an earlier version in place; throws a `SchemaVersionError` if it cannot. */
  constructor(path: string) {
    const steps = stepsFor(path);
    this.path = path;
    this.db = new DatabaseSync(path);
    // The settings hold the policy agent's API key: the file is for the head's account only.
    chmodSync(path, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    // Together, so that a head stopped in between leaves no tables without their version, nor a database half converted.
    this.transaction(() => {
      this.db.exec([...steps, SCHEMA, `PRAGMA user_version = ${SCHEMA_VERSION}`].join(";\n"));
      const before = SCHEMA_VERSION - steps.length;
      if (before < 17) this.groupPartitions();
      if (before < 18) this.groupFailures();
      // Early cluster settings lacked an identity independent of the reusable name.
      for (const { name } of this.all<{ name: string }>("SELECT name FROM slurm_clusters WHERE json_extract(settings, '$.registration') IS NULL")) {
        this.run("UPDATE slurm_clusters SET settings = json_set(settings, '$.registration', ?) WHERE name = ?", randomUUID(), name);
      }
    });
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

  private toMachine = ({ reportedStatus: _, cluster, ...r }: Row): Machine => ({
    ...(typeof cluster === "string" && { cluster }),
    ...(r as unknown as Machine),
    labels: JSON.parse(r.labels as string),
    slurm: r.slurm === null ? null : JSON.parse(r.slurm as string),
    draining: !!r.draining,
  });

  listMachines(): Machine[] {
    return this.all<Row>("SELECT * FROM machines ORDER BY name").map(this.toMachine);
  }

  getMachine(name: string): Machine | undefined {
    const r = this.get<Row>("SELECT * FROM machines WHERE name = ?", name);
    return r && this.toMachine(r);
  }

  addMachine(m: Pick<Machine, "name" | "host" | "port" | "sshUser" | "workDir" | "labels" | "capCores" | "capMemoryMb" | "capGpus"> & Partial<Pick<Machine, "slurm" | "cluster">>): void {
    this.run(
      "INSERT INTO machines (name, host, port, sshUser, slurm, workDir, labels, capCores, capMemoryMb, capGpus, createdAt, cluster) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      m.name, m.host, m.port, m.sshUser, m.slurm ? JSON.stringify(m.slurm) : null, m.workDir, JSON.stringify(m.labels), m.capCores, m.capMemoryMb, m.capGpus, Date.now(), m.cluster ?? null,
    );
  }

  /** True while this registration of the machine exists, i.e. it was not removed (and perhaps added anew) since it was read. */
  isRegistered(machine: Pick<Machine, "id" | "name">): boolean {
    return this.getMachine(machine.name)?.id === machine.id;
  }

  /**
   * The machine stopped answering: it is unreachable and all tasks running
   * there are lost, in one step; returns them. Its pending tasks stay in its
   * queue. Safe to repeat. Not for a partition, whose tasks run on although
   * the login node does not answer.
   */
  loseMachine(name: string, error: string): Task[] {
    return this.transaction(() => {
      this.updateMachine(name, { status: "unreachable", error });
      const lost = this.runningTasks(name);
      this.record("queued", "machine_lost", "t.machine = ? AND t.state = 'running'", [name]);
      // They may still be running there; their attempts are killed when the machine comes back.
      for (const t of lost) this.requeue(t, true);
      return lost;
    });
  }

  /** Updates the given columns of a machine. */
  updateMachine(name: string, fields: Partial<Omit<Machine, "id" | "name" | "labels" | "draining">> & { draining?: boolean }): void {
    const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
    if (entries.length === 0) return;
    const values = entries.map(([, v]) => (typeof v === "boolean" ? Number(v) : typeof v === "object" && v !== null ? JSON.stringify(v) : v)) as SQLInputValue[];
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
      const back = this.takeBack("machine = ?", [name], "machine_removed");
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

  // ---- users' accounts on Slurm clusters

  getSlurmAccount(user: string, address: string): SlurmAccount | undefined {
    return this.get<SlurmAccount>("SELECT * FROM slurm_accounts WHERE user = ? AND address = ?", user, address);
  }

  slurmAccounts(user: string): SlurmAccount[] {
    return this.all<SlurmAccount>("SELECT * FROM slurm_accounts WHERE user = ? ORDER BY address", user);
  }

  /** In place of the one the user has at this address, if any: what was found of that no longer applies. */
  saveSlurmAccount(a: SlurmAccount): void {
    this.transaction(() => {
      this.deleteSlurmAccount(a.user, a.address);
      this.run("INSERT INTO slurm_accounts (user, address, username, account) VALUES (?, ?, ?, ?)", a.user, a.address, a.username, a.account);
    });
  }

  deleteSlurmAccount(user: string, address: string): void {
    this.transaction(() => {
      for (const m of this.partitionsAt(address)) this.run("DELETE FROM slurm_access WHERE user = ? AND machineId = ?", user, m.id);
      this.run("DELETE FROM slurm_accounts WHERE user = ? AND address = ?", user, address);
    });
  }

  /** Existing accounts and active attempts retain their exact identities and paths.
   * Incompatible registrations keep their previous settings until an admin reviews them. */
  private groupPartitions(): void {
    for (const [name, partitions] of Map.groupBy(this.partitionsAt(), addressKey)) {
      const { host, port, workDir, slurm: { jumpHost } } = partitions[0]!;
      if (partitions.some((p) => p.workDir !== workDir || !isDeepStrictEqual(p.slurm.jumpHost, jumpHost))) continue;
      this.addCluster({ name, host, port, workDir, jumpHost, transfer: null, transferLimit: 3 });
      for (const p of partitions) this.updateMachine(p.name, { cluster: name });
    }
  }

  /** Names the groups of the failed tasks that are there by the present rule. */
  private groupFailures(): void {
    this.db.function("failure_key", failureKey as (...args: SQLOutputValue[]) => string);
    this.run("UPDATE tasks SET failureKey = failure_key(exitCode, errorLine) WHERE state = 'failed'");
  }

  addCluster({ name, ...settings }: Omit<SlurmCluster, "registration">): SlurmCluster {
    const saved = { ...settings, registration: randomUUID() };
    this.run("INSERT INTO slurm_clusters (name, settings) VALUES (?, ?)", name, JSON.stringify(saved));
    return { name, ...saved };
  }

  /** Delete only this empty registration. Account deletion also drops every
   * transfer check by foreign key, so a stale reply cannot authorize its successor. */
  deleteCluster({ name, registration }: SlurmCluster): boolean {
    return this.transaction(() => {
      const removed = this.run(
        `DELETE FROM slurm_clusters WHERE name = ? AND json_extract(settings, '$.registration') = ?
         AND NOT EXISTS (SELECT 1 FROM machines WHERE cluster = ?)`, name, registration, name,
      );
      if (!removed.changes) return false;
      this.run("DELETE FROM slurm_accounts WHERE address = ?", name);
      return true;
    });
  }

  /** Require a fresh check for each account before dispatching through a new transfer route. */
  changeTransfers({ name, ...settings }: SlurmCluster): void {
    this.transaction(() => {
      if (!isDeepStrictEqual(this.getCluster(name)?.transfer, settings.transfer)) {
        this.run("DELETE FROM slurm_transfers WHERE address = ?", name);
        this.run("DELETE FROM slurm_access WHERE machineId IN (SELECT id FROM machines WHERE cluster = ?)", name);
      }
      this.run("UPDATE slurm_clusters SET settings = ? WHERE name = ?", JSON.stringify(settings), name);
    });
  }

  getCluster(name: string): SlurmCluster | undefined {
    const row = this.get<{ settings: string }>("SELECT settings FROM slurm_clusters WHERE name = ?", name);
    return row && { name, ...JSON.parse(row.settings) };
  }

  clusters(): SlurmCluster[] {
    return this.all<{ name: string; settings: string }>("SELECT * FROM slurm_clusters ORDER BY name")
      .map(({ name, settings }) => ({ name, ...JSON.parse(settings) }));
  }

  /** The partitions associated with this account key, or of all clusters. */
  partitionsAt(address?: string): (Machine & { slurm: Partition })[] {
    return this.listMachines().filter((m): m is Machine & { slurm: Partition } => m.slurm !== null && (address === undefined || accountKey(m) === address));
  }

  /** An account replacement, route change or newer check invalidates the caller's ticket, even on a change back. */
  beginTransferCheck(user: string, address: string) {
    const id = randomUUID();
    this.run(
      `INSERT INTO slurm_transfers (user, address, checkId) VALUES (?, ?, ?)
       ON CONFLICT DO UPDATE SET checkId = excluded.checkId`,
      user, address, id,
    );
    const current = () => !!this.get("SELECT 1 FROM slurm_transfers WHERE user = ? AND address = ? AND checkId = ?", user, address, id);
    const record = (error: string | null) => this.transaction(() => {
      if (!current()) return;
      this.run("UPDATE slurm_transfers SET verifiedAt = ? WHERE user = ? AND address = ?", error === null ? Date.now() : null, user, address);
      // A failed marker exchange disqualifies the shared route for every partition, including ones outside this check.
      if (error !== null) this.run(
        `UPDATE slurm_access SET error = ?, checkedAt = ? WHERE user = ? AND error IS NULL
         AND machineId IN (SELECT id FROM machines WHERE cluster = ?)`, error, Date.now(), user, address,
      );
    });
    return { current, record };
  }

  transferVerified(user: string, address: string): boolean {
    return !!this.get("SELECT 1 FROM slurm_transfers WHERE user = ? AND address = ? AND verifiedAt IS NOT NULL", user, address);
  }

  /** Who has connected an account at the partition's address, and whether their tasks may start there: those first whose may. */
  slurmAccess(partition: Pick<Machine, "id" | "host" | "port" | "cluster">): SlurmAccess[] {
    return this.all<SlurmAccess>(
      `SELECT a.*, x.error, x.checkedAt FROM slurm_accounts a LEFT JOIN slurm_access x ON x.user = a.user AND x.machineId = ?
       WHERE a.address = ? ORDER BY x.checkedAt IS NULL OR x.error IS NOT NULL, a.user`,
      partition.id, accountKey(partition),
    );
  }

  /** Whether a user's tasks may start on a partition. */
  hasSlurmAccess(partition: Pick<Machine, "id">, user: string): boolean {
    return !!this.get("SELECT 1 FROM slurm_access WHERE machineId = ? AND user = ? AND error IS NULL", partition.id, user);
  }

  /** `error`: why the user's tasks may not start on the partition; null if they may. Ignored if the user has no account there any more. */
  setSlurmAccess(partition: Pick<Machine, "id" | "host" | "port" | "cluster">, user: string, error: string | null): void {
    this.run(
      `INSERT INTO slurm_access (user, machineId, error, checkedAt) SELECT user, ?, ?, ? FROM slurm_accounts WHERE user = ? AND address = ?
       ON CONFLICT DO UPDATE SET error = excluded.error, checkedAt = excluded.checkedAt`,
      partition.id, error, Date.now(), user, accountKey(partition),
    );
  }

  // ---- jobs and tasks

  private toJob = (r: Row): Job => ({
    ...(r as unknown as Job),
    labels: JSON.parse(r.labels as string),
    held: !!r.held,
    cancelled: !!r.cancelled,
    acceptsTasks: !!r.acceptsTasks,
    defaultResources: JSON.parse(r.defaultResources as string),
    defaultInputs: JSON.parse(r.defaultInputs as string),
  });

  // Rows are fresh objects: parsing in place saves copying tens of thousands of them.
  private toTask = (r: Row): Task =>
    Object.assign(r, {
      env: JSON.parse(r.env as string), inputs: JSON.parse(r.inputs as string), waitsInSlurm: !!r.waitsInSlurm,
      ...(!r.waitsInSlurm && { slurmReason: null, slurmStartsAt: null }),
      takeBackUntil: undefined, // only for `dequeue`
    }) as unknown as Task;

  /** With its session, which its intent opens if it has one. */
  createJob(j: NewJob): number {
    return this.transaction(() => {
      const now = Date.now();
      const sessionId = this.run("INSERT INTO sessions (user, createdAt) VALUES (?, ?)", j.user, now).id;
      if (j.intent) this.opens(sessionId, { author: j.user, token: j.tokenName ?? null, text: j.intent });
      const jobId = this.run(
        `INSERT INTO jobs (user, name, sessionId, os, arch, labels, token, held, acceptsTasks, defaultResources, defaultEstimateMinutes, defaultInputs, waitingSince, createdAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        j.user, j.name, sessionId, j.os, j.arch,
        JSON.stringify(j.labels), j.token, j.held ? 1 : 0, j.acceptsTasks ? 1 : 0, JSON.stringify(j.defaultResources ?? {}), j.defaultEstimateMinutes ?? null, JSON.stringify(j.defaultInputs ?? {}), now, now,
      ).id;
      this.insertTasks(jobId, 0, j.tasks);
      return jobId;
    });
  }

  private insertTasks(jobId: number, firstIndex: number, tasks: NewTask[]): void {
    const insert = this.prepare(
      "INSERT INTO tasks (jobId, idx, command, env, cores, memoryMb, gpus, diskMb, estimateMinutes, inputs, fingerprint, commandKey) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    tasks.forEach((t, i) =>
      insert.run(jobId, firstIndex + i, t.command, JSON.stringify(t.env), t.cores, t.memoryMb, t.gpus, t.diskMb, t.estimateMinutes ?? null, JSON.stringify(t.inputs ?? {}), t.fingerprint, commandKey(t.command, t.env, t.inputs)));
    this.record("queued", "submitted", "t.jobId = ? AND t.state = 'queued' AND t.idx >= ?", [jobId, firstIndex]);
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
    this.mayEnd(id, () => this.run("UPDATE jobs SET acceptsTasks = 0 WHERE id = ?", id));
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

  /** How many running tasks, of a job or of all, wait in Slurm (see `Task.waitsInSlurm`). */
  waitingInSlurm(jobId?: number): number {
    return this.get<{ n: number }>(`SELECT count(*) AS n FROM tasks WHERE ${jobId === undefined ? "" : "jobId = ? AND "}${WAITS_IN_SLURM}`, ...(jobId === undefined ? [] : [jobId]))!.n;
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
    const waitingInSlurm = taskCounts.running ? this.waitingInSlurm(job.id) : 0;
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
    const source = this.get<{ name: string }>("SELECT s.name FROM source_jobs j JOIN sources s ON s.id = j.sourceId WHERE j.jobId = ?", job.id)?.name ?? null;
    return { ...rest, intent, state, taskCounts, taskResources: resourceRange(byState), coresInUse, waitingInSlurm, pendingOn, messages, awaitingReply, source };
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
  cancelJob(id: number, by?: ByAgent): { machine: string | null; tasks: number }[] {
    return this.mayEnd(id, () => {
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
      this.record("cancelled", "cancelled", `t.jobId = ? AND t.state IN ${LIVE}`, [id], { by });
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
      return this.mayEnd(t.jobId, () => {
        if (t.state === "running") this.addKill(t.machine!, runDir(this.getJob(t.jobId)!, t));
        this.record("cancelled", "cancelled", "t.id = ?", [id]);
        this.run(`UPDATE tasks SET state = 'cancelled', finishedAt = ?, queuePos = NULL, machine = ${RAN_ON} WHERE id = ?`, Date.now(), id);
        return t;
      });
    });
  }

  /**
   * Adds a row to the history of each task that `where` (over tasks `t`)
   * names. A change that takes a task from a machine records it before it is
   * made, while the task still has its machine, its booking and its start; one
   * that puts it there, after.
   */
  private record(state: TaskState, reason: TaskEventReason, where: string, args: SQLInputValue[], more: { by?: ByAgent; memoryMb?: number | null; exitCode?: number; at?: number; waitedMs?: number } & Partial<HandedOver> = {}): void {
    // Of the machine only what tells how full it was when the task began or ceased to run there.
    const there = (what: string) => `CASE WHEN t.state = 'running' THEN ${what} END`;
    const now = Date.now();
    this.run(
      `INSERT INTO task_events (taskId, jobId, attempt, at, state, reason, machine, runId, agentReason, bookedMemoryMb, memoryMb, peakMemoryMb, freeMemoryMb, runningTasks, ranMs, exitCode, node, askedMinutes, expectedWaitMs, waitedMs)
       SELECT t.id, t.jobId, t.attempt, ?, ?, ?, t.machine, ?, ?, t.bookedMemoryMb, ?, ${there("t.peakMemoryMb")},
         ${there("(SELECT freeMemoryMb FROM machines WHERE name = t.machine)")},
         ${there("(SELECT count(*) FROM tasks WHERE machine = t.machine AND state = 'running')")},
         ${there("? - t.startedAt")}, ?, t.node, ?, ?, ?
       FROM tasks t WHERE ${where} ORDER BY t.id`,
      more.at ?? now, state, reason, more.by?.runId ?? null, more.by?.reason ?? null, more.memoryMb ?? null, now, more.exitCode ?? null,
      more.askedMinutes ?? null, more.expectedWaitMs ?? null, more.waitedMs ?? null, ...args,
    );
  }

  /** What happened to a task, oldest first; with `latest` only the last so many. Empty, or without its beginning, if it is from before this was recorded. */
  taskHistory(taskId: number, latest = -1): TaskEvent[] {
    return this.all<TaskEvent>("SELECT * FROM task_events WHERE taskId = ? ORDER BY id DESC LIMIT ?", taskId, latest).reverse();
  }

  /** Whether Slurm has ended an attempt of the task as its time was up. */
  ranIntoTimeLimit(taskId: number): boolean {
    return !!this.get("SELECT 1 FROM task_events WHERE taskId = ? AND reason = 'time_limit' LIMIT 1", taskId);
  }

  countTaskEvents(taskId: number): number {
    return this.get<{ n: number }>("SELECT count(*) AS n FROM task_events WHERE taskId = ?", taskId)!.n;
  }

  getTask(id: number): Task | undefined {
    const r = this.get<Row>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE id = ?`, id);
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
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE ${where} ORDER BY ${by} LIMIT ? OFFSET ?`,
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
      `SELECT ${TASK_COLUMNS} FROM tasks WHERE state = 'running'${machine === undefined ? "" : " AND machine = ?"} ORDER BY id`,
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
      `SELECT ${SCHEDULED_COLUMNS.join(", ")} FROM tasks WHERE state = ? ORDER BY ${state === "running" ? "id" : "machine, queuePos"}`,
      state,
    );
  }

  // ---- task sources (see sources.ts)

  private toSource = (r: Row): Source => ({ ...(r as unknown as Source), paused: !!r.paused, errors: JSON.parse(r.errors as string) });

  addSource(s: Pick<Source, "user" | "name" | "url" | "token">): number {
    return this.run(
      "INSERT INTO sources (user, name, url, token, contactAt, createdAt) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
      s.user, s.name, s.url, s.token, Date.now(),
    ).id;
  }

  /** Of one user, or of all. */
  listSources(user?: string): Source[] {
    return this.all<Row>("SELECT * FROM sources WHERE ?1 IS NULL OR user = ?1 ORDER BY id", user ?? null).map(this.toSource);
  }

  getSource(id: number): Source | undefined {
    const r = this.get<Row>("SELECT * FROM sources WHERE id = ?", id);
    return r && this.toSource(r);
  }

  updateSource({ id, name, token, paused }: Pick<Source, "id" | "name" | "token" | "paused">): void {
    this.run("UPDATE sources SET name = ?, token = ?, paused = ? WHERE id = ?", name, token, paused ? 1 : 0, id);
  }

  /** With what is kept of its jobs and runs; the jobs themselves stay. */
  deleteSource(id: number): void {
    this.run("DELETE FROM sources WHERE id = ?", id);
  }

  /** How it went with what slaim wants of it; `error` null: well. */
  noteSourceCall(id: number, call: SourceCall, error: string | null): void {
    if (error === null) this.run("UPDATE sources SET contactAt = ?, errors = json_remove(errors, '$.' || ?) WHERE id = ?", Date.now(), call, id);
    else this.run("UPDATE sources SET errors = json_set(errors, '$.' || ?, ?) WHERE id = ?", call, error, id);
  }

  /** The job that takes a source's runs under this name, if there is one, and the SHA-256 of each file it has from there. */
  sourceJob(sourceId: number, key: string): { jobId: number; files: Record<string, string> } | undefined {
    const r = this.get<{ jobId: number; files: string }>(
      "SELECT s.jobId, s.files FROM source_jobs s JOIN jobs j ON j.id = s.jobId WHERE s.sourceId = ? AND s.key = ? AND j.acceptsTasks = 1",
      sourceId, key,
    );
    return r && { jobId: r.jobId, files: JSON.parse(r.files) };
  }

  addSourceJob(sourceId: number, key: string, jobId: number): void {
    this.run("INSERT INTO source_jobs (jobId, sourceId, key, givenAt) VALUES (?, ?, ?, ?)", jobId, sourceId, key, Date.now());
  }

  addSourceFiles(jobId: number, files: Record<string, string>): void {
    this.run("UPDATE source_jobs SET files = json_patch(files, ?) WHERE jobId = ?", JSON.stringify(files), jobId);
  }

  /** Whether a source gave the job, and vouches for its files. */
  isSourceJob(jobId: number): boolean {
    return !!this.get("SELECT 1 FROM source_jobs WHERE jobId = ?", jobId);
  }

  /** Jobs that still take a source's runs, though it has given none since `before` and all it gave are settled. */
  idleSourceJobs(before: number): number[] {
    return this.all<{ jobId: number }>(
      `SELECT s.jobId FROM source_jobs s JOIN jobs j ON j.id = s.jobId WHERE j.acceptsTasks = 1 AND s.givenAt < ?
         AND NOT EXISTS (SELECT 1 FROM source_runs r JOIN tasks t ON t.id = r.taskId WHERE r.sourceId = s.sourceId AND r.settledAt IS NULL AND t.jobId = s.jobId)`,
      before,
    ).map((r) => r.jobId);
  }

  /** The jobs that still take a source's runs. */
  openSourceJobs(sourceId: number): number[] {
    return this.all<{ jobId: number }>("SELECT s.jobId FROM source_jobs s JOIN jobs j ON j.id = s.jobId WHERE s.sourceId = ? AND j.acceptsTasks = 1", sourceId).map((r) => r.jobId);
  }

  /** Adds runs of a source to the job that takes them, one task for each. */
  addSourceRuns(sourceId: number, jobId: number, runs: { runId: string; results: string[]; task: NewTask }[]): void {
    this.transaction(() => {
      // Which runs there are is known by their own names: the batch needs one only as every batch has one.
      const added = this.appendTasks(jobId, randomUUID(), "", () => runs.map((r) => r.task));
      if (added.outcome !== "added") throw new Error(`job ${jobId} takes no tasks`);
      const { firstIndex } = added.batch;
      // That they are queued goes without saying, but only so are they found by an index.
      runs.forEach(({ runId, results }, i) =>
        this.run(
          "INSERT INTO source_runs (sourceId, runId, taskId, results) SELECT ?, ?, id, ? FROM tasks WHERE jobId = ? AND idx = ? AND state = 'queued'",
          sourceId, runId, JSON.stringify(results), jobId, firstIndex + i,
        ));
      this.run("UPDATE source_jobs SET givenAt = ? WHERE jobId = ?", Date.now(), jobId);
    });
  }

  /** Whether a job's tasks come from a task source, and not from a person. */
  isFromSource(jobId: number): boolean {
    return !!this.get("SELECT 1 FROM source_jobs WHERE jobId = ?", jobId);
  }

  addRefusedRun(sourceId: number, runId: string, refusal: string): void {
    this.run("INSERT INTO source_runs (sourceId, runId, refusal, results) VALUES (?, ?, ?, '[]')", sourceId, runId, refusal);
  }

  /** Whether slaim was given this run before, whatever became of it. */
  knowsSourceRun(sourceId: number, runId: string): boolean {
    return !!this.get("SELECT 1 FROM source_runs WHERE sourceId = ? AND runId = ?", sourceId, runId);
  }

  /** The runs of a source that are not settled, the oldest first; with `ended` only those whose end it can be told. */
  openSourceRuns(sourceId: number, { ended = false } = {}): SourceRun[] {
    return this.all<Row>(
      `SELECT r.id, r.runId, s.key AS job, r.taskId, r.refusal, r.results, t.state
       FROM source_runs r LEFT JOIN tasks t ON t.id = r.taskId LEFT JOIN source_jobs s ON s.jobId = t.jobId
       WHERE r.sourceId = ? AND r.settledAt IS NULL ${ended ? `AND (r.taskId IS NULL OR t.state NOT IN ${LIVE})` : ""} ORDER BY r.id`,
      sourceId,
    ).map((r) => ({ ...(r as unknown as SourceRun), results: JSON.parse(r.results as string) }));
  }

  /** Whether a run is still to be reported: not if it was settled meanwhile, or its source removed. */
  isOpenSourceRun(id: number): boolean {
    return !!this.get("SELECT 1 FROM source_runs WHERE id = ? AND settledAt IS NULL", id);
  }

  /** The source was told the run's end, or it is no longer slaim's: nothing more is said of it. */
  settleSourceRun(id: number): void {
    this.run("UPDATE source_runs SET settledAt = ? WHERE id = ?", Date.now(), id);
  }

  /** How many tasks ran to their end since then, on whatever machine. */
  countFinishedSince(at: number): number {
    return this.get<{ n: number }>("SELECT count(*) AS n FROM tasks WHERE state IN ('succeeded', 'failed') AND finishedAt >= ?", at)!.n;
  }

  // ---- the machines' queues

  /**
   * Puts up to `count` queued tasks of a job, in submission order and only
   * those with one of `indices` if given, at the end of a machine's queue, and
   * books `memoryMb` there for each of them, or if that is not given what its
   * briefing says, or what it declares if it has none; on a partition Slurm is
   * asked for `askMinutes` for each, if given. Only those that need no more than one of `fit` allows, by their
   * booking; the others stay queued. Returns how many were put there.
   */
  enqueue(e: { machine: string; jobId: number; count: number; indices?: number[] | undefined; memoryMb?: number | undefined; askMinutes?: number | undefined; fit: ReturnType<typeof admits>; by?: ByAgent }): number {
    return this.transaction(() => {
      const now = Date.now();
      const waited = this.get("SELECT 1 FROM tasks WHERE jobId = ? AND state = 'pending'", e.jobId) !== undefined;
      const { last } = this.queueEnds(e.machine);
      const tasks = this.run(
        `UPDATE tasks SET state = 'pending', machine = ?1, queuePos = ?2 + s.n, enqueuedAt = ?3, bookedMemoryMb = ${booking("?6")}, askMinutes = ?9
         FROM (SELECT id, row_number() OVER (ORDER BY idx) AS n FROM tasks
               WHERE jobId = ?4 AND state = 'queued' AND ${among("?5", e.indices)}
                 AND ${fitsOneOf(booking("?6"), "?7")}
               ORDER BY idx LIMIT ?8) AS s
         WHERE tasks.id = s.id`,
        e.machine, last, now, e.jobId, e.indices ? JSON.stringify(e.indices) : null,
        e.memoryMb ?? null, JSON.stringify(e.fit), e.count, e.askMinutes ?? null,
      ).changes;
      if (tasks === 0) return 0;
      this.record("pending", "enqueued", "t.machine = ? AND t.state = 'pending' AND t.queuePos > ?", [e.machine, last], { by: e.by });
      this.advanceQueueEnd(e.machine, "last", tasks);
      // A job's wait in the machines' queues begins with its first pending task.
      if (!waited) this.run("UPDATE jobs SET waitingSince = ? WHERE id = ?", now, e.jobId);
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
   * How long a job's tasks that succeeded ran, by machine, and how many ran out
   * of time there: the machines first where most did, then those where most succeeded.
   */
  taskDurationsByMachine(jobId: number, limit: number): MachineDurations[] {
    return this.all<MachineDurations>(
      `WITH finished AS (
         SELECT machine, max(n) AS succeeded, avg(ms) FILTER (WHERE place IN ((n + 1) / 2, n / 2 + 1)) AS medianMs, max(ms) FILTER (WHERE place <= (9 * n + 9) / 10) AS p90Ms, max(ms) AS longestMs
         FROM (SELECT machine, ms, row_number() OVER (PARTITION BY machine ORDER BY ms) AS place, count(*) OVER (PARTITION BY machine) AS n
               FROM (SELECT machine, finishedAt - startedAt AS ms FROM tasks WHERE jobId = ?1 AND state = 'succeeded' AND startedAt IS NOT NULL))
         GROUP BY machine
       ), ended AS (
         SELECT machine, count(*) AS n FROM task_events WHERE jobId = ?1 AND reason = 'time_limit' GROUP BY machine
       )
       SELECT machine, coalesce(f.succeeded, 0) AS succeeded, f.medianMs, f.p90Ms, f.longestMs, coalesce(e.n, 0) AS ranOutOfTime
       FROM finished f FULL JOIN ended e USING (machine) ORDER BY ranOutOfTime DESC, succeeded DESC, machine LIMIT ?2`,
      jobId, limit,
    );
  }

  /** A job's failed tasks, those that are alike on one machine together. */
  failures(jobId: number): FailuresThere[] {
    // This and the next one read the index tasks_job_ended alone.
    return this.all<FailuresThere>(
      `SELECT machine, failureKey AS key, count(*) AS tasks, min(finishedAt) AS firstAt, max(finishedAt) AS lastAt, max(id) AS taskId
       FROM tasks WHERE jobId = ? AND state = 'failed' GROUP BY machine, failureKey`,
      jobId,
    );
  }

  /** How many of a job's tasks succeeded on a machine. */
  countSucceeded(jobId: number, machine: string): number {
    return this.get<{ n: number }>("SELECT count(*) AS n FROM tasks WHERE jobId = ? AND state = 'succeeded' AND machine = ?", jobId, machine)!.n;
  }

  /** How often Slurm ended a task of the job as its time was up. */
  countOutOfTime(jobId: number): number {
    return this.get<{ n: number }>("SELECT count(*) AS n FROM task_events WHERE jobId = ? AND reason = 'time_limit'", jobId)!.n;
  }

  /** What a job's tasks were seen to use. */
  taskPeaks(jobId: number): TaskPeaks {
    // Read from the index tasks_job_state alone, which has a job's tasks of one state together.
    return this.get<TaskPeaks & Row>(
      `SELECT f.*, (SELECT max(peakMemoryMb) FROM tasks WHERE jobId = ?1 AND state = 'running' AND peakMemoryMb > 0) AS runningMb,
         (SELECT count(*) FROM task_events WHERE jobId = ?1 AND reason IN ('low_memory', 'memory_limit')) AS stoppedForMemory
       FROM (
         SELECT count(*) AS measured, avg(mb) FILTER (WHERE place IN ((n + 1) / 2, n / 2 + 1)) AS medianMb, max(mb) AS highestMb, count(*) FILTER (WHERE mb > memoryMb) AS aboveDeclared
         FROM (SELECT peakMemoryMb AS mb, memoryMb, row_number() OVER (ORDER BY peakMemoryMb) AS place, count(*) OVER () AS n FROM tasks WHERE jobId = ?1 AND ${MEASURED})
       ) f`,
      jobId,
    )!;
  }

  /**
   * How long pending and running tasks can be expected to take, start to
   * end, by task id: in ms, null if nothing tells.
   */
  expectedDurations(): Map<number, number | null> {
    return this.expected("state IN ('pending', 'running')");
  }

  /** The same of one task. */
  expectedDuration(taskId: number): number | null {
    return this.expected("id = ?", taskId).get(taskId) ?? null;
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
    // Each program's and command's runs are looked up through an index.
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

  /** Whether tasks wait in the global queue, of this user if one is given, that may be put in a machine's queue: of a job that its owner does not hold. */
  hasQueuedTasks(user?: string): boolean {
    return !!this.get(
      `SELECT 1 FROM jobs WHERE held = 0 AND (?1 IS NULL OR user = ?1 COLLATE NOCASE)
         AND EXISTS (SELECT 1 FROM tasks WHERE jobId = jobs.id AND state = 'queued') LIMIT 1`,
      user ?? null,
    );
  }

  /** How many queued tasks of a job, of those with one of `indices` if given, need more than any of `fit` allows, with the booking of each as for `enqueue`. */
  countTooLarge(e: { jobId: number; indices?: number[] | undefined; memoryMb?: number | undefined; fit: ReturnType<typeof admits> }): number {
    return this.get<{ n: number }>(
      `SELECT count(*) AS n FROM tasks WHERE jobId = ?1 AND state = 'queued' AND ${among("?2", e.indices)} AND NOT ${fitsOneOf(booking("?3"), "?4")}`,
      e.jobId, e.indices ? JSON.stringify(e.indices) : null, e.memoryMb ?? null, JSON.stringify(e.fit),
    )!.n;
  }

  /**
   * Takes pending tasks out of machines' queues, back to the global queue: of
   * one machine or all, of one job or all; with `count` (and a machine) only
   * that many, from the end of its queue. With `waitingInSlurm` also tasks
   * that were handed to Slurm and are not known to have started, after the
   * pending ones and the last handed over first; what Slurm has of them is
   * killed, before which they do not start again (`awaitingKill`). Those of
   * which Slurm has not said lately that they still wait stay, as they may long
   * have started (`countMayHaveStarted`). Returns how many of each job each
   * machine gave back.
   */
  dequeue(d: { machine?: string; jobId?: number; count?: number; waitingInSlurm?: boolean; by?: ByAgent }): QueueChange[] {
    const where = ["1 = 1"];
    const args: SQLInputValue[] = [];
    if (d.machine !== undefined) (where.push("machine = ?"), args.push(d.machine));
    if (d.jobId !== undefined) (where.push("jobId = ?"), args.push(d.jobId));
    const named = where.join(" AND ");
    const last = `id IN (SELECT id FROM tasks WHERE state = 'pending' AND ${named} ORDER BY queuePos DESC LIMIT ?)`;
    return this.transaction(() => {
      const changes = d.count === undefined ? this.takeBack(named, args, "dequeued", d.by) : this.takeBack(last, [...args, d.count], "dequeued", d.by);
      if (!d.waitingInSlurm) return changes;
      const left = d.count === undefined ? -1 : d.count - changes.reduce((n, c) => n + c.tasks, 0); // -1: all
      for (const t of this.all<Row>(`SELECT ${TASK_COLUMNS} FROM tasks WHERE ${WAITS_IN_SLURM} AND takeBackUntil >= ? AND ${named} ORDER BY placedAt DESC, id DESC LIMIT ?`, Date.now(), ...args, left).map(this.toTask)) {
        this.record("queued", "dequeued", "t.id = ?", [t.id], { by: d.by });
        this.requeue(t, true);
        const change = changes.find((c) => c.machine === t.machine && c.jobId === t.jobId);
        if (change) change.tasks++;
        else changes.push({ machine: t.machine!, jobId: t.jobId, tasks: 1 });
      }
      return changes;
    });
  }

  /** How many tasks `dequeue` leaves in Slurm, whatever is asked for, as it is not certain that they still wait there: on one partition or all, of one job or all. */
  countMayHaveStarted({ machine, jobId }: { machine?: string; jobId?: number }): number {
    return this.get<{ n: number }>(
      `SELECT count(*) AS n FROM tasks WHERE ${WAITS_IN_SLURM} AND ifnull(takeBackUntil, 0) < ? AND machine = ifnull(?, machine) AND jobId = ifnull(?, jobId)`,
      Date.now(), machine ?? null, jobId ?? null,
    )!.n;
  }

  /** Takes pending tasks, by id, back to the global queue: their machine can no longer hold what they need. Returns as `dequeue` does. */
  returnTooLarge(ids: number[]): QueueChange[] {
    return this.takeBack("id IN (SELECT value FROM json_each(?))", [JSON.stringify(ids)], "too_large");
  }

  /** Takes the pending tasks back to the global queue that wait for a partition where their owner's tasks may not start. Returns as `dequeue` does. */
  returnWithoutAccess(): QueueChange[] {
    return this.takeBack(
      `machine IN (SELECT name FROM machines WHERE slurm IS NOT NULL) AND NOT EXISTS (
         SELECT 1 FROM slurm_access a JOIN machines m ON m.id = a.machineId JOIN jobs j ON j.user = a.user COLLATE NOCASE
         WHERE m.name = machine AND j.id = jobId AND a.error IS NULL)`,
      [], "access_lost",
    );
  }

  /** Takes the pending tasks that `which` names back to the global queue. */
  private takeBack(which: string, args: SQLInputValue[], reason: TaskEventReason, by?: ByAgent): QueueChange[] {
    return this.transaction(() => {
      const chosen = `state = 'pending' AND ${which}`;
      const changes = this.all<QueueChange>(
        `SELECT machine, jobId, count(*) AS tasks FROM tasks WHERE ${chosen} GROUP BY machine, jobId ORDER BY machine, jobId`,
        ...args,
      );
      this.record("queued", reason, chosen, args, { by });
      this.run(`UPDATE tasks SET state = 'queued', machine = NULL, queuePos = NULL, enqueuedAt = NULL, bookedMemoryMb = NULL, askMinutes = NULL WHERE ${chosen}`, ...args);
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
   * follow each other without a gap and that need the same, so that what is
   * said of a run holds for each of its tasks: at most `limit` runs, from the
   * first task after queue position `after` (from the start if not given).
   * `tasks` counts the whole queue, `tasksNotShown` the tasks after the runs;
   * `next`, if there are any, is the position to go on from. Positions stay
   * with their tasks and are never handed out twice: a later call shows tasks
   * added or moved to the end meanwhile, but not those moved to the front,
   * and no longer those that left the queue.
   */
  queueOrder(machine: string, limit: number, after?: number): { tasks: number; runs: QueueRun[]; tasksNotShown: number; next: number | null } {
    const runs: QueueRun[] = [];
    let tasksNotShown = 0;
    let next: number | null = null;
    for (const t of this.all<{ jobId: number; idx: number; cores: number; bookedMemoryMb: number; askMinutes: number | null; gpus: number; diskMb: number; enqueuedAt: number; queuePos: number }>(
      "SELECT jobId, idx, cores, bookedMemoryMb, askMinutes, gpus, diskMb, enqueuedAt, queuePos FROM tasks WHERE machine = ? AND state = 'pending' AND queuePos > ? ORDER BY queuePos",
      machine, after ?? Number.MIN_SAFE_INTEGER,
    )) {
      const run = runs.at(-1);
      const continues = run?.jobId === t.jobId && t.idx === run.lastIndex + 1
        && t.cores === run.cores && t.bookedMemoryMb === run.bookedMemoryMb && t.askMinutes === run.askMinutes && t.gpus === run.gpus && t.diskMb === run.diskMb;
      if (tasksNotShown) {
        tasksNotShown++;
      } else if (continues) {
        run.tasks++;
        run.lastIndex = t.idx;
        run.since = Math.min(run.since, t.enqueuedAt);
        next = t.queuePos;
      } else if (runs.length < limit) {
        runs.push({ jobId: t.jobId, tasks: 1, firstIndex: t.idx, lastIndex: t.idx, cores: t.cores, bookedMemoryMb: t.bookedMemoryMb, askMinutes: t.askMinutes, gpus: t.gpus, diskMb: t.diskMb, since: t.enqueuedAt });
        next = t.queuePos;
      } else {
        tasksNotShown++;
      }
    }
    const tasks = this.get<{ n: number }>("SELECT count(*) AS n FROM tasks WHERE machine = ? AND state = 'pending'", machine)!.n;
    return { tasks, runs, tasksNotShown, next: tasksNotShown ? next : null };
  }

  /** The `runTag` of an attempt that begins. Tests put one in its place that they know. */
  newRunTag = (): string => randomBytes(8).toString("hex");

  /** The dispatcher begins to start a pending task; one `forSlurm` is handed over later (`recordHandOver`). False if it is no longer pending. */
  startTask(id: number, forSlurm = false): boolean {
    return this.transaction(() => {
      const now = Date.now();
      const started = this.run(
        "UPDATE tasks SET state = 'running', runTag = ?, placedAt = ?, startedAt = NULL, peakMemoryMb = NULL, slurmReason = NULL, slurmStartsAt = NULL, takeBackUntil = NULL WHERE id = ? AND state = 'pending'",
        this.newRunTag(), forSlurm ? null : now, id,
      ).changes > 0;
      if (!started) return false;
      if (!forSlurm) this.record("running", "started", "t.id = ?", [id]);
      this.run("UPDATE jobs SET waitingSince = ? WHERE id = (SELECT jobId FROM tasks WHERE id = ?)", now, id);
      return true;
    });
  }

  /** A task goes to Slurm now: that its input files had to be delivered first, or it had to wait for a connection, is no part of the time that it waits there. */
  recordHandOver(id: number, handedOver: HandedOver): void {
    this.transaction(() => {
      const now = Date.now();
      this.run("UPDATE tasks SET placedAt = ? WHERE id = ?", now, id);
      this.record("running", "handed_to_slurm", "t.id = ?", [id], { ...handedOver, at: now });
    });
  }

  /** The worker confirmed that the task's process exists. */
  confirmTaskStart(id: number, at = Date.now()): void {
    this.run("UPDATE tasks SET startedAt = ?, queuePos = NULL WHERE id = ? AND state = 'running' AND startedAt IS NULL", at, id);
  }

  /** Slurm has started a task that was handed to it, at `startedAt`. The first time that this is seen it is an entry in the task's history. */
  recordSlurmStart(id: number, startedAt: number): void {
    this.transaction(() => {
      const t = this.get<HandedOver & { placedAt: number }>(
        `SELECT t.placedAt, e.askedMinutes, e.expectedWaitMs FROM tasks t LEFT JOIN task_events e ON e.id =
           (SELECT id FROM task_events WHERE taskId = t.id AND reason = 'handed_to_slurm' ORDER BY id DESC LIMIT 1)
         WHERE t.id = ? AND t.state = 'running' AND t.startedAt IS NULL`,
        id,
      );
      if (!t) return;
      const { placedAt, ...handedOver } = t;
      const at = Math.max(placedAt, startedAt); // by two clocks
      this.record("running", "started", "t.id = ?", [id], { ...handedOver, at, waitedMs: at - placedAt });
      this.confirmTaskStart(id, at);
    });
  }

  /** Slurm's latest starts on a partition after `since`, the last one first. */
  slurmStarts(machine: string, since: number, limit: number): SlurmStart[] {
    // Those that were handed over within the same five minutes, and started within the same five, count as one.
    // All that is said of them is of the one that waited the shortest: SQLite takes it from the row of min(), if that is the only one.
    // Not all starts of a busy week are looked through.
    return this.all<SlurmStart>(
      `SELECT e.at, e.jobId, count(*) AS tasks, t.cores, e.askedMinutes, e.expectedWaitMs, min(e.waitedMs) AS waitedMs
       FROM (SELECT * FROM task_events WHERE machine = ? AND waitedMs IS NOT NULL AND at > ? ORDER BY at DESC LIMIT 1000) e JOIN tasks t ON t.id = e.taskId
       GROUP BY e.jobId, (e.at - e.waitedMs) / 300000, e.at / 300000, t.cores, e.askedMinutes ORDER BY at DESC LIMIT ?`,
      machine, since, limit,
    );
  }

  /** A task that is about to be recorded as over ran for this long. It counts back from now, so that the time it waited for the poll that found it over is no part of it. */
  recordRunTime(id: number, ranMs: number): void {
    this.run("UPDATE tasks SET startedAt = ? WHERE id = ? AND state = 'running'", Date.now() - ranMs, id);
  }

  /** What Slurm says of a task that waits there, and until when that counts; null if it does not say so any more, though not yet what has become of the task. */
  recordSlurmWait(id: number, wait: { reason: string | null; startsAt: number | null; until: number } | null): void {
    this.run("UPDATE tasks SET slurmReason = ?, slurmStartsAt = ?, takeBackUntil = ? WHERE id = ?", wait?.reason ?? null, wait?.startsAt ?? null, wait?.until ?? null, id);
  }

  /** Where a task on a partition runs, also for the entry of its start: Slurm may have been seen to start it just before the node showed. */
  recordNode(id: number, node: string): void {
    this.transaction(() => {
      if (this.run("UPDATE tasks SET node = ?1 WHERE id = ?2 AND node IS NOT ?1", node, id).changes === 0) return;
      this.run("UPDATE task_events SET node = ?1 WHERE taskId = ?2 AND reason = 'started' AND node IS NULL AND attempt = (SELECT attempt FROM tasks WHERE id = ?2)", node, id);
    });
  }

  recordTaskPeak(id: number, peakMemoryMb: number): void {
    this.run("UPDATE tasks SET peakMemoryMb = max(coalesce(peakMemoryMb, 0), ?) WHERE id = ?", peakMemoryMb, id);
  }

  /** The task exited, and left this output. */
  finishTask(id: number, exitCode: number, output: Partial<KeptOutput> = {}): void {
    const { stderrTail, stderrHead, stderrBytes, stdoutTail, stdoutBytes } = { ...NOTHING_KEPT, ...output };
    const jobId = this.get<{ jobId: number }>("SELECT jobId FROM tasks WHERE id = ? AND state = 'running'", id)?.jobId;
    if (jobId === undefined) return;
    this.mayEnd(jobId, () => {
      const state = exitCode === 0 ? "succeeded" : "failed";
      this.record(state, "exited", "t.id = ? AND t.state = 'running'", [id], { exitCode });
      this.run(
        `UPDATE tasks SET state = ?, exitCode = ?, finishedAt = ?, stderrTail = ?, stderrHead = ?, stderrBytes = ?, stdoutTail = ?, stdoutBytes = ?,
           errorLine = ?, failureKey = ?, queuePos = NULL WHERE id = ? AND state = 'running'`,
        state, exitCode, Date.now(), stderrTail, stderrHead, stderrBytes, stdoutTail, stdoutBytes, lastLine(stderrTail), exitCode === 0 ? null : failureKey(exitCode, lastLine(stderrTail)), id,
      );
    });
  }

  /**
   * A task that was about to start fails without having run, for the reason
   * `why`: an input file was not uploaded, so no attempt can succeed. As of
   * any task that never ran, no machine is kept; its history has it. Returns
   * false, changing nothing, if the task is no longer running this attempt.
   */
  failUnstarted(attempt: { id: number; attempt: number }, why: string): boolean {
    return this.transaction(() => {
      const t = this.stillRunning(attempt);
      if (!t) return false;
      return this.mayEnd(t.jobId, () => {
        this.record("failed", "input_missing", "t.id = ?", [t.id]);
        this.run(
          "UPDATE tasks SET state = 'failed', machine = NULL, finishedAt = ?, errorLine = ?, failureKey = ?, queuePos = NULL WHERE id = ?",
          Date.now(), why, failureKey(null, why), t.id,
        );
        return true;
      });
    });
  }

  /** The task as it is now, if it is still running this attempt: not if it was e.g. cancelled or already lost. */
  private stillRunning(attempt: { id: number; attempt: number }): Task | undefined {
    const t = this.getTask(attempt.id);
    return t?.state === "running" && t.attempt === attempt.attempt ? t : undefined;
  }

  /**
   * A running task attempt is over without having ended by itself: its
   * process is gone, it could not be started, Slurm ended it at a limit, or it
   * is stopped for the memory it uses (`memoryMb`, at this moment). The task goes back to the global
   * queue, for a new attempt that the policy agent places again. With `kill`,
   * whatever is left of this attempt is killed at the next poll of its worker.
   * Returns false, changing nothing, if the task is no longer running this attempt.
   */
  loseTask(attempt: { id: number; attempt: number }, reason: "start_failed" | "low_memory" | "process_gone" | "time_limit" | "memory_limit", opts: { kill: boolean; memoryMb?: number }): boolean {
    return this.transaction(() => {
      const t = this.stillRunning(attempt);
      if (!t) return false;
      this.record("queued", reason, "t.id = ?", [t.id], { memoryMb: opts.memoryMb });
      this.requeue(t, opts.kill);
      return true;
    });
  }

  /** Puts a running task back in the global queue; whoever calls it has recorded why. */
  private requeue(t: Task, kill: boolean): void {
    if (kill) this.addKill(t.machine!, runDir(this.getJob(t.jobId)!, t));
    this.run(
      "UPDATE tasks SET state = 'queued', machine = NULL, queuePos = NULL, enqueuedAt = NULL, bookedMemoryMb = NULL, askMinutes = NULL, attempt = attempt + 1, runTag = NULL, placedAt = NULL, startedAt = NULL, node = NULL WHERE id = ?",
      t.id,
    );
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
      const t = this.stillRunning(attempt);
      if (!t) return false;
      this.record("pending", "start_not_sent", "t.id = ?", [t.id]);
      this.run("UPDATE tasks SET state = 'pending', attempt = attempt + 1, runTag = NULL, placedAt = NULL, startedAt = NULL WHERE id = ?", t.id);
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

  /**
   * The tasks of which Slurm has yet to be told to drop an earlier attempt,
   * by id, each with the partition. The attempt may run there: until then the
   * task is started nowhere, or it could run twice.
   */
  awaitingKill(): Map<number, string> {
    const kills = this.all<{ machine: string; runDir: string }>("SELECT machine, runDir FROM pending_kills WHERE machine IN (SELECT name FROM machines WHERE slurm IS NOT NULL)");
    return new Map(kills.map((k) => [taskOf(k.runDir), k.machine]));
  }

  /** Machines on which a cancelled or lost attempt may still be running. */
  machinesWithKills(): string[] {
    return this.all<{ machine: string }>("SELECT DISTINCT machine FROM pending_kills").map((r) => r.machine);
  }

  clearKills(machine: string, runDirs: string[]): void {
    for (const d of runDirs) this.run("DELETE FROM pending_kills WHERE machine = ? AND runDir = ?", machine, d);
  }

  /**
   * Jobs that have had pending tasks for `waitMs` with none started, or that
   * have a task which has waited in Slurm for so long, and which were not
   * reported within that time. Marks them as reported.
   */
  takeLongWaitingJobs(waitMs: number): number[] {
    const cutoff = Date.now() - waitMs;
    const ids = this.all<{ id: number }>(
      `SELECT j.id FROM jobs j
       WHERE j.cancelled = 0 AND coalesce(j.longWaitNotifiedAt, 0) < ?1
         AND (j.waitingSince < ?1 AND EXISTS (SELECT 1 FROM tasks WHERE jobId = j.id AND state = 'pending')
           OR j.id IN (SELECT jobId FROM tasks WHERE ${WAITS_IN_SLURM} AND placedAt < ?1))`,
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
      `SELECT key, exitCode, errorLine, g.tasks, lastAt FROM (
         SELECT failureKey AS key, count(*) AS tasks, max(finishedAt) AS lastAt, max(id) AS one FROM tasks
         WHERE jobId = ? AND state = 'failed' GROUP BY failureKey ORDER BY tasks DESC, lastAt DESC LIMIT ?
       ) g JOIN tasks t ON t.id = g.one ORDER BY g.tasks DESC, lastAt DESC`,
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
      waitingInSlurm: counts.running ? this.waitingInSlurm(jobId) : 0,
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
      const insertMachine = this.prepare("INSERT INTO machine_samples (at, machineId, usedCores, scheduledMemoryMb, load1, memoryInUseMb, waitingCores, takenCores) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
      for (const { partition: p, ...m } of machines) {
        insertMachine.run(at, m.id, m.usedCores, m.scheduledMemoryMb, m.load1, m.memoryInUseMb, p?.waitingCores ?? null, p?.takenCores ?? null);
      }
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
    const rows = this.all<Omit<MachineUse, "partition"> & PartitionUse & { at: number; name: string; isPartition: number }>(
      `SELECT s.at, m.name, m.slurm IS NOT NULL AS isPartition, round(s.usedCores, 2) AS usedCores, round(s.scheduledMemoryMb) AS scheduledMemoryMb,
         round(s.load1, 2) AS load1, round(s.memoryInUseMb) AS memoryInUseMb, s.waitingCores, s.takenCores
       FROM machine_samples s JOIN machines m ON m.id = s.machineId
       WHERE s.at >= ? AND s.machineId = ifnull(?, s.machineId) ORDER BY s.at`,
      since, machineId ?? null,
    );
    const at = [...new Set(rows.map((r) => r.at))];
    const place = new Map(at.map((t, i) => [t, i]));
    const none = () => new Array<number | null>(at.length).fill(null);
    const machines = new Map<string, MachineHistory["machines"][string]>();
    for (const r of rows) {
      if (!machines.has(r.name)) {
        machines.set(r.name, {
          usedCores: none(), scheduledMemoryMb: none(), load1: none(), memoryInUseMb: none(),
          ...(r.isPartition && { partition: { waitingCores: none(), takenCores: none() } }),
        });
      }
      const m = machines.get(r.name)!;
      const i = place.get(r.at)!;
      m.usedCores[i] = r.usedCores;
      m.scheduledMemoryMb[i] = r.scheduledMemoryMb;
      m.load1[i] = r.load1;
      m.memoryInUseMb[i] = r.memoryInUseMb;
      if (!m.partition) continue;
      m.partition.waitingCores[i] = r.waitingCores;
      m.partition.takenCores[i] = r.takenCores;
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

  // ---- memory: declared, booked and used

  /** Declared against observed memory, for each program and declaration in the most recent jobs. */
  memoryGroups(limit: number): MemoryGroup[] {
    return this.all<MemoryGroup>(
      `SELECT t.jobId, j.name AS jobName, j.user, t.fingerprint, t.memoryMb AS declaredMb, max(t.peakMemoryMb) AS observedPeakMb, sum(t.peakMemoryMb > 0) AS tasks,
         (SELECT count(*) FROM tasks l WHERE l.jobId = t.jobId AND l.fingerprint = t.fingerprint AND l.memoryMb = t.memoryMb
            AND l.state IN ${LIVE}) AS liveTasks,
         (SELECT max(l.bookedMemoryMb) FROM tasks l WHERE l.jobId = t.jobId AND l.fingerprint = t.fingerprint AND l.memoryMb = t.memoryMb
            AND l.state IN ${LIVE}) AS scheduledMb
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

  private toMessage = (r: Row): Message => ({ ...(r as unknown as Message), question: !!r.question, needsAction: !!r.needsAction });

  /** One of the policy agent's is also for its user's webhook, and, if somebody has to answer or to act, for their mail. */
  addMessage(sessionId: number, m: Pick<Message, "text"> & Partial<Pick<Message, "author" | "token" | "question" | "needsAction" | "runId">>): Message {
    return this.transaction(() => {
      const at = Date.now();
      const { id } = this.run(
        "INSERT INTO messages (sessionId, author, token, text, question, needsAction, runId, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        sessionId, m.author ?? null, m.token ?? null, m.text, m.question ? 1 : 0, m.needsAction ? 1 : 0, m.runId ?? null, at,
      );
      if ((m.author ?? null) === null) {
        this.run(
          `INSERT INTO notices (user, channel, messageId, at)
             SELECT w.user, 'webhook', ?1, ?2 FROM sessions s JOIN webhooks w ON w.user = s.user COLLATE NOCASE WHERE s.id = ?3
             UNION ALL
             SELECT a.user, 'mail', ?1, ?2 FROM sessions s JOIN mail_addresses a ON a.user = s.user COLLATE NOCASE WHERE s.id = ?3 AND a.address IS NOT NULL AND ?4`,
          id, at, sessionId, m.question || m.needsAction ? 1 : 0,
        );
      }
      return this.getMessage(id)!;
    });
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

  // ---- what users are told outside the website (notifier.ts)

  getWebhook(user: string): Webhook | undefined {
    return this.get<Webhook>("SELECT * FROM webhooks WHERE user = ?", user);
  }

  /** In place of the one there was, if any. What that one had not been told yet, this one is. */
  setWebhook(hook: Pick<Webhook, "user" | "url" | "secret">): void {
    this.run("INSERT OR REPLACE INTO webhooks (user, url, secret) VALUES (?, ?, ?)", hook.user, hook.url, hook.secret);
  }

  deleteWebhook(user: string): void {
    this.transaction(() => {
      this.run("DELETE FROM webhooks WHERE user = ?", user);
      this.dropNotices("webhook", user);
    });
  }

  /** How an attempt ended; nothing if the user has set another webhook since. */
  noteWebhook({ user, secret }: Pick<Webhook, "user" | "secret">, error: string | null): void {
    this.run("UPDATE webhooks SET error = ?1, deliveredAt = CASE WHEN ?1 IS NULL THEN ?2 ELSE deliveredAt END WHERE user = ?3 AND secret = ?4", error, Date.now(), user, secret);
  }

  getMailAddress(user: string): MailAddress | undefined {
    return this.get<MailAddress>("SELECT * FROM mail_addresses WHERE user = ?", user);
  }

  /** An address that the user has yet to confirm; until then mail goes where it went. */
  askMailAddress(user: string, address: string, codeHash: string): void {
    this.run(
      `INSERT INTO mail_addresses (user, asked, askedCode, askedAt) VALUES (?, ?, ?, ?)
       ON CONFLICT(user) DO UPDATE SET asked = excluded.asked, askedCode = excluded.askedCode, askedAt = excluded.askedAt`,
      user, address, codeHash, Date.now(),
    );
  }

  /** The address with this code is the user's from now on, if it was asked for after `since`. */
  confirmMailAddress(user: string, codeHash: string, since: number): boolean {
    return (
      this.run(
        `UPDATE mail_addresses SET address = asked, error = NULL, asked = NULL, askedCode = NULL, askedAt = NULL
         WHERE user = ? AND askedCode = ? AND askedAt > ?`,
        user, codeHash, since,
      ).changes > 0
    );
  }

  deleteMailAddress(user: string): void {
    this.transaction(() => {
      this.run("DELETE FROM mail_addresses WHERE user = ?", user);
      this.dropNotices("mail", user);
    });
  }

  /** How sending to an address ended; nothing if the user has another one by now. */
  noteMail({ user, address }: Pick<MailAddress, "user" | "address">, error: string | null): void {
    this.run("UPDATE mail_addresses SET error = ?1, sentAt = CASE WHEN ?1 IS NULL THEN ?2 ELSE sentAt END WHERE user = ?3 AND address = ?4", error, Date.now(), user, address);
  }

  /** The users who are still to be told something. */
  toTell(channel: Channel): string[] {
    return this.all<{ user: string }>("SELECT DISTINCT user FROM notices WHERE channel = ?", channel).map((r) => r.user);
  }

  /** What a user is still to be told, oldest first. */
  notices(channel: Channel, user: string, limit = -1): Notice[] {
    return this.all<Notice>("SELECT id, user, messageId, jobId, ended, at FROM notices WHERE channel = ? AND user = ? ORDER BY id LIMIT ?", channel, user, limit);
  }

  countNotices(channel: Channel, user: string): number {
    return this.get<{ n: number }>("SELECT count(*) AS n FROM notices WHERE channel = ? AND user = ?", channel, user)!.n;
  }

  deleteNotice(id: number): void {
    this.run("DELETE FROM notices WHERE id = ?", id);
  }

  /** What one user, or with null everybody, was still to be told since before `before`, or ever. */
  dropNotices(channel: Channel, user: string | null, before = Number.MAX_SAFE_INTEGER): void {
    this.run("DELETE FROM notices WHERE channel = ?1 AND (?2 IS NULL OR user = ?2) AND at < ?3", channel, user, before);
  }

  /** Whether somebody has written in the session since this message: they have seen it. */
  wroteSince(message: Pick<Message, "id" | "sessionId">): boolean {
    return this.get("SELECT 1 FROM messages WHERE sessionId = ? AND id > ? AND author IS NOT NULL LIMIT 1", message.sessionId, message.id) !== undefined;
  }

  /** Makes a change that may end a job; if it does, that is for its owner's webhook. */
  private mayEnd<T>(jobId: number, change: () => T): T {
    return this.transaction(() => {
      const goesOn = () => this.get(`SELECT 1 FROM jobs WHERE id = ? AND ${UNFINISHED}`, jobId) !== undefined;
      const before = goesOn();
      const result = change();
      const user = before && !goesOn() && this.getWebhook(this.getJob(jobId)!.user)?.user;
      if (user) {
        const { state, taskCounts } = this.getJobSummary(jobId)!;
        this.run("INSERT INTO notices (user, channel, jobId, ended, at) VALUES (?, 'webhook', ?, ?, ?)", user, jobId, JSON.stringify({ state, taskCounts }), Date.now());
      }
      return result;
    });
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

  // ---- briefings: what small models wrote for the policy agent about waiting tasks, some of a job at a time

  /** The jobs with tasks in the global queue that may be put in a machine's queue: not those their owners hold. */
  jobsWithQueuedTasks(): number[] {
    return this.all<{ id: number }>(
      "SELECT id FROM jobs WHERE held = 0 AND cancelled = 0 AND EXISTS (SELECT 1 FROM tasks WHERE jobId = jobs.id AND state = 'queued') ORDER BY id",
    ).map((r) => r.id);
  }

  /**
   * Waiting tasks of a job on which a briefing is to be written, by index and
   * in that order, at most `limit` and none of `except`: those that have none
   * for their next attempt. If there are none of these, those whose briefing
   * does not know all that users have said since: in the job's session or
   * another one of its owner's that counts now, or by the end of one. Of
   * these only as many are looked at as a run of the agent is given: of a
   * job with many thousands of tasks, each word would else cost hundreds of
   * briefings, most of them long before they are of use.
   */
  tasksToBrief(jobId: number, except: number[], limit: number): number[] {
    const but = "t.idx NOT IN (SELECT value FROM json_each(?))";
    const indices = (sql: string, ...args: SQLInputValue[]) => this.all<{ idx: number }>(sql, ...args).map((r) => r.idx);
    const without = indices(
      `SELECT t.idx FROM tasks t WHERE t.jobId = ? AND t.state = 'queued' AND NOT EXISTS (SELECT 1 FROM task_briefings b WHERE ${BRIEFED}) AND ${but} ORDER BY t.idx LIMIT ?`,
      jobId, JSON.stringify(except), limit,
    );
    if (without.length > 0) return without;
    const { at } = this.get<{ at: number | null }>(
      `SELECT max((SELECT ifnull(max(m.at), 0) FROM sessions s JOIN messages m ON m.sessionId = s.id
                   WHERE m.author IS NOT NULL AND (s.id = j.sessionId OR (s.user = j.user COLLATE NOCASE AND s.status IN ('open', 'lasting')))),
                  (SELECT ifnull(max(max(ifnull(endedAt, 0), iif(status IN ('done', 'declined'), resolvedAt, 0))), 0) FROM sessions WHERE user = j.user COLLATE NOCASE)) AS at
       FROM jobs j WHERE j.id = ?`,
      jobId,
    )!;
    return indices(
      `SELECT t.idx FROM (SELECT t.idx, b.briefingId FROM tasks t JOIN task_briefings b ON ${BRIEFED} WHERE t.jobId = ? AND t.state = 'queued' ORDER BY ${NEXT} LIMIT ?) t
         JOIN briefings w ON w.id = t.briefingId
       WHERE w.at <= ? AND ${but} ORDER BY t.idx LIMIT ?`,
      jobId, this.mostForAgent(), at, JSON.stringify(except), limit,
    );
  }

  /** Whether a briefing is still to come on some of a job's waiting tasks, before which the policy agent is not given them. */
  awaitsBriefing(jobId: number): boolean {
    return !!this.get(
      // The latest first, as it is most often they.
      `SELECT 1 FROM jobs j JOIN tasks t ON t.jobId = j.id WHERE j.id = ? AND j.held = 0 AND t.state = 'queued'
         AND NOT EXISTS (SELECT 1 FROM task_briefings WHERE taskId = t.id AND attempt = t.attempt) ORDER BY t.idx DESC LIMIT 1`,
      jobId,
    );
  }

  /** How many waiting tasks a run of the policy agent is given at most: as many as the cluster worked off lately. */
  mostForAgent(): number {
    return Math.max(this.countFinishedSince(Date.now() - 6 * 3_600_000), 1000);
  }

  /**
   * The waiting tasks that a run of the policy agent is given: those with a
   * briefing, or on which several attempts at one failed. If there are more
   * than `mostForAgent`, the jobs take turns, so that a large one does not
   * hide a small one. What a run does not place comes again after all others.
   */
  tasksForAgent(): Selection {
    const rows = this.all<{ jobId: number; idx: number }>(
      `SELECT jobId, idx FROM (
         SELECT t.jobId, t.idx, row_number() OVER (PARTITION BY t.jobId ORDER BY ${NEXT}) AS turn
         FROM jobs j CROSS JOIN tasks t ON t.jobId = j.id JOIN task_briefings b ON b.taskId = t.id AND b.attempt = t.attempt
         WHERE j.held = 0 AND j.cancelled = 0 AND t.state = 'queued')
       ORDER BY turn, jobId LIMIT ?`,
      this.mostForAgent(),
    );
    return new Map([...Map.groupBy(rows, (r) => r.jobId)].map(([jobId, of]) => [jobId, of.map((r) => r.idx)]));
  }

  /** Notes that a run of the policy agent was given these tasks: the next ones are given the others first. */
  noteGiven(runId: number, tasks: Selection): void {
    this.transaction(() => {
      for (const [jobId, indices] of tasks)
        this.run("UPDATE task_briefings SET givenTo = ? WHERE taskId IN (SELECT id FROM tasks WHERE jobId = ? AND state = 'queued' AND idx IN (SELECT value FROM json_each(?)))", runId, jobId, JSON.stringify(indices));
    });
  }

  /** The last entry of all tasks' histories. */
  latestTaskEvent(): number {
    return this.get<{ id: number }>("SELECT ifnull(max(id), 0) AS id FROM task_events")!.id;
  }

  /** The tasks that a run of the policy agent has taken back to the global queue since an entry of the tasks' histories. */
  takenBackBy(runId: number, since: number): Selection {
    const rows = this.all<{ jobId: number; idx: number }>(
      "SELECT DISTINCT t.jobId, t.idx FROM task_events e JOIN tasks t ON t.id = e.taskId WHERE e.id > ? AND e.runId = ? AND e.reason = 'dequeued'",
      since, runId,
    );
    return new Map([...Map.groupBy(rows, (r) => r.jobId)].map(([jobId, of]) => [jobId, of.map((r) => r.idx)]));
  }

  /** The briefings on a job's waiting tasks, the oldest first, each with the indices of those it is about; only on tasks with one of `indices`, if given. */
  briefings(jobId: number, indices?: number[]): (Briefing & { indices: number[] })[] {
    return this.all<Row>(
      `SELECT w.id, w.runId, w.at, w.estimate, w.notes, json_group_array(t.idx) AS indices
       FROM tasks t JOIN task_briefings b ON ${BRIEFED} JOIN briefings w ON w.id = b.briefingId
       WHERE t.jobId = ?1 AND t.state = 'queued' AND ${among("?2", indices)} GROUP BY w.id ORDER BY w.id`,
      jobId, indices ? JSON.stringify(indices) : null,
    ).map((r) => ({ ...r, notes: JSON.parse(r.notes as string), indices: JSON.parse(r.indices as string) }) as unknown as Briefing & { indices: number[] });
  }

  /** What everybody is shown of the briefings on a job's waiting tasks: how many there are, the last of them, and the notes of the latest 20. Null if there are none. */
  briefingsShown(jobId: number): { count: number; runId: number; at: number; notes: BriefingNote[] } | null {
    const latest = this.all<Row>(
      `WITH here AS (SELECT DISTINCT b.briefingId AS id FROM tasks t JOIN task_briefings b ON ${BRIEFED} WHERE t.jobId = ? AND t.state = 'queued')
       SELECT w.runId, w.at, w.notes, (SELECT count(*) FROM here) AS count FROM here JOIN briefings w ON w.id = here.id ORDER BY w.id DESC LIMIT 20`,
      jobId,
    ).map((r) => ({ ...r, notes: JSON.parse(r.notes as string) }) as unknown as Briefing & { count: number });
    const [last] = latest;
    return last ? { count: last.count, runId: last.runId, at: last.at, notes: distinctNotes(latest).map(({ kind, text }) => ({ kind, text })) } : null;
  }

  /** The SELECT of the last briefing on tasks of a job, whether they still wait or not. */
  latestEstimate(jobId: number): string | undefined {
    return this.get<{ estimate: string }>("SELECT estimate FROM briefings WHERE jobId = ? ORDER BY at DESC, id DESC LIMIT 1", jobId)?.estimate;
  }

  /**
   * Records what a run wrote, in place of what the tasks' last briefings said. Tasks of which
   * an attempt ended since its `at` are left without one: it does not know why.
   * Returns for how many waiting tasks it may change what can be done with them:
   * they had none that held for them, no estimate, or a higher one.
   */
  addBriefing(jobId: number, { tasks, ...b }: Omit<Briefing, "id"> & { tasks: Estimate[] }): number {
    return this.transaction(() => {
      const { id } = this.run("INSERT INTO briefings (jobId, runId, at, estimate, notes) VALUES (?, ?, ?, ?, ?)", jobId, b.runId, b.at, b.estimate, JSON.stringify(b.notes));
      const json = JSON.stringify(tasks);
      const known = `NOT EXISTS (SELECT 1 FROM task_events WHERE taskId = value ->> 'taskId' AND attempt < value ->> 'attempt' AND at >= ? AND ${SENT_BACK})`;
      const news = this.get<{ n: number }>(
        `-- The estimates first: SQLite would go through all waiting tasks for each.
         SELECT count(*) AS n FROM json_each(?) CROSS JOIN tasks t ON t.id = value ->> 'taskId' AND t.attempt = value ->> 'attempt' AND t.state = 'queued'
           LEFT JOIN task_briefings b ON b.taskId = t.id AND b.attempt = t.attempt
         WHERE ${known} AND (b.taskId IS NULL OR (b.memoryMb IS NULL AND value ->> 'memoryMb' IS NOT NULL) OR value ->> 'memoryMb' < b.memoryMb)`,
        json, b.at,
      )!.n;
      // Also of those that were put in a queue meanwhile: they may be taken out again.
      this.run(
        `INSERT INTO task_briefings (taskId, attempt, kind, memoryMb, basis, briefingId)
         SELECT value ->> 'taskId', value ->> 'attempt', value ->> 'kind', value ->> 'memoryMb', value ->> 'basis', ? FROM json_each(?)
         WHERE ${known} ON CONFLICT (taskId) DO UPDATE SET attempt = excluded.attempt, kind = excluded.kind, memoryMb = excluded.memoryMb, basis = excluded.basis, briefingId = excluded.briefingId, givenTo = NULL`,
        id, json, b.at,
      );
      return news;
    });
  }

  /** The policy agent is to be given a job's tasks that wait for a briefing, or those of `indices` among them, although none could be written. Returns how many these are. */
  giveUpBriefing(jobId: number, indices?: number[]): number {
    return this.run(
      `INSERT INTO task_briefings (taskId, attempt, kind, basis) SELECT t.id, t.attempt, '', '' FROM tasks t
       WHERE t.jobId = ?1 AND t.state = 'queued' AND ${among("?2", indices)} AND NOT EXISTS (SELECT 1 FROM task_briefings WHERE taskId = t.id AND attempt = t.attempt)
       ON CONFLICT (taskId) DO UPDATE SET attempt = excluded.attempt, kind = excluded.kind, memoryMb = NULL, basis = excluded.basis, briefingId = NULL, givenTo = NULL`,
      jobId, indices ? JSON.stringify(indices) : null,
    ).changes;
  }

  /** What the SELECT of a briefing says by now of its tasks that still wait. */
  renewEstimates(briefingId: number, tasks: Estimate[]): void {
    this.run(
      `UPDATE task_briefings SET kind = value ->> 'kind', memoryMb = value ->> 'memoryMb', basis = value ->> 'basis' FROM json_each(?)
       WHERE taskId = value ->> 'taskId' AND attempt = value ->> 'attempt' AND briefingId = ?`,
      JSON.stringify(tasks), briefingId,
    );
  }

  /** A job's tasks in the global queue as they are now, by kind, the largest kinds first and last those without a briefing; only those with one of `indices`, if given. */
  waitingByKind(jobId: number, indices?: number[]): WaitingKind[] {
    const rows = this.all<{ kind: string | null; why: string | null; memoryMb: number | null; tasks: number }>(
      `SELECT b.kind, b.memoryMb, (SELECT reason FROM task_events WHERE id = (SELECT max(id) FROM task_events WHERE taskId = t.id AND ${SENT_BACK})) AS why, count(*) AS tasks
       FROM tasks t LEFT JOIN task_briefings b ON ${BRIEFED}
       WHERE t.jobId = ?1 AND t.state = 'queued' AND ${among("?2", indices)} GROUP BY 1, 2, 3 ORDER BY b.memoryMb`,
      jobId, indices ? JSON.stringify(indices) : null,
    );
    const kinds = [...Map.groupBy(rows, (r) => r.kind)].map(([kind, of]): WaitingKind => {
      const tasks = of.reduce((n, r) => n + r.tasks, 0);
      const cameBack: Record<string, number> = {};
      for (const { why, tasks } of of) if (why !== null) cameBack[why] = (cameBack[why] ?? 0) + tasks;
      const known = of.flatMap((r) => (r.memoryMb === null ? [] : [{ mb: r.memoryMb, tasks: r.tasks }]));
      const estimated = known.reduce((n, r) => n + r.tasks, 0);
      let place = 0;
      const memoryMb = known.length ? { lowest: known[0]!.mb, median: known.find((r) => (place += r.tasks) >= estimated / 2)!.mb, highest: known.at(-1)!.mb } : null;
      return { kind, tasks, cameBack, memoryMb, withoutEstimate: tasks - estimated };
    });
    return kinds.sort((a, b) => Number(a.kind === null) - Number(b.kind === null) || b.tasks - a.tasks);
  }

  /** Of a job's tasks in the global queue but those of `except`: how many the policy agent could be given, and on how many a briefing is still to come. */
  countBriefed(jobId: number, except: number[]): { briefed: number; notBriefedYet: number } {
    return this.get(
      `SELECT count(b.taskId) AS briefed, count(*) - count(b.taskId) AS notBriefedYet FROM tasks t LEFT JOIN task_briefings b ON b.taskId = t.id AND b.attempt = t.attempt
       WHERE t.jobId = ? AND t.state = 'queued' AND t.idx NOT IN (SELECT value FROM json_each(?))`,
      jobId, JSON.stringify(except),
    )!;
  }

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

  /** The runs of the policy agent, or of a briefing on this job, since the last one that succeeded: failed attempts, and one that may be under way. */
  private static readonly sinceSuccess = (briefs: string) =>
    `briefs IS ${briefs} AND id > coalesce((SELECT max(id) FROM agent_runs WHERE briefs IS ${briefs} AND finishedAt IS NOT NULL AND error IS NULL), 0)`;

  /** `briefs`: the job that it writes a briefing on, if it does. */
  startAgentRun(run: Pick<AgentRunDetail, "provider" | "model" | "instructions" | "prompt"> & { eventIds: number[]; briefs?: number }): number {
    return this.transaction(() => {
      const { id } = this.run(
        `INSERT INTO agent_runs (startedAt, attempt, provider, model, instructions, prompt, briefs)
         VALUES (?1, (SELECT count(*) + 1 FROM agent_runs WHERE ${Store.sinceSuccess("?6")}), ?2, ?3, ?4, ?5, ?6)`,
        Date.now(), run.provider, run.model, run.instructions, run.prompt, run.briefs ?? null,
      );
      for (const eventId of run.eventIds) this.run("INSERT INTO agent_run_events (runId, eventId) VALUES (?, ?)", id, eventId);
      return id;
    });
  }

  addAgentStep(runId: number, step: Omit<AgentStep, "at">): void {
    this.run(
      "INSERT INTO agent_steps (runId, step, at, reasoning, text, toolCalls, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, costUsd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      runId, step.step, Date.now(), step.reasoning, step.text, JSON.stringify(step.toolCalls),
      step.inputTokens, step.cachedInputTokens, step.cacheWriteTokens, step.outputTokens, step.costUsd,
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

  /** The policy agent's failed attempts since its last run that succeeded, if any; those with one of the errors `except` do not count. */
  agentFailures(...except: string[]): { since: number; attempts: number; error: string } | null {
    const failed = `FROM agent_runs WHERE ${Store.sinceSuccess("NULL")} AND error IS NOT NULL AND error NOT IN (SELECT value FROM json_each(?1))`;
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
    return this.get("SELECT 1 FROM agent_runs WHERE finishedAt IS NULL AND briefs IS NULL") !== undefined || this.changesForSession(sessionId).some((c) => c.action !== "send_message");
  }

  /** The columns of a run as listed: without what it was given, which may be long. */
  private static readonly RUN_COLUMNS = `id, startedAt, finishedAt, attempt, provider, model, summary, error, briefs,
    (SELECT sum(inputTokens) FROM agent_steps WHERE runId = agent_runs.id) AS inputTokens,
    (SELECT sum(cachedInputTokens) FROM agent_steps WHERE runId = agent_runs.id) AS cachedInputTokens,
    (SELECT sum(cacheWriteTokens) FROM agent_steps WHERE runId = agent_runs.id) AS cacheWriteTokens,
    (SELECT sum(outputTokens) FROM agent_steps WHERE runId = agent_runs.id) AS outputTokens,
    (SELECT iif(count(*) = count(costUsd), sum(costUsd), NULL) FROM agent_steps WHERE runId = agent_runs.id) AS costUsd`;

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
    const steps = this.all<Row>("SELECT step, at, reasoning, text, toolCalls, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, costUsd FROM agent_steps WHERE runId = ? ORDER BY step", id);
    return {
      ...(this.toAgentRun(r) as Omit<AgentRunDetail, "steps">),
      steps: steps.map((s) => ({ ...(s as unknown as AgentStep), toolCalls: JSON.parse(s.toolCalls as string) })),
    };
  }

  private agentRunWhere({ job, user, session }: AgentRunFilter): { where: string; args: SQLInputValue[] } {
    const conditions = ["1"];
    const args: SQLInputValue[] = [];
    /** Runs given an event, or with a change, whose JSON matches; the condition is written for `COLUMN`. */
    const about = (condition: string, value: SQLInputValue, briefings?: string) => {
      const on = (column: string) => condition.replaceAll("COLUMN", column);
      conditions.push(`id IN (
        SELECT re.runId FROM agent_run_events re JOIN agent_events e ON e.id = re.eventId WHERE ${on("event")}
        UNION SELECT runId FROM agent_log WHERE ${on("detail")}
        ${briefings === undefined ? "" : `UNION SELECT id FROM agent_runs WHERE ${briefings}`})`);
      args.push(value, value, ...(briefings === undefined ? [] : [value]));
    };
    if (job !== undefined) about("json_extract(COLUMN, '$.jobId') = ?", job, "briefs = ?");
    if (session !== undefined) about("json_extract(COLUMN, '$.sessionId') = ?", session);
    // What is about a job or a session may not name its owner.
    if (user !== undefined) {
      about(
        `coalesce(json_extract(COLUMN, '$.user'), (SELECT user FROM jobs WHERE jobs.id = json_extract(COLUMN, '$.jobId')),
           (SELECT user FROM sessions WHERE sessions.id = json_extract(COLUMN, '$.sessionId'))) = ? COLLATE NOCASE`,
        user,
        "briefs IN (SELECT id FROM jobs WHERE user = ? COLLATE NOCASE)",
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
