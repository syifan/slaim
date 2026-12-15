# slaim requirements

slaim is a lightweight cluster job scheduler for teams whose members mostly
submit work through AI agents. It schedules programs onto a set of bare-metal
machines over SSH, and uses an LLM policy agent to turn natural-language
requests ("this is urgent", "I need machine X exclusively for two days") and
admin policies into scheduling decisions.

Items under **Deferred** are agreed to be left out of the first version.

## Users and roles

- **Users** are members of a team. They submit and query work through their
  own agents, which call slaim's REST API. There is no chat with slaim and
  slaim sends no messages to users; users and their agents look at the API
  and the website.
- **Admins** (one or more) manage the cluster and write scheduling policy in
  natural language, e.g. "use the x86 machines before the arm64 ones" or
  "user alice has higher priority this week".
- Identity is GitHub login through the **OAuth Device Flow** (as in
  `gh auth login`): the website shows a code, the user enters it at
  github.com/login/device. Device Flow needs only a public client ID, no
  secret and no callback URL, so slaim ships a built-in client ID and a
  deployment needs no GitHub setup; an operator may configure their own
  client ID instead.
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

- A **job** is one submission, e.g. a sweep of 10,000 simulations. Resource
  declarations, priority, intent text and input files belong to the job.
- A **task** is one execution of one program inside a job. Tasks are the unit
  of scheduling and execution.
- A job lists **every task explicitly** in JSON or JSONL: one entry per task
  with its full command line (and optional environment). There is no
  command templating.
- Tasks can be anything: single-threaded, multi-core, or using GPUs.
- A job declares per-task resources: cores, memory, GPU count, optional disk,
  optional constraints (OS, arch, labels). The user's agent estimates these.
- GPUs are only counted. slaim does not pick GPU indices; every task on a
  machine sees all its GPUs and the program decides.
- A job may carry free-text **intent** ("urgent, paper deadline Friday") for
  the policy agent.
- Task states include pending, running, succeeded, failed (non-zero exit) and
  lost (worker unreachable). Failed tasks are not retried; they are shown on
  the website and returned by the API. Lost tasks are requeued.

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
- **Outputs** stay on the worker in the task's directory. When a user asks
  for a task's files through the API, the head reads them from the worker
  over SSH and streams them back. The head keeps no copy. Users need no SSH
  access to the head or the workers.
- Users are expected to fetch results soon after a job finishes. A retention
  setting exists (default one year); deleting expired data is deferred.
- Tasks can, in principle, delete other jobs' directories; this is accepted.

## Scheduling

Two layers.

### Deterministic scheduler

- Runs on events: task finished, job submitted, policy parameters changed.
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
- Tasks are grouped by command fingerprint (the same job, or the same
  executable and argument structure across jobs).
- Memory used for scheduling is
  `max(declared, observed peak × safety margin)`.
- **Slow start** (deterministic rule): when a fingerprint has no history,
  only a few tasks run first; once their peak memory is known, the scheduler
  computes how many fit per machine and opens up. The policy agent may tune
  the slow-start parameters and the margin.
- Large mismatches between declared and observed memory are shown on the
  website.

### Policy agent

- An LLM agent that reads admin policy, job intents, natural-language requests
  and cluster state. It changes only scheduler parameters: job priority,
  machine reservations (e.g. exclusive use of a machine for a time window),
  user quotas, and slow-start settings. It does not place tasks itself.
- Its tools are narrow (set priority, create/cancel reservation, query
  state). It has no shell or file-system access.
- Users submit natural-language requests that are not tied to one job (e.g.
  "I need marin-3 exclusively for two days") through a dedicated API
  endpoint. Each request's status and the agent's reasoning are queryable.
- Every change the agent makes is logged with a reason and shown on the
  website.
- It is **event-triggered**, not periodic. A rule-based filter decides which
  events wake it: new request or job intent, admin policy change, task
  failure, reservation expiry, long-waiting jobs. Ordinary task completion
  does not wake it.
- Events are coalesced: at most one agent run at a time; events arriving
  during a run are batched into the next run.
- Model: OpenAI `gpt-6.2-sol` by default; provider and model are
  configurable. Tests use a fake model.

## Machines

- The head generates an SSH key pair on first start; the admin page shows the
  public key and a one-line join command.
- The join command, run with sudo on a new machine, creates the service
  account and installs the head's key. On macOS it reminds the admin to turn
  on Remote Login.
- The admin registers the host on the admin page: hostname or address, SSH
  user, optional labels, and optionally how much of the machine slaim may use
  (e.g. 6 of 8 cores).
- The head probes OS, arch, cores, memory, disk, GPUs and required tools, and
  marks the machine ready.
- Removing a machine: mark it draining (no new tasks), wait for running tasks,
  then remove.

## Website

- A fixed **instructions page** that tells users' agents how to submit work
  (an llms.txt-style document).
- A **dashboard**: queued jobs and tasks, which tasks run on which machines,
  failed tasks, and each machine's resources (cores, memory, disk, GPUs) and
  usage.
- A **policy agent log**: what it changed and why.
- An **admin page**: natural-language policies, users, machines.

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
- Deleting data past the retention period or under disk pressure.
- Abuse prevention.
- Chat with slaim and messages from slaim to users.
- Using a small model, instead of rules, to decide when to wake the policy
  agent.
- Exposing slaim outside the private network.
