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
CREATE INDEX IF NOT EXISTS task_events_sent_back ON task_events(taskId, reason) WHERE reason IN ('start_failed', 'low_memory', 'machine_lost', 'process_gone', 'time_limit', 'memory_limit', 'too_large', 'access_lost');
CREATE INDEX IF NOT EXISTS task_events_sent_back_job ON task_events(jobId, at) WHERE reason IN ('start_failed', 'low_memory', 'machine_lost', 'process_gone', 'time_limit', 'memory_limit', 'too_large', 'access_lost');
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
CREATE TABLE IF NOT EXISTS briefings (      -- the latest on each job's waiting tasks
  jobId INTEGER PRIMARY KEY REFERENCES jobs(id),
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  at INTEGER NOT NULL,                      -- when the run began: of what has happened since it may know nothing
  estimate TEXT NOT NULL,                   -- the SELECT that gave each task its row in task_briefings
  notes TEXT NOT NULL                       -- JSON: [{kind, text}]
);
CREATE TABLE IF NOT EXISTS task_briefings ( -- what the latest briefing that was about a task said of it
  taskId INTEGER PRIMARY KEY REFERENCES tasks(id),
  attempt INTEGER NOT NULL,                 -- it holds for this one only: of a task that came back since, it does not know why
  kind TEXT NOT NULL,
  memoryMb REAL,                            -- what the task is estimated to need; null if nothing told it
  basis TEXT NOT NULL                       -- what that goes by, in the model's words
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
