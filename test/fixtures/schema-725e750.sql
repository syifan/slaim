CREATE TABLE users (
  login TEXT PRIMARY KEY COLLATE NOCASE,   -- GitHub logins are case-insensitive
  isAdmin INTEGER NOT NULL DEFAULT 0,
  quotaCores REAL,
  createdAt INTEGER NOT NULL
);
CREATE TABLE tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL REFERENCES users(login) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,              -- 'api' (made by the user) | 'session' (website login)
  hash TEXT NOT NULL UNIQUE,
  createdAt INTEGER NOT NULL,
  lastUsedAt INTEGER
);
CREATE TABLE machines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,     -- never reused: tells a registration from a later one of the same name
  name TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  port INTEGER,
  sshUser TEXT NOT NULL,
  workDir TEXT NOT NULL,                    -- relative to the SSH user's home
  labels TEXT NOT NULL DEFAULT '[]',
  capCores REAL, capMemoryMb REAL, capGpus INTEGER,
  preference INTEGER NOT NULL DEFAULT 0,    -- higher is used first
  status TEXT NOT NULL DEFAULT 'unprobed',  -- 'unprobed' | 'ready' | 'unreachable' | 'error'
  draining INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  os TEXT, arch TEXT, cores INTEGER, memoryMb REAL, gpus INTEGER,
  load1 REAL, freeMemoryMb REAL, freeDiskMb REAL, measuredAt INTEGER,
  createdAt INTEGER NOT NULL
);
CREATE TABLE jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  intent TEXT NOT NULL DEFAULT '',
  priority INTEGER NOT NULL DEFAULT 0,
  os TEXT, arch TEXT, labels TEXT NOT NULL DEFAULT '[]',
  token TEXT NOT NULL,             -- handed to the job's tasks; grants read access to its inputs only
  held INTEGER NOT NULL DEFAULT 0,
  cancelled INTEGER NOT NULL DEFAULT 0,
  lastPlacedAt INTEGER,            -- when a task of the job was last placed; stays when that attempt is lost
  longWaitNotifiedAt INTEGER,
  createdAt INTEGER NOT NULL
);
CREATE INDEX jobs_user ON jobs(user COLLATE NOCASE);
CREATE TABLE tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  jobId INTEGER NOT NULL REFERENCES jobs(id),
  idx INTEGER NOT NULL,
  command TEXT NOT NULL,
  env TEXT NOT NULL DEFAULT '{}',
  cores REAL NOT NULL, memoryMb REAL NOT NULL, gpus INTEGER NOT NULL, diskMb REAL NOT NULL,
  fingerprint TEXT NOT NULL,       -- names the program, whatever its argument values
  commandKey TEXT NOT NULL,        -- names the exact command and environment
  state TEXT NOT NULL DEFAULT 'pending',
  machine TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  exitCode INTEGER,
  peakMemoryMb REAL,
  placedAt INTEGER,                -- the scheduler chose a machine
  startedAt INTEGER,               -- the worker confirmed the start
  finishedAt INTEGER,
  stderrTail TEXT,                 -- text decoded from the end of stderr, read when the task exited
  errorLine TEXT,                  -- the last line of that
  failureKey TEXT                  -- of a failed task: names its group, by exit code and that line
);
CREATE INDEX tasks_job_state ON tasks(jobId, state, fingerprint, memoryMb, peakMemoryMb, cores, gpus, diskMb);
CREATE INDEX tasks_job_finished ON tasks(jobId, finishedAt);
CREATE INDEX tasks_state_finished ON tasks(state, finishedAt);
CREATE INDEX tasks_machine_state ON tasks(machine, state);
CREATE INDEX tasks_fingerprint ON tasks(fingerprint, finishedAt);
CREATE INDEX tasks_completed_command ON tasks(commandKey, finishedAt, jobId, state, peakMemoryMb)
  WHERE state = 'succeeded' AND peakMemoryMb > 0;
CREATE TABLE pending_kills (
  machine TEXT NOT NULL,
  runDir TEXT NOT NULL,
  PRIMARY KEY (machine, runDir)
);
CREATE TABLE requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',   -- 'open' | 'done' | 'declined'
  resolution TEXT,
  runId INTEGER,
  createdAt INTEGER NOT NULL,
  resolvedAt INTEGER
);
CREATE TABLE policies (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  author TEXT NOT NULL,
  createdAt INTEGER NOT NULL
);
CREATE TABLE reservations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  machine TEXT NOT NULL,
  user TEXT NOT NULL,
  startsAt INTEGER NOT NULL,
  endsAt INTEGER NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active', -- 'active' | 'cancelled' | 'expired'
  createdAt INTEGER NOT NULL
);
CREATE TABLE params (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE audit_log (     -- changes admins made to settings
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  user TEXT NOT NULL,
  key TEXT NOT NULL,
  oldValue TEXT NOT NULL,
  newValue TEXT NOT NULL
);
CREATE TABLE agent_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  startedAt INTEGER NOT NULL,
  finishedAt INTEGER,
  events TEXT NOT NULL,
  summary TEXT,
  error TEXT
);
CREATE TABLE agent_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  runId INTEGER NOT NULL REFERENCES agent_runs(id),
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE INDEX agent_log_at ON agent_log(at);
CREATE TABLE usage_samples (  -- the cluster's use every few minutes, for the history chart
  at INTEGER PRIMARY KEY,
  running INTEGER NOT NULL,
  waiting INTEGER NOT NULL
);
CREATE TABLE usage_by_user (
  at INTEGER NOT NULL REFERENCES usage_samples(at) ON DELETE CASCADE,
  user TEXT NOT NULL,
  cores REAL NOT NULL,
  running INTEGER NOT NULL,
  waiting INTEGER NOT NULL,
  PRIMARY KEY (at, user)
);
