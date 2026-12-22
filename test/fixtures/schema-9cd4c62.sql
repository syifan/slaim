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
