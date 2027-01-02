# Slaim requirements

Slaim is a lightweight cluster job scheduler for teams whose members mostly
submit work through AI agents. It schedules programs onto a set of bare-metal
machines over SSH, and uses an LLM policy agent to turn what people say in
natural language ("this is urgent", "I need machine X exclusively for two days")
and the admins' global note into scheduling decisions.

Items under **Deferred** are agreed to be left out of the first version.

## Users and roles

- **Users** are members of a team. They submit and query work through their
  own agents, which call Slaim's REST API. They and Slaim's policy agent can
  write to each other in sessions, one per job and one for anything else a user
  starts; Slaim sends nothing by itself:
  users and their agents look at the API and the website.
- **Admins** (one or more) manage the cluster and write scheduling policy in
  natural language, in the global note, in machines' notes or in sessions, e.g. "use the x86 machines before the arm64 ones" or
  "alice's jobs go first this week".
- Identity is GitHub login through the **OAuth Device Flow** (as in
  `gh auth login`): the website shows a code, the user enters it at
  github.com/login/device. Device Flow needs only a public client ID, no
  secret and no callback URL, so Slaim ships a built-in client ID and a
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

- One **head node** runs the Slaim server. Any machine can be the head; the
  operator chooses. Slaim is open source and must not assume a particular
  machine or OS for the head.
- **Workers** are reached from the head over SSH, on a LAN or a Tailscale
  network. Workers run bare metal and need **nothing installed** beyond SSH,
  a POSIX shell and common tools (e.g. curl, ps).
- Workers may be **Linux or macOS**, on different architectures. No shared
  file system, systemd or cgroups can be assumed.
- On every worker, all tasks run as one service account. Its name is
  configurable (default `slaim`). Users need no account and no home directory
  on workers.
- A partition of a **Slurm cluster** can take the place of a worker. There each
  user's tasks run under that user's own account (see "Slurm clusters").
- The head keeps everything it stores in one **data directory**, which it is
  started with (`slaim [dir]`, default: the current directory): the config
  file, the database, its SSH key, those of the users who have connected an
  account on a Slurm cluster and, per user and job, the uploaded inputs
  (`users/<user>/jobs/<job>/inputs/`).
- **Configuration has two places.** `config.json` in the data directory holds
  only what must be known before the server can start: the admins' GitHub
  usernames, the listen address, the public URL and dev mode. Everything else
  is set by admins in the website's admin console, stored in the database
  and applied without a restart.
- The server is **one Node.js process**: REST API, static website, scheduler
  and policy agent. It runs as a system service (systemd unit on Linux,
  launchd on macOS) and restarts automatically.
- Slaim serves plain HTTP. HTTPS and access control at the network level come
  from `tailscale serve` (or a reverse proxy), so only the private network
  can reach it for now.
- State lives in SQLite on the head. Tasks run detached on workers, so a head
  restart does not kill them; on start-up the head reconciles state from the
  pid and exit-code files on workers.
- A newer Slaim converts the database of any release since the first, v0.1.0, when
  it starts: in place, all of it or nothing. An older one refuses it after that.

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
  there is a basis for it. It helps to judge how much work a machine's
  queue holds, and tells how much time Slurm is asked for on its clusters.
  Elsewhere it never limits, stops or delays a task.
- A job may have constraints (OS, arch, labels), which hold for all its tasks.
- GPUs are only counted. Slaim does not pick GPU indices; every task on a
  machine sees all its GPUs and the program decides.
- A job has a short **name**, which is its title on the website. It may carry
  free-text **intent** ("urgent, paper deadline Friday") for the policy agent;
  that is shown in the job's conversation, and stands in for the name, cut
  short, only where a job has none.
- Task states: `queued` (in the global queue), `pending` (in a machine's
  queue), `running`, `succeeded`, `failed` (non-zero exit, or an input file
  that was not uploaded) and `cancelled`.
  Failed tasks are not retried; they are shown on the website and returned
  by the API. A running task whose machine becomes unreachable (or whose
  process vanished, that could not be started, that was stopped as its
  machine ran short of memory, or that Slurm ended at a limit) is queued again
  for a new attempt.
- Each change of a task's state is kept for good in its **history**: when,
  which state, why (a fixed set of reasons), on which machine, in which run of
  the policy agent and with what reason of its own, how much memory was booked,
  what the task had used, how much was free on the machine and how many tasks
  ran there; on a Slurm cluster also when it was handed over, when Slurm started
  it, and how long that took and was expected to take. The policy agent is shown
  it before it places a task again, and the website shows it with the task. Tasks
  from before have none.
- Job states: `held` (by its owner, until they start it), `queued`,
  `pending`, `running`, `idle`, `succeeded`, `failed`, `cancelled`. A job's
  page and the API say in which machines' queues its pending tasks are.
- When a task exits, the head keeps a text preview of its output, read in the
  same poll that sees the exit, decoded as UTF-8 (bytes that are not valid
  UTF-8 are replaced): of one that succeeded up to the last 500 bytes of
  stderr; of one that failed all of its stderr up to 4 KB, or of a longer one
  the first 1 KB and the last 3 KB, the last 1 KB of its stdout, and the sizes
  of both. What is empty or cannot be read is null. Failures of a job are
  grouped by exit code and the last line of stderr, whatever the numbers (but
  for those that follow words such as "status" or "errno"), directories of paths
  and random names in it; those of tasks that did not run, by the reason.
- The API's lists are paged (`limit`, `offset`, and the total in an
  `X-Total-Count` header) and filtered on the server: jobs by state or a group
  of states (unfinished, finished, with failures), user, label, text and
  age; tasks by state, exit code, failure group and text. Older parameters
  keep working, because users' agents rely on them.

## Files

There is no shared file system and no automatic sync. Slaim delivers inputs;
outputs stay where they are written.

- **Inputs**: a user uploads input files for a job to the head over HTTPS with
  their token. A task names those it needs (`inputs`: names in its directory,
  each with a path among the job's uploads); a job can name them for all its
  tasks. As the same job may land on macOS arm64 and Linux x86, `{os}` and
  `{arch}` in a path stand for the worker's.
  - A job whose tasks have inputs is submitted with `hold`, as files can only
    be uploaded once it exists. What can never work on a machine, e.g. a name
    that is too long, is refused when it is submitted; so are two names that
    differ only in upper and lower case, which macOS does not tell apart.
  - Before a task starts, the head sends the files that the worker lacks, over
    the SSH connection that it has to it anyway. The worker keeps them in
    `<work directory>/cache/`, by content: a file goes to a worker once,
    whatever job or path it comes from, and never twice at the same time. The
    start gives the task copies of its own, which are executable. (The work
    directory is `~/slaim` by default; see also "Slurm clusters".)
  - A file is in the cache whole or not at all. A transfer that breaks is
    tried again a few times; then the start has failed, as if its command could
    not be sent. While files travel the task counts as running and holds what is
    booked for it; polls and other starts go on, and cancelling it frees the
    machine at once. If the machine has too little free memory for the task by
    the time they are there, or the head stops before that, which breaks the
    transfer off, the task goes back to its place in the machine's queue.
  - A task whose file was not uploaded fails without having run, and says which
    path is missing. The machine is not blamed. The same goes for a path that
    would leave the job's uploads by what a worker reports as its OS or
    architecture: workers are not trusted with that, as any task can tamper with
    the account it runs under.
  - When a worker gets a new file, it deletes those that no start has used for
    14 days. There is no size limit and nothing to set.
  - A task can also fetch inputs itself, for when it knows only as it runs what
    it needs: from the head with a per-job token (`curl "$SLAIM_URL/..."`), or
    from elsewhere (git clone, any URL).
- **Outputs** stay on the worker in the task's directory,
  `<work directory>/users/<user>/jobs/<job>/<task>-<attempt>-<tag>/`. The tag is
  random: no two attempts ever have the same directory, whatever has become of
  the head's database in between. When a user asks
  for a task's files through the API, the head reads them from the worker
  over SSH and streams them back. The head keeps no copy of them, except the
  text previews described above. Users need no SSH access to the head or the
  workers.
- Users are expected to fetch results soon after a job finishes. Nothing is
  deleted automatically; retention and clean-up are deferred.
- Tasks can, in principle, delete other jobs' directories; this is accepted.

## Scheduling

Two levels. New tasks wait in a **global queue**, where small models brief them. The
policy agent moves them in bulk into **per-machine queues**; on each machine the
deterministic dispatcher starts what fits. All policy is the agent's; the dispatcher keeps
only to hardware safety.

### Briefings

- There are two tiers of models, and neither waits for the other. **Small models** look at the
  waiting tasks, as soon as there is one: each run at up to 100 tasks of one job, eight runs at a
  time. Of each batch one writes what kinds of tasks it has, how much memory each will need,
  and what else is special about them. The **policy agent** decides where they run, and is given
  only tasks that are briefed.
- A run of the policy agent is given at most as many waiting tasks as ended in the last six hours,
  but at least 1000. Jobs take turns, and of each job what came back is first. What a run does
  not place comes again after the others. It is told how many more wait.
- No task waits for ever for a briefing: after three attempts that failed the agent is given it
  without one.
- Estimates are renewed from the newest records, without a model, when a run of the agent begins.

### Machines' queues

- A machine's queue is an ordered list of pending tasks. It has no size
  limit: the agent gives each machine work for an hour or more, clearly longer than the
  interval between its routine runs, as no empty queue wakes it. Tasks beyond that stay
  in the global queue, from where they can still go to any machine. A small or
  urgent job does not wait behind a big one merely because the queues are
  full: the agent then puts its tasks first. An urgency that is tied to a date
  ("paper deadline Friday") ends with it.
- How much work a machine has is judged in minutes, of its running and
  pending tasks, by the resource that they need most of. How long a task
  takes is what its submission says; else the last successful run of the same
  command; else the median of the program's recent successful runs; else
  unknown, and the agent sees how many such tasks there are.
- The agent's tools, never raw SQL: **enqueue** (a job's queued tasks onto a
  machine, a count in submission order, optionally within a range of indices,
  the memory to book for each of them, and on a partition of a Slurm cluster the
  time to ask Slurm for; several entries at once),
  **dequeue** (back to the global queue: of a machine, a job or both,
  optionally a count from the end of a queue, and only if asked for also what
  waits in Slurm), and **reorder** (a job's
  pending tasks to the front or the back of one queue or all). Fast at 100,000
  tasks, and each change is logged with its reason. Each entry of an enqueue
  is its own transaction, with its own outcome and log entry (the call's
  reason); a dequeue or reorder is one transaction, logged per machine and
  job.
- Enqueue refuses, with the reason, what can never run on the machine: a job
  whose OS, architecture or labels it lacks, tasks that need more cores or
  GPUs than the machine has (with an admin's caps), a booking above the memory
  it has for tasks, a partition of a Slurm cluster where the job's owner has no
  account that works, a time to ask for that is above what the partition allows, or
  that is given for any other machine, and a machine not probed yet. Of a job's
  tasks, those that fit go in and the agent is told how many do not. Tasks that merely do not fit now are accepted; free
  disk changes, so it is checked only when a task is about to start. A job
  its owner holds is refused until they start it.
- The agent sees how long the pending tasks of each machine have waited.
- An admin's **drain**: the machine starts nothing more; its pending tasks
  stay in its queue until the agent takes them back.
- An **unreachable** machine keeps its pending tasks; its running tasks go
  back to the global queue (but not those handed to Slurm), and the agent is told. A machine that is
  removed gives its pending tasks back to the global queue.

### Dispatcher

- Runs on events: task finished, tasks put in a queue, machine probed,
  settings changed. New work starts as soon as resources free up.
- Goes through each machine's queue in order and starts every task that
  fits: one that fits goes before one ahead of it that does not fit yet
  (backfill).
- Keeps a ledger per worker:
  `available = capacity − Σ(what running tasks hold)`: what they declare,
  and of memory what is booked for them, or their peak if that is higher.
- Before starting a task, checks the worker's measured load and free memory;
  if the machine is actually full (e.g. someone uses it outside Slaim), it
  starts nothing there.
- A pending task that its machine can never hold any more, e.g. as an admin
  raised the memory reserve or a probe found less memory, goes back to the
  global queue, and the agent is told.
- Its parameters (memory reserve, load factor and tolerance) are hardware
  safety, set by admins only.

### Memory

- Limits are **not enforced** (no cgroups on macOS), except by Slurm on clusters
  that are set up for it. On no Slurm cluster do the reserve and the stops below
  apply. Instead Slaim measures: the head records each task's peak memory, VmHWM
  from `/proc` on Linux, sampled RSS via `ps` on macOS.
- **The policy agent decides** how much memory is booked for a task when it
  puts it in a machine's queue, above or below what the task declares, which
  is only its owner's guess. The dispatcher learns nothing by itself and goes
  by the booking alone. The agent sees the measured peaks of each job, by
  program, and how many of its tasks exceeded their declaration or were
  stopped; of each machine what is booked and what is measured free. Where
  nothing tells the tasks that need much from the others, it books somewhat
  above what most used, not the highest peak for all: a stop costs less than
  memory that lies idle.
- A share of each machine's memory, the **reserve** (a tenth), is kept free: no
  booking may exceed what is left of the machine without it, and no task starts
  into it by the last measurement.
- When a poll finds less than that free, the dispatcher **stops one task**
  there: going from the one started last, the first that uses enough to make up
  for what is missing; if none does, the one that uses most. It goes back to
  the global queue, and the agent decides where and with what booking it runs
  next. No other is stopped until a measurement shows the machine without it.
  There is no fixed rule for the next booking and no limit of attempts: the
  agent sees the task's history.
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
  machine, with a few tasks first if the job is big. Apart from waiting for its
  turn, a job waits only for a rule in a note or a session, or on the word of its
  owner or an admin.
- **Failures**: the agent is shown on which machines a job's tasks failed, how
  many succeeded there, and the commonest error, and can ask for more. If
  nearly all of a job's tasks fail on one machine with the same error while such
  tasks succeed elsewhere, it sends that job there no more, and tells the
  owner once, in the job's session. If only some do, it only tells the owner.
  Single failures, and a job that fails everywhere or for different reasons,
  are left to the owner. It judges itself what is many; other jobs go on
  using the machine.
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
  one job (e.g. "I need epyc-020 exclusively for two days"). A session's first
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
- **Notifications**: a user can enter the address of a webhook, which is told every
  message that the agent writes in the user's sessions and the end of each of their
  jobs, signed, in order, and again for a day if it fails. If an admin has set up a mail
  server, a user can also confirm a mail address. Mail goes out only for what waits for
  somebody: a question without a reply for 10 minutes, and a message that the agent marks
  as needing somebody to act; at most one mail in 10 minutes, and none about what somebody
  has replied to. See [notifications.md](notifications.md).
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
  - At once, what people say or change: new session, a message, end of a lasting
    session, an admin's change of the global note or of a machine's note; and a wake-up.
  - Not before one minute after the last run began: tasks that a person submitted are
    briefed, a machine's status changed (ready, draining, unreachable,
    error, removed), an admin's change of how much of a machine Slaim may use, an account
    on a Slurm cluster works now and its user has queued tasks.
  - Not before 10 minutes after the last run began (a setting), all else: tasks from a task
    source are briefed, tasks that ended (succeeded, failed or cancelled), tasks that
    were lost, or sent back to the global queue or to their machine's, a machine's queue that
    ran empty while tasks wait in the global queue (told once, and not if the
    agent emptied it), long-waiting jobs (also those with a task that has waited
    long in Slurm).
  - A new job, and tasks that were added or came back, start no run before they are briefed.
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
  instructions and prompt), each step (text, tool calls, results, tokens, cost) and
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
  name (OpenAI's `gpt-6.2-sol` by default), optionally a base URL and prices, and an API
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
  Slaim can use it, it is registered with the SSH defaults and ready at once,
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
- An admin can also register a host by hand in the admin console, after the
  join command has only set up the account (`--account-only`): hostname or
  address, SSH user, work directory, optional labels, and optionally how much
  of the machine Slaim may use (e.g. 6 of 8 cores). SSH user and work
  directory default to the admin console's SSH defaults.
- A machine's SSH user and work directory can be changed only while no task
  runs on it (drain it first); the machine is then probed again.
- How much of a machine Slaim may use can be changed at any time, and counts at
  once. A lower limit stops nothing: running tasks go on, and nothing new starts
  until there is room below it.
- The head probes OS, arch, cores, memory, disk, GPUs and required tools, and
  marks the machine ready.
- Removing a machine: mark it draining (it starts nothing more from its
  queue), wait for running tasks, then remove; its pending tasks go back to
  the global queue.

## Slurm clusters

Nobody may run programs on the nodes of a Slurm cluster but through Slurm, and
accounts there are personal.

- **One partition is one machine**, with its own queue. An admin creates a
  named cluster and adds its partitions one by one. Each registration has a
  unique Slaim name, a Slurm partition name, a core limit, optional memory
  limit, labels, setup line and additional `sbatch` arguments. Two setups
  can select a partition with the same Slurm name.
- The **cluster** holds the login host and port, optional transfer host and
  port, optional jump host, shared work directory, per-user accounts and the
  concurrency limit shared by upload, download and archive streams. A limit
  change takes effect immediately without interrupting active streams or
  rechecking accounts. Short file commands use separate control sessions.
  Login addresses alone do not identify shared storage. Migration preserves
  machine IDs, accounts, history, active tasks and paths, leaving conflicting
  settings for admin review.
- An admin may remove an empty cluster after confirmation. This removes its
  account associations and transfer checks while preserving job history
  and remote files. A reused name identifies a fresh registration.
- The login node handles Slurm commands. Input uploads, task files, results
  and archives use the transfer host, or the login node if none is set. Slaim
  verifies the account can access the same files in both directions and
  reports any failure without changing the route.
- The head logs in to the **jump host** as itself and offers the user's key
  only to the login node and transfer host behind it. A jump host failure is
  reported separately from an account failure.
- **Accounts**: each user's tasks run under that user's own account, with their
  own files. For each cluster a user enters their username there and, if the
  cluster needs it, the Slurm account to charge. The head makes an SSH key pair
  for each such user and keeps the private half; the user puts the public half
  into their account. That the key opens an account proves that it is theirs, so
  nobody approves anything. For such a login only this key is offered, and a
  connection is shared only by commands with the same key. What Slaim keeps in
  the account, uploaded inputs included, is for its owner only.
- The **work directory** of a cluster is in each account's home, or outside of the
  homes: then it is an absolute path that contains `{user}`, for which Slaim puts in
  the username of the account. An admin sets it once, for storage that is larger than
  the homes; without `{user}` all accounts would share a directory, so that is refused.
  Others may be able to write in the directories above. So the first one with the
  username in its name must belong to the account before Slaim makes, reads or runs
  anything below it; also a link there must be the account's or root's. Slaim makes
  that one if there is none, but none above it. If it cannot, or it is somebody
  else's, the account does not work on that partition, and its user is told why. A
  compute node may have another directory there, on a disk of its own: a job runs
  only in one that is the account's, and else counts as one whose node does not see
  the work directory. The free disk that is shown is that of the storage with the
  work directory.
- An account is **checked** without submitting anything (`sbatch --test-only`):
  when it is saved, on demand, when a partition is added to its cluster, and
  every few minutes while it does not work. The result is per partition, as an
  account may be allowed on one and not on another. A user without an account
  that works on a partition gets no tasks there; when one stops working, the
  user's pending tasks go back to the global queue, and the agent is told. The
  agent is also told when one begins to work while its user has queued tasks. A
  start that fails is held against the user's account, not against the
  partition.
- An account cannot be changed or removed, nor its user, while tasks run or are
  to be killed under it. Only kills can be given up, for a cluster that is gone.
- The username on the cluster, and what ssh and Slurm say about the account, are
  shown to its user and to admins only.
- **Starting** a task means to submit it: one node, its cores rounded up, the
  booked memory, and a time limit: a short one can go into a gap that Slurm has
  before a larger job. **The policy agent may decide it** when it puts the task in the
  partition's queue. It sees how long each job's tasks took on each machine, and how
  many ran out of time. There is no fixed rule for it: the agent judges by that, for the
  rest of a job as well as for a task that it places again. If it does not decide,
  Slaim asks for three times what the task can be expected to take (as for a
  machine's work), but for at least an hour; for the longest that the partition
  allows if nothing is known, and from then on if an attempt has run into its limit.
  It never asks for more than that longest time. The partition's core limit holds
  for all users' tasks together, those that wait in Slurm included. Such a task counts as running, and is shown as waiting in Slurm
  until it starts, on the website and to the agent, with Slurm's reason and by when
  Slurm expects to start it; then its node is known. Cancelled ones do not count,
  also if they cannot be ended yet as their user's account does not answer: one
  user's account must not keep the others waiting.
- **No task runs twice** because of a connection that breaks. A start has failed
  only if Slurm refused the task or the account did not take the key. If there is
  no answer, Slurm may have the task, now or later: it counts as running until
  Slaim can ask. An attempt that is cancelled or given up while its submission
  may still be on its way is marked, and does not run if it gets there later. It
  counts as stopped once Slurm, asked again after that, still does not know it.
- **Taking back** what waits in Slurm is for the agent to decide, e.g. if another
  machine is free sooner. The task goes back to the global queue, and its job is
  taken out of Slurm. That goes only for a task of which Slurm's last answer was that
  it waits, no longer ago than twice the time between two polls: so for none while
  Slaim gets no answers, nor when they come again before one is about this task. If
  Slurm has started it since, it is stopped and starts over, also if it was over
  already. It starts nowhere before Slurm has been told to drop the job. If the
  answers end before that, it waits until they come again, or until the owner
  disconnects the account or an admin removes the partition, which both have to
  force as long as that is left to do; the agent sees what it waits for.
- **Limits are hard** there: Slurm ends a task that runs into the time limit and,
  if the cluster enforces memory, one that uses more than booked. It goes back to
  the global queue with that reason in its history; for memory also if its
  command ended with 0, as only one of its processes may have been killed. So a
  task has succeeded only once Slurm has said how its job ended. Slurm forgets a
  job some minutes after its end; for one that it no longer lists, Slaim asks the
  cluster's accounting (`sacct`). Without an answer from that in time, the reason
  is not known: the exit code that its end left counts, also 0, and without one
  the task goes back as lost.
- Slurm hands out resources itself: load and free memory are not measured, and no
  memory is reserved. A single task must fit on one node.
- How full a partition is, two things tell, for the website and the agent. **Free
  cores** are the idle ones of nodes that take jobs now, also of those that Slurm
  holds for a larger job: they take one that ends before that starts. Where Slurm
  gives whole nodes to one job or user, only those of nodes with nothing on them
  count. The website shows the others, as taken, out of all: where nothing can be
  had, a partition looks full. Idle nodes do not tell it: others share the nodes, so
  a small task may start at once where no node is idle. And the **expected start** of
  a small new task, asked of Slurm without submitting one: of one that asks for an
  hour, and of one that asks for the longest time. Where whole nodes are given, a node
  with nothing on it is asked for, as Slurm may name another user's otherwise. The
  time is usually too late, as others' tasks end before their time is up, and is
  always shown as such ("by 14:20"). How far off it is, the agent judges by the latest
  starts of Slaim's own tasks there: about ten of the last week, each with how long
  it waited and was expected to. Slaim draws no conclusion from them itself.
- What has become of the tasks is asked about once a minute, as each user who has
  some there, and at once if one is to be killed; what the partition is like,
  every few minutes, through the account of any user. An answer that Slurm does
  not give is never taken for "no such job", and Slaim overlooks no job because
  its partition is hidden or the account's environment has `squeue` show less.
  How a task ended is in its files, which may take long to read where the shared
  storage is slow. So an answer may leave tasks out for lack of time: what is known
  of them stays, and the next one begins with a few of those that have waited
  longest, so that each has its turn. Then come those whose jobs are over, before the
  others, as they make room for new ones. That Slurm ended a task for its memory is
  never left out: no file is needed for it.
- While the login node cannot be reached, tasks handed to Slurm **count as
  running** and are not run again. A user about whose tasks Slaim gets no answer
  has an account that does not work, so their pending tasks go back to the global
  queue; those of others stay, as on any unreachable machine, and the agent, which
  is told, may take them back. The partition is `unreachable`; before any account
  works it is `unprobed` and waits, which is no failure.
- A finished job leaves its exit code in a file, which may be seen late on
  storage that nodes share: a task without one counts as lost, or as ended at a
  limit, only about two minutes after Slaim first found that Slurm does not run
  it any more, or has no job of it.
- That compute nodes do not see the work directory is found by the first task and
  told to its owner. No check can tell when that is mended, so the user's tasks
  stay away from the partition until they ask for one. The login node and the
  compute nodes must share the storage that it is on.

## Task sources

A service with work of its own cannot know when Slaim is there to take it, so Slaim
fetches it. The service implements six calls, which
[task-sources.md](task-sources.md) describes for those who write one.

- **Slaim always asks**: which jobs there are, and for runs of those that have some. It
  renews their lease while it has them, and reports each when it is over. The service
  needs no address of Slaim, and no token for it. Nothing in Slaim is made for one service.
- A source belongs to **one user**, who adds it on the Account page with a name, a base
  address and a token. Its runs are that user's tasks: they run where the user's own
  may. Only that user sees the source, an admin neither; that a job came from it, and
  its name, is shown to all who see the job. The token is write-only.
- A **run** is one try, and becomes one task. If it fails, Slaim reports that, and the
  source decides whether to offer another run. What Slaim starts again by itself, it
  does for these tasks as for any.
- The runs of one **job** of the source go into one open job, which Slaim closes when a
  day has passed without a run. To the policy agent it is a job like any other.
- Slaim takes **all runs that the source has**, a hundred at a time, and they wait here: so
  the agent knows of all work that there is, and machines never wait for more to be
  fetched. It asks for none while the source is paused, or the agent is off or fails; and
  for no more of a job while files of it are being fetched, as all runs of a job are
  refused if one of its files is wrong.
- A job names its **files** by their SHA-256. The head asks the source for each by that,
  checks it and puts it among the job's uploads. Where the source has its files is its
  own matter: it may answer with a redirect. They cannot change within a job, nor can
  anybody upload to it. A run that is not as it should be, or whose files cannot be had,
  is refused, and the source is told why.
- The report has the content of the **result files** that the run names, 4 MB at most:
  the service cannot get at them otherwise. If the machine that has them is away, the report
  waits for up to an hour from the first try to read them, however long ago the run ended.
- What has ended stays to be reported until the source has taken it, also over a
  restart of the head.
- There is **one lease for all runs of a job** that Slaim has. Slaim renews it every 5
  minutes by saying how many they are, and the source answers with its own number. A source
  need not write anything per run for that, however many it gave.
- If the **numbers differ**, by more than the reports that are under way can explain, or the
  answer to a claim did not arrive, Slaim reads the source's list of its runs. What it has
  and the source does not name is cancelled: so a source cancels a single run. What the
  source names and Slaim does not have is reported as lost: so the source can give that work
  out again at once. Slaim does this only with the whole list.
- A source can also cancel a **whole job**. A job that it just does not name any more goes on,
  and so do all runs when a call fails, whatever the status.
- When a **lease is over** the source may give the work out again, but until it says so
  Slaim goes on: if the source was away for an hour, its work is not thrown away. After
  such an interruption, or its own, Slaim renews what it has before it claims more, as
  most sources look for lost runs when they are asked for work.
- **Safety**: only `https`, and no address in the head's own network, for the source
  as for files, nor by a redirect: the address that is really connected to counts. The
  token goes only to addresses below the base address, and of the calls only the one
  for a file follows redirects. It is in no log, error or answer. The policy agent can see the name of a
  source with a job that came from it, and nothing else about sources. Dev mode allows
  `http` and all addresses.

## Website

- A fixed **instructions page** that tells users' agents how to submit work
  (an llms.txt-style document).
- Pages that stay usable at about 200 machines of 256 cores and 100,000
  tasks: nothing lists every task or every job at once.
  - **Cluster**: cores, memory and GPUs in use against capacity; machines in
    service; tasks in machines' queues and in the global queue; use per user; over the last
    24 hours, cores in use per user and, below, tasks waiting (sampled every
    5 minutes, kept 7 days); all machines as a
    heatmap; and what needs attention (machines down, jobs with failures,
    jobs that waited long, the policy agent's recent changes).
  - **Jobs**: a paged table, filtered by state group, user, label and text,
    with each job's progress, and its pending and queued tasks and where
    the pending ones are.
  - **Job**: counts by state, finished tasks over time, time left at the
    current rate, failures grouped by exit code and alike last lines of stderr,
    the machines it runs on, in which machines' queues its pending tasks
    are, and a paged, filtered table of its tasks ("pending on m1").
  - **Machines**: small multiples, one small tile per machine, about three
    in a row on a phone: its state, and its cores and memory over the last
    6 hours, scheduled and measured, against what Slaim may use. Partitions
    of Slurm clusters have a section of their own. Of these a tile shows
    Slaim's cores there, running and waiting in Slurm, against the limit; the
    partition's cores that anybody has taken, against all; and the expected start
    of a new small task that asks for an hour. Sorted by name, status, cores, memory or queue;
    filtered by name or label.
  - **Machine**: one machine's cores and memory over the last 24 hours,
    scheduled and measured (sampled with the cluster's use, every 5 minutes,
    kept 7 days); how much of it Slaim may use; its GPUs, disk, system, labels, address and note; its
    queue: pending tasks, the cores they declare, and how long the oldest
    has waited; and, for admins, what can be done with it. Of a partition
    also what Slurm says of it and how many users can use it; the user's own account on
    its cluster, which is connected, changed and removed there for all of the cluster's
    partitions; for admins, whose accounts work.
  - **Account**: the user's API tokens and, if there is a partition of a Slurm
    cluster, their accounts there: username, Slurm account, the state on each
    partition, and the public key to put there. And their task sources: how many runs
    wait and run, when each last answered and why it does not; they can be checked,
    paused, renamed, given another token and removed.
  - **Join**: where the join command's link leads: which machine asks to join,
    and an admin's buttons to add or refuse it. Made for a phone.
  - A **Go to** box: a job, a task or a machine by its id or name.
  - A **footer**: the lab, the documentation, the repository, and the version that
    runs, with its commit unless it is that of the release.
- A **policy agent log**: every run, with all that is on record about it, and
  whether the agent is failing; the global note; the sessions in force, with a
  way to withdraw them, and the agent's pending wake-ups. First comes what
  waits for the reader's own reply. Each session has a page with its messages. A job's page shows where its tasks
  wait, its session, and links to the runs about it.
- An **admin console**, for admins only, with a tab per area: users; machines (to add
  one, and all of them with their state and how much of each Slaim may use, which is
  changed there); scheduler parameters; the policy agent (the global note; the list of
  its models, each with a connection test and, on a ChatGPT subscription, its sign-in; its maximum
  steps and the minutes between routine runs); the monitor (poll interval,
  failed polls before a worker is unreachable, long-wait and re-probe times);
  SSH defaults (user and work directory of new machines, extra ssh
  arguments); and an **audit log** of the changes to the scheduler parameters, the
  agent's models, other settings and ChatGPT sign-ins, the monitor, the SSH defaults, the global note and a
  machine's SSH settings, limits and note, and of the machines let join (not of
  users): who, when, which setting, old and new value (secrets masked).

## Implementation

- TypeScript on Node.js.
- Backend: Hono. Frontend: Vite + React, built to static files and served by
  the same process. Database: SQLite.
- Vercel AI SDK for the policy agent.
- Tests: unit tests with a fake executor; integration tests in CI with
  Docker containers running sshd as workers, and Slurm.

## Deferred

- Time limits and killing overdue tasks. Until then a machine starts its
  queue's tasks greedily in order, with backfill; the policy agent can move
  a job that waits too long to the front.
- Enforcing memory limits where the OS supports it.
- On Slurm clusters: GPUs (a partition counts none), job arrays, clusters whose
  login and compute nodes share no storage, logins that need a second factor each
  time, jump hosts that want each user's own account, limits per user, and
  editing what else is set for a partition: its address, name in Slurm, jump
  host, work directory, setup line and arguments for `sbatch`.
- For task sources: results larger than 4 MB, a task's output while it runs, a
  service that tells Slaim that it has work, limits per source, a source of several
  users, choosing runs by which machines are free, and sources in the head's own
  network.
- GPU index assignment.
- Data retention: deleting old job data, or under disk pressure.
- A separate URL for workers, for when the website is exposed through a
  tunnel while workers stay on the private network.
- PostgreSQL as the database, and migrating existing deployments' data and
  configuration, but for converting the database of earlier releases.
- Abuse prevention.
- Notifications: about a cluster account or a task source that stopped working, for
  admins about machines and the policy agent, by chat services, and a user's choice of what is sent.
- Conversations about single tasks, and attachments.
- Using a small model, instead of rules, to decide when to wake the policy
  agent.
- Exposing Slaim outside the private network.
