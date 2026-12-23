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
  natural language, in the global note, in machines' notes or in sessions, e.g. "use the x86 machines before the arm64 ones" or
  "alice's jobs go first this week".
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

- A **job** is one submission, e.g. a sweep of 10,000 simulations.
  Constraints, intent text and input files belong to the job.
- A **task** is one execution of one program inside a job. Tasks are the unit
  of scheduling and execution.
- A job lists **every task explicitly** in JSON or JSONL: one entry per task
  with its full command line (and optional environment). There is no
  command templating.
- A job has a **fixed size** unless it is submitted as **open**: its owner (or
  an admin) may then add tasks in batches until they close it, e.g. a
  dispatcher that picks later configurations from earlier results. An open
  job may start without tasks, and is `idle` while it has none queued,
  pending or running: unfinished, neither succeeded nor failed. Closing ends only the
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
- A task may also say how long it is expected to take, in minutes, with a
  default for the job. The instructions for users' agents ask for it where
  there is a basis for it. It only helps to judge how much work a machine's
  queue holds: it never limits, stops or delays a task.
- A job may have constraints (OS, arch, labels), which hold for all its tasks.
- GPUs are only counted. slaim does not pick GPU indices; every task on a
  machine sees all its GPUs and the program decides.
- A job has a short **name**, which is its title on the website. It may carry
  free-text **intent** ("urgent, paper deadline Friday") for the policy agent;
  that is shown in the job's conversation, and stands in for the name, cut
  short, only where a job has none.
- Task states: `queued` (in the global queue), `pending` (in a machine's
  queue), `running`, `succeeded`, `failed` (non-zero exit) and `cancelled`.
  Failed tasks are not retried; they are shown on the website and returned
  by the API. A running task whose machine becomes unreachable (or whose
  process vanished, or that could not be started) is queued again for a new
  attempt.
- Job states: `held` (by its owner, until they start it), `queued`,
  `pending`, `running`, `idle`, `succeeded`, `failed`, `cancelled`. A job's
  page and the API say in which machines' queues its pending tasks are.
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

Two levels. New tasks wait in a **global queue**. The policy agent moves
them in bulk into **per-machine queues**; on each machine the deterministic
dispatcher starts what fits. All policy is the agent's; the dispatcher keeps
only to hardware safety.

### Machines' queues

- A machine's queue is an ordered list of pending tasks. It has no size
  limit: the agent gives each machine about three times as much work as lasts
  for the interval between its routine runs (30 minutes by default). Tasks beyond that stay
  in the global queue, from where they can still go to any machine. A small or
  urgent job does not wait behind a big one merely because the queues are
  full: the agent then puts its tasks first.
- How much work a machine has is judged in minutes, of its running and
  pending tasks, by the resource that they need most of. How long a task
  takes is what its submission says; else the last successful run of the same
  command; else the median of the program's recent successful runs; else
  unknown, and the agent sees how many such tasks there are.
- The agent's tools, never raw SQL: **enqueue** (a job's queued tasks onto a
  machine, a count in submission order, optionally within a range of
  indices; several entries at once), **dequeue** (back to the global queue:
  of a machine, a job or both, optionally a count from the end of a queue),
  and **reorder** (a job's pending tasks to the front or the back of one
  queue or all). Fast at 100,000 tasks, and each change is logged with its
  reason. Each entry of an enqueue is its own transaction, with its own
  outcome and log entry (the call's reason); a dequeue or reorder is one
  transaction, logged per machine and job.
- Enqueue refuses, with the reason, what can never run on the machine: a job
  whose OS, architecture or labels it lacks, tasks that declare more cores,
  memory or GPUs than the machine has (with an admin's caps), and a machine
  not probed yet. Of a job's tasks, those that fit go in and the agent is
  told how many do not. Tasks that merely do not fit now are accepted; free
  disk changes, so it is checked only when a task is about to start. A job
  its owner holds is refused until they start it.
- The agent sees how long the pending tasks of each machine have waited.
- An admin's **drain**: the machine starts nothing more; its pending tasks
  stay in its queue until the agent takes them back.
- An **unreachable** machine keeps its pending tasks; its running tasks go
  back to the global queue, and the agent is told. A machine that is
  removed gives its pending tasks back to the global queue.

### Dispatcher

- Runs on events: task finished, tasks put in a queue, machine probed,
  settings changed. New work starts as soon as resources free up.
- Goes through each machine's queue in order and starts every task that
  fits: one that fits goes before one ahead of it that does not fit yet
  (backfill).
- Keeps a ledger per worker:
  `available = capacity − Σ(scheduled usage of running tasks)`.
- Before starting a task, checks the worker's measured load and free memory;
  if the machine is actually full (e.g. someone uses it outside slaim), it
  starts nothing there.
- Its parameters (slow start, memory margin, load factor) are hardware
  safety, set by admins only.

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
  computes how many fit per machine and opens up.
- Large mismatches between declared and observed memory are shown on the
  website.

### Policy agent

- Natural language is the source of truth: the global note, machines' notes,
  sessions and job intents stay in their authors' words, and there is no
  schema for rules. An LLM agent reads them with the cluster's state and
  decides which tasks go into which machine's queue, in what order and when.
  The dispatcher only executes. Rules of any shape ("only two cores between
  18:00 and 06:00", "alice alone on m3 until Friday", "two thirds for bob")
  are expressed by what the agent puts in the queues, and when.
- **Every task waits** for the agent, without a time limit: nothing starts
  that it has not put in a machine's queue. Without a key the global queue
  does not move, while machines still start what is in their queues; there
  is no fallback. Time spent in the global queue is not reported as a
  long wait; time in a machine's queue is.
- **It schedules and does not review.** The team is assumed to trust each
  other, so what a job runs, where its code and files come from and what it
  accesses are its owner's business: unless a rule speaks of it, the agent
  neither holds a job back for that nor asks about it. What it does not know of
  a machine, e.g. whether a program is installed, holds nothing back either: it
  goes by the notes and by where such tasks succeeded, else tries the likeliest
  machine, with a few tasks first if the job is big, and a failure tells the
  owner. Apart from waiting for its turn, a job waits only for a rule in a note
  or a session, or on the word of its owner or an admin.
- Taking tasks out of a queue does not affect running tasks. Cancelling a
  job kills them, and must name as its ground a session of the job's owner, a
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
  it may overlap with its replacement until it is killed 5 s later. It has
  no shell or file-system access.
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
- **Wake-ups**: for rules that depend on time the agent schedules when it is
  to be woken: once, at a time, or repeating at a time of day, every day or
  on some weekdays. Cancelling a repeating one ends the series. Times are
  meant in the head's time zone unless the text says otherwise; a repeating
  one keeps to local time across daylight saving changes (a skipped time
  fires when the clocks jump, a doubled one fires once). One that was missed
  fires once as soon as the head is up and the agent on. They are not
  exact: until the agent has answered a wake-up, tasks already in a
  machine's queue may start there, and then run to their end.
- While the agent is off, the global queue stands still: nothing more is put
  in machines' queues, and machines go on starting what is in them. When it
  is turned on, it is told about the jobs that came meanwhile. While its
  attempts fail, placing tasks may be late; what an attempt put in or took
  out of the queues holds at once, also if the attempt failed afterwards.
- Each session's status, its messages and the agent's reasoning are
  queryable through the API.
- Every change the agent makes is logged with a reason and shown on the
  website.
- It is **event-triggered**, not periodic. Every event wakes it, but few and
  large runs are wanted, so not every one does so at once:
  - At once: new job, a held job started by its owner, new session, a
    message, end of a lasting session, an admin's change of the global note or
    of a machine's note, a wake-up.
  - Not before one minute after the last run began: a machine's queue ran
    empty while tasks wait in the global queue (told once, and not if the
    agent emptied it), running tasks lost, tasks back in their queue instead
    of started, a machine's status changed (ready, draining, unreachable,
    error, removed), long-waiting jobs, and tasks added to an open job while
    the queue of a machine that takes tasks is empty.
  - Not before 10 minutes after the last run began (a setting): tasks that
    ended (succeeded, failed or cancelled), other tasks added to an open job.
- Events are coalesced: at most one agent run at a time, which is given all
  that wait, urgent or not, up to 100 events; if more wait, the next run
  follows at once. Events arriving during a run are batched into the next run.
  Events that count tasks add up per kind, job and machine while they wait.
  They wait in the database until a run that was given them succeeds.
- A run has no time limit. A failed one is tried again for ever, with the
  agent's models from the top of their list down: one attempt with each, the
  next at once after the one before. When all have failed there is a pause,
  10 s at first, then 1 min, then always 10 min, and it starts again at the
  top. Every run after a success starts at the top. Each attempt learns what
  failed ones before it had changed.
- **Audit**: of every attempt, what the agent was given (events, exact
  instructions and prompt), each step (text, tool calls, results, tokens) and
  what it changed is kept without limit and readable by every user. A run
  blanks out the agent's API keys and ChatGPT tokens, those configured when it started and those
  configured at the moment something is recorded or sent, also in the notes
  and messages the agent writes. Job tokens are never
  part of what the agent is given, so they are not in the record. Nothing else
  is blanked: what people write (an intent, a message, the global note, a
  machine's note) is stored and shown as written, and the audit log keeps an
  admin's edits of the notes so. Secrets that somebody writes into free text
  (an intent, a message, a note, a command) can be read by every user.
- **Models**: a list that admins keep in the admin console: they add models,
  change them, put them in order and remove them. A model has a provider, a
  name (OpenAI's `gpt-6.2-sol` by default), optionally a base URL, and an API
  key. The key is write-only (only its last four characters are shown, if it
  has at least 12) and is never read from the environment; a change of the
  provider or base URL needs it again, and it goes only with its model.
  While there is no model the agent is off. A change applies from the
  agent's next run; a run in progress finishes with the model it started with,
  but removing the last model stops it. Tests use a fake model.
- **ChatGPT subscription**: a third provider, in place of an API key. There can
  be several, each with a sign-in of its own, as each API key is of one model.
  To sign in to an account adds a model on its subscription, and there is no
  other way to add one; removing it signs out of that account and of no other.
  Models from version 8 of the database may share an account; it is signed out
  with the last of them.
  No model changes to a subscription, from it or to another one.
  - An admin signs in on the website. As OpenAI sends the browser back only to
    its own computer, the admin copies the address of that page, which does
    not load, into the website.
  - The provider takes a model, but no API key and no base URL.
  - The head renews the session. The tokens are stored like a key, never
    returned, and sent to OpenAI only. A session that OpenAI has ended leaves
    the agent on: it goes on with its other models, or if it has none, its
    attempts fail and say that somebody must sign in again. Signing out ends
    the session at OpenAI, and the website says so if OpenAI cannot be told.
    No answer asked for with that session is used any more, also when the
    agent stays on.
  - Once the subscription's limit is reached, or OpenAI says that the account
    may not use it here or that it does not support the request, it is left
    alone for 30 minutes, and the website says why. Its models are passed
    over meanwhile, unless there is no other. A successful
    connection test or a new sign-in ends the pause.
  - The website says that the runs use up the subscription of whoever
    signed in, and that a team should use an API key.
- The agent cannot change the admin console's settings.

## Machines

- The head generates an SSH key pair on first start; the admin page shows the
  public key and a one-line join command.
- The join command, run with sudo on a new machine, creates the service
  account and installs the head's key. It tells the head the machine's name,
  address and SSH host key, shows a link and waits. There is no secret in the
  command or the link.
- An admin opens the link on any device, logs in, sees which machine asks, and
  approves or refuses. Opening the link or logging in approves nothing. The
  head connects to the machine only after an approval, and tells nobody but
  admins whether a name or address is registered.
- An approved machine is probed, accepting only the host key it reported. If
  slaim can use it, it is registered with the SSH defaults and ready at once,
  and that host key is the only one trusted at its address from then on, also
  if the extra ssh arguments switch the check off, and also after the machine
  is removed. If not, nothing is changed. The page says why; the command says
  only that it failed, as the reason can tell how a machine is registered.
- A machine that is registered already under the same name and address may join
  again, e.g. after it was installed anew: its host key is replaced, and its
  labels, limits and note stay. The same name at another address, or the same
  address under another name, cannot be approved, nor can a machine whose
  address is registered under two names.
- Requests to join are kept in memory, for an hour and up to a fixed number.
- An admin can also register a host by hand on the Machines page, after the
  join command has only set up the account (`--account-only`): hostname or
  address, SSH user, work directory, optional labels, and optionally how much
  of the machine slaim may use (e.g. 6 of 8 cores). SSH user and work
  directory default to the admin console's SSH defaults.
- A machine's SSH user and work directory can be changed only while no task
  runs on it (drain it first); the machine is then probed again.
- The head probes OS, arch, cores, memory, disk, GPUs and required tools, and
  marks the machine ready.
- Removing a machine: mark it draining (it starts nothing more from its
  queue), wait for running tasks, then remove; its pending tasks go back to
  the global queue.

## Website

- A fixed **instructions page** that tells users' agents how to submit work
  (an llms.txt-style document).
- Pages that stay usable at about 200 machines of 256 cores and 100,000
  tasks: nothing lists every task or every job at once.
  - **Cluster**: cores, memory and GPUs in use against capacity; machines in
    service; tasks in machines' queues and in the global queue; use per user; cores in use per user over the last
    24 hours (sampled every 5 minutes, kept 7 days); all machines as a
    heatmap; and what needs attention (machines down, jobs with failures,
    jobs that waited long, the policy agent's recent changes).
  - **Jobs**: a paged table, filtered by state group, user, label and text,
    with each job's progress, and its pending and queued tasks and where
    the pending ones are.
  - **Job**: counts by state, finished tasks over time, time left at the
    current rate, failures grouped by exit code and last line of stderr,
    the machines it runs on, in which machines' queues its pending tasks
    are, and a paged, filtered table of its tasks ("pending on m1").
  - **Machines**: small multiples, one small tile per machine, about three
    in a row on a phone: its state, and its cores and memory over the last
    6 hours, scheduled and measured, against what slaim may use. Sorted by
    name, status, cores, memory or queue; filtered by name or label.
  - **Machine**: one machine's cores and memory over the last 24 hours,
    scheduled and measured (sampled with the cluster's use, every 5 minutes,
    kept 7 days); its GPUs, disk, system, labels, address and note; its
    queue: pending tasks, the cores they declare, and how long the oldest
    has waited; and, for admins, what can be done with it.
  - **Join**: where the join command's link leads: which machine asks to join,
    and an admin's buttons to add or refuse it. Made for a phone.
  - A **Go to** box: a job, a task or a machine by its id or name.
- A **policy agent log**: every run, with all that is on record about it, and
  whether the agent is failing; the global note; the sessions in force, with a
  way to withdraw them, and the agent's pending wake-ups. First comes what
  waits for the reader's own reply. Each session has a page with its messages. A job's page shows where its tasks
  wait, its session, and links to the runs about it.
- An **admin console**, for admins only, with a tab per area: users;
  scheduler parameters; the policy agent (the global note; the list of
  its models, each with a connection test and, on a ChatGPT subscription, its sign-in; its maximum
  steps and the minutes between routine runs); the monitor (poll interval,
  failed polls before a worker is unreachable, long-wait and re-probe times);
  SSH defaults (user and work directory of new machines, extra ssh
  arguments); and an **audit log** of the changes to the scheduler parameters, the
  agent's models, other settings and ChatGPT sign-ins, the monitor, the SSH defaults, the global note and a
  machine's SSH settings and note, and of the machines let join (not of
  users): who, when, which setting, old and new value (secrets masked).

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

- Time limits and killing overdue tasks. Until then a machine starts its
  queue's tasks greedily in order, with backfill; the policy agent can move
  a job that waits too long to the front.
- Enforcing memory limits where the OS supports it.
- GPU index assignment.
- Data retention: deleting old job data, or under disk pressure.
- A separate URL for workers, for when the website is exposed through a
  tunnel while workers stay on the private network.
- PostgreSQL as the database, and migrating existing deployments' data and
  configuration, but for converting the database of the version before.
- Abuse prevention.
- Messages that reach users outside the website and the API: e-mail, webhooks.
- Conversations about single tasks, and attachments.
- Using a small model, instead of rules, to decide when to wake the policy
  agent.
- Exposing slaim outside the private network.
