# slaim requirements

slaim is a lightweight cluster job scheduler for teams whose members mostly
submit work through AI agents. It schedules programs onto a set of bare-metal
machines over SSH, and uses an LLM policy agent to turn what people say in
natural language ("this is urgent", "I need machine X exclusively for two days")
and the admins' global note into scheduling decisions.

Items under **Deferred** are agreed to be left out of the first version.

## Users and roles

- **Users** are members of a team. They submit and query work through their
  own agents, which call slaim's REST API. They and slaim's policy agent can
  write to each other in sessions, one per job and one for anything else a user
  starts; slaim sends nothing by itself:
  users and their agents look at the API and the website.
- **Admins** (one or more) manage the cluster and write scheduling policy in
  natural language, in the global note or in sessions, e.g. "use the x86 machines before the arm64 ones" or
  "user alice has higher priority this week".
- Identity is GitHub login through the **OAuth Device Flow** (as in
  `gh auth login`): the website shows a code, the user enters it at
  github.com/login/device. Device Flow needs only a public client ID, no
  secret and no callback URL, so slaim ships a built-in client ID and a
  deployment needs no GitHub setup. The client ID is part of the package and
  cannot be configured.
- After logging in, a user creates personal API tokens; their agent uses a
  token, so every submission is attributed to a GitHub identity.
- The first admin is named (by GitHub username) in the config file. Admins
  add other users and admins on the website.
- A **dev mode** bypasses GitHub for development and tests.
- The team is assumed to trust each other. Isolation between users and abuse
  prevention are out of scope; disputes go to the admins through other
  channels.

## Deployment model

- One **head node** runs the slaim server. Any machine can be the head; the
  operator chooses. slaim is open source and must not assume a particular
  machine or OS for the head.
- **Workers** are reached from the head over SSH, on a LAN or a Tailscale
  network. Workers run bare metal and need **nothing installed** beyond SSH,
  a POSIX shell and common tools (e.g. curl, ps).
- Workers may be **Linux or macOS**, on different architectures. No shared
  file system, systemd or cgroups can be assumed.
- On every worker, all tasks run as one service account. Its name is
  configurable (default `slaim`). Users need no account and no home directory
  on workers.
- The head keeps everything it stores in one **data directory**, which it is
  started with (`slaim [dir]`, default: the current directory): the config
  file, the database, its SSH key and, per user and job, the uploaded inputs
  (`users/<user>/jobs/<job>/inputs/`).
- **Configuration has two places.** `config.json` in the data directory holds
  only what must be known before the server can start: the admins' GitHub
  usernames, the listen address, the public URL and dev mode. Everything else
  is set by admins in the website's admin console, stored in the database
  and applied without a restart.
- The server is **one Node.js process**: REST API, static website, scheduler
  and policy agent. It runs as a system service (systemd unit on Linux,
  launchd on macOS) and restarts automatically.
- slaim serves plain HTTP. HTTPS and access control at the network level come
  from `tailscale serve` (or a reverse proxy), so only the private network
  can reach it for now.
- State lives in SQLite on the head. Tasks run detached on workers, so a head
  restart does not kill them; on start-up the head reconciles state from the
  pid and exit-code files on workers.

## Jobs and tasks

- A **job** is one submission, e.g. a sweep of 10,000 simulations. Priority,
  constraints, intent text and input files belong to the job.
- A **task** is one execution of one program inside a job. Tasks are the unit
  of scheduling and execution.
- A job lists **every task explicitly** in JSON or JSONL: one entry per task
  with its full command line (and optional environment). There is no
  command templating.
- A job has a **fixed size** unless it is submitted as **open**: its owner (or
  an admin) may then add tasks in batches until they close it, e.g. a
  dispatcher that picks later configurations from earlier results. An open
  job may start without tasks, and is `idle` while it has none waiting or
  running: unfinished, neither succeeded nor failed. Closing ends only the
  intake: its remaining tasks still run, and a job with none left finishes at
  once (as succeeded if it never had any). Cancelling ends the intake too.
- Each batch has an ID chosen by the client and is added in full or not at
  all. Sending it again is always safe: the same content under the same ID
  adds nothing, also after the job was closed or cancelled; other content is
  refused. Indices and counts go on across batches.
- Tasks can be anything: single-threaded, multi-core, or using GPUs.
- Each task declares its resources: cores, memory, GPU count, optional disk.
  The job may give defaults, which a task overrides one by one. The user's
  agent estimates these.
- A job may have constraints (OS, arch, labels), which hold for all its tasks.
- GPUs are only counted. slaim does not pick GPU indices; every task on a
  machine sees all its GPUs and the program decides.
- A job may carry free-text **intent** ("urgent, paper deadline Friday") for
  the policy agent.
- Task states include pending, running, succeeded, failed (non-zero exit) and
  lost (worker unreachable). Failed tasks are not retried; they are shown on
  the website and returned by the API. Lost tasks are requeued.
- When a task exits, the head keeps a text preview of its stderr, read in the
  same poll that sees the exit: up to the last 500 bytes, decoded as UTF-8
  (bytes that are not valid UTF-8 are replaced), or null if stderr was empty
  or could not be read. Failures of a job are grouped by exit code and the
  last line of that preview.
- The API's lists are paged (`limit`, `offset`, and the total in an
  `X-Total-Count` header) and filtered on the server: jobs by state or a group
  of states (unfinished, finished, with failures), user, label, text and
  age; tasks by state, exit code, failure group and text. Older parameters
  keep working, because users' agents rely on them.

## Files

There is no shared file system and no automatic sync. slaim follows the
"input pull, output stays" model.

- **Inputs**: a user uploads input files for a job to the head over HTTPS with
  their token. When a task starts, it pulls what it needs from the head with
  a per-job token (e.g. `curl "$SLAIM_URL/..."`). The task decides what to
  pull, because the same job may land on macOS arm64 and Linux x86; slaim
  exposes the worker's OS and arch (e.g. `SLAIM_OS`, `SLAIM_ARCH`) so the
  task can fetch the matching binary. Tasks may also fetch inputs elsewhere
  (git clone, any URL).
- **Outputs** stay on the worker in the task's directory,
  `~/<work directory>/users/<user>/jobs/<job>/<task>-<attempt>/`. When a user asks
  for a task's files through the API, the head reads them from the worker
  over SSH and streams them back. The head keeps no copy of them, except the
  text preview of the end of `stderr` described above, which it stores for
  failed and successful tasks alike where `stderr` could be read. Users need no SSH
  access to the head or the workers.
- Users are expected to fetch results soon after a job finishes. Nothing is
  deleted automatically; retention and clean-up are deferred.
- Tasks can, in principle, delete other jobs' directories; this is accepted.

## Scheduling

Two layers.

### Deterministic scheduler

- Runs on events: task finished, job submitted, tasks added, policy parameters changed.
  New work starts as soon as resources free up.
- Keeps a ledger per worker:
  `available = capacity − Σ(scheduled usage of running tasks) − reservations`.
- Scans pending tasks in priority order and places each one where it fits;
  a lower-priority task may take resources a higher-priority task cannot use.
- Before placing, checks the worker's measured load and free memory; if the
  machine is actually full (e.g. someone uses it outside slaim), it places
  nothing there.

### Memory learning

- Limits are **not enforced** (no cgroups on macOS). Instead slaim measures.
- The head records each task's peak memory: VmHWM from `/proc` on Linux,
  sampled RSS via `ps` on macOS.
- Learning takes the arguments into account, on two levels: the **exact
  command** (text and environment) and the **program** (its fingerprint: the
  executables and argument structure, without the values). On each level the
  same job's finished tasks go before those of other jobs.
- Memory used for scheduling is never below the declaration:
  - an exact command that has succeeded before: `its peak × margin`. A run
    that failed does not count here, as it may have stopped before it needed
    much, nor does one too short to be measured;
  - otherwise, a program that was seen before:
    `min(highest peak, declared × worst overrun) × margin`, where a task's
    overrun is its peak relative to its own declaration, and counts as at
    least 1. A small configuration is thus not booked like a large one, yet
    a sweep that declares too little is still caught;
  - otherwise the declaration.
- A running task's peak so far is a lower bound: it can raise these figures,
  but does not stand in for the peak of a run that succeeded.
- **Slow start** (deterministic rule): when a program has no history,
  only a few tasks run first; once their peak memory is known, the scheduler
  computes how many fit per machine and opens up. The policy agent may tune
  the slow-start parameters and the margin.
- Large mismatches between declared and observed memory are shown on the
  website.

### Policy agent

- Natural language is the source of truth: the global note, sessions and job
  intents stay in their authors' words, and there is no schema for rules. An
  LLM agent reads them with the cluster's state and decides which jobs may
  start, when and on which machines. The scheduler only executes. The agent
  decides about jobs, never about single tasks.
- **New jobs wait** for the agent's first decision, without a time limit. It
  releases, holds or cancels each; a run that leaves one of its new jobs
  undecided has failed. This is apart from the user's own hold: a job starts
  only if neither holds it back. Time spent waiting for the agent is not
  reported as a long wait.
- For a job it may also set the machines that tasks may start on, and the
  priority. Holds and machine limits do not affect running tasks. Cancelling
  kills them, and must name as its ground a session of the job's owner, a
  message, the global note or the job's intent. The code checks that the ground
  exists, that a session is the owner's own and still counts, that a message was
  written in one of the owner's sessions, that the global note has not changed
  during the run, and that in
  the job's and the ground's sessions no question of the agent's waits for
  a reply and there is no user's message that the run was not given, be it that it
  came during the run or that its event waits for a later one. The run that is
  given it decides. Unless the global note is the ground, the run must also have been
  shown all that was said in the job's and the ground's sessions, in its
  prompt or by asking for it, as a later message may change an intent or a
  session. The same holds for ending a lasting session. Whether its text calls for cancelling is the agent's judgment. After any cancel, the machine takes new
  tasks once the termination signal has been delivered; a process that ignores
  it may overlap with its replacement until it is killed 5 s later. Further tools: machine
  reservations (exclusive use for a time window), user quotas, slow-start
  settings. It has no shell or file-system access.
- **Sessions**: everything people and the agent say to each other is said in
  a session, all of them kept alike. Every job has one, opened by its intent;
  users, their agents and admins can start others for anything not tied to
  one job (e.g. "I need marin-3 exclusively for two days"). A session's first
  message is what it was started with. Its user, admins and the agent can
  write at any time while the job is unfinished or the session not over. It
  makes no difference whether a person writes on the website or an agent with
  an API token, whose name is shown. A session of its own has a status and the
  agent's answer: open, done, declined, lasting (in force), ended or
  withdrawn. A message to one that is done or declined opens it again; a
  lasting one stays in force while the agent looks at it again. A job's session
  gets no answer and has no status of its own. The agent can ask
  a question; until the reply it writes nothing more there, does not answer the
  session, and cancels nothing because of it. The run that asked
  may still do what can be undone; the reply wakes another run.
  A client can wait for new messages, of a session or of all of a user's, with a
  request that stays open for up to a minute. After 20 messages sent with
  personal API tokens since the last one from a login session (the website),
  the session takes no more from such tokens until someone writes there from
  one. The agent's messages neither count nor reset it.
- **Lasting sessions**: the agent may answer a session by keeping it in
  force, with an optional end. It is then part of every run until it ends:
  at that time, when its user or an admin withdraws it, or when the agent
  ends it for the global note, or for a later session of the same user or a
  message in one of that user's sessions. A message must not be one the agent
  already had when it answered the session. The same must hold as for
  cancelling, of the session's own messages and the ground's; only the global
  note need not wait for a reply. The agent is woken to undo what it had set
  because of it. The global note takes precedence over sessions.
- **The global note**: one free text in which admins say what holds for the
  whole cluster. Every user can read it and every run is given it. Admins edit
  it in the admin console; an edit made after someone else changed it is
  refused and the draft kept. Over the API, an edit of the global note or of a
  machine's note must name the note it replaces, or it is refused. The agent may change it itself only on the word
  of an admin, which it names and the code checks (a message an admin wrote,
  or a standalone session an admin started that still counts), and only in
  place of the text the run was shown. Admins' edits are in the audit log, the agent's in its
  runs.
- **Notes on machines**: admins describe a machine in their own words; the
  agent keeps to it as to the global note. What concerns one machine goes in
  its note, what holds for the whole cluster in the global note. It may change
  a note itself only on the word of an admin, which it names and the code
  checks.
- **Pausing a machine**: the agent can keep new tasks of everybody from
  starting there until it resumes it. Running tasks finish. This is apart from
  an admin's draining.
- **Wake-ups**: for rules that depend on time the agent schedules when it is
  to be woken next. One that was missed fires as soon as the head is up and
  the agent on. Times are meant in the head's time zone unless the text says
  otherwise. They are not exact: until the agent has answered a wake-up, tasks
  of released jobs may start under the old settings, and then run to their
  end.
- While the agent is off, jobs start at once, and its holds, machine
  limits and pauses are suspended until it is on again.
- Each session's status, its messages and the agent's reasoning are
  queryable through the API.
- Every change the agent makes is logged with a reason and shown on the
  website.
- It is **event-triggered**, not periodic. A rule-based filter decides which
  events wake it: new job or session, a message, end of a lasting session, an admin's
  change of the global note or of a machine's note, a wake-up, task failure, reservation expiry, long-waiting jobs. Ordinary task completion
  does not wake it.
- Events are coalesced: at most one agent run at a time; events arriving
  during a run are batched into the next run. They wait in the database until
  a run that was given them succeeds.
- A run has no time limit. A failed one is tried again for ever: three times
  with the main provider, then three times with the backup provider if one is
  set, then after a longer pause from the start. Each attempt learns what
  failed ones before it had changed.
- **Audit**: of every attempt, what the agent was given (events, exact
  instructions and prompt), each step (text, tool calls, results, tokens) and
  what it changed is kept without limit and readable by every user. A run
  blanks out the agent's API keys, those configured when it started and those
  configured at the moment something is recorded or sent, also in the notes
  and messages the agent writes. Job tokens are never
  part of what the agent is given, so they are not in the record. Nothing else
  is blanked: what people write (an intent, a message, the global note, a
  machine's note) is stored and shown as written, and the audit log keeps an
  admin's edits of the notes so. Secrets that somebody writes into free text
  (an intent, a message, a note, a command) can be read by every user.
- Model: OpenAI `gpt-6.2-sol` by default; provider, model, base URL and API
  key are set in the admin console. The key is write-only there (only its
  last four characters are shown, if it has at least 12) and is never read from the environment.
  Without a key the agent is off. A change of these settings, also setting
  or removing the key, applies from the agent's next run; a run in progress
  finishes with the settings it started with, but removing the key stops it. Tests use a fake model.
  The backup provider has the same settings under the same rules.
- The agent cannot change the admin console's settings other than the
  scheduler parameters.

## Machines

- The head generates an SSH key pair on first start; the admin page shows the
  public key and a one-line join command.
- The join command, run with sudo on a new machine, creates the service
  account and installs the head's key. On macOS it reminds the admin to turn
  on Remote Login.
- The admin registers the host on the Machines page: hostname or address, SSH
  user, work directory, optional labels, and optionally how much of the
  machine slaim may use (e.g. 6 of 8 cores). SSH user and work directory
  default to the admin console's SSH defaults.
- A machine's SSH user and work directory can be changed only while no task
  runs on it (drain it first); the machine is then probed again.
- The head probes OS, arch, cores, memory, disk, GPUs and required tools, and
  marks the machine ready.
- Removing a machine: mark it draining (no new tasks), wait for running tasks,
  then remove.

## Website

- A fixed **instructions page** that tells users' agents how to submit work
  (an llms.txt-style document).
- Pages that stay usable at about 200 machines of 256 cores and 100,000
  tasks: nothing lists every task or every job at once.
  - **Cluster**: cores, memory and GPUs in use against capacity; machines in
    service; tasks waiting; use per user; cores in use per user over the last
    24 hours (sampled every 5 minutes, kept 7 days); all machines as a
    heatmap; and what needs attention (machines down, jobs with failures,
    jobs that waited long, the policy agent's recent changes).
  - **Jobs**: a paged table, filtered by state group, user, label and text,
    with each job's progress.
  - **Job**: counts by state, finished tasks over time, time left at the
    current rate, failures grouped by exit code and last line of stderr,
    the machines it runs on, and a paged, filtered table of its tasks.
  - **Machines**: a dense, sortable table of every machine's resources
    (cores, memory, disk, GPUs) and use, its note, and whether the agent has
    paused it.
  - A **Go to** box: a job, a task or a machine by its id or name.
- A **policy agent log**: every run, with all that is on record about it, and
  whether the agent is failing; the global note; the sessions in force, with a
  way to withdraw them, and the agent's pending wake-ups. First comes what
  waits for the reader's own reply. Each session has a page with its messages. A job's page shows whether the agent
  holds it, since when and why, and the machines it is limited to, its
  session, and links to the runs about it.
- An **admin console**, for admins only, with a tab per area: users;
  scheduler parameters; the policy agent (the global note, and its
  model and API key, with a connection test); the monitor (poll interval,
  failed polls before a worker is unreachable, long-wait and re-probe times);
  SSH defaults (user and work directory of new machines, extra ssh
  arguments); and an **audit log** of the changes to the scheduler parameters, the
  agent's model settings, the monitor, the SSH defaults, the global note and a
  machine's SSH settings and note (not of users): who, when,
  which setting, old and new value (secrets masked).

## Implementation

- TypeScript on Node.js.
- Backend: Hono. Frontend: Vite + React, built to static files and served by
  the same process. Database: SQLite.
- Vercel AI SDK for the policy agent.
- Tests: unit tests with a fake executor; integration tests in CI with
  Docker containers running sshd as workers.
- First deployment: head on marin-2, workers marin-3, marin-4 and marin-5,
  then manual testing.

## Deferred

- Time limits and killing overdue tasks, and with them reservation-aware
  backfill. Until then the scheduler places tasks greedily in priority order;
  the policy agent can raise the priority of a job that waits too long.
- Enforcing memory limits where the OS supports it.
- GPU index assignment.
- Data retention: deleting old job data, or under disk pressure.
- A separate URL for workers, for when the website is exposed through a
  tunnel while workers stay on the private network.
- PostgreSQL as the database, and migrating existing deployments' data and
  configuration.
- Abuse prevention.
- Messages that reach users outside the website and the API: e-mail, webhooks.
- Conversations about single tasks, and attachments.
- Using a small model, instead of rules, to decide when to wake the policy
  agent.
- Exposing slaim outside the private network.
