# slaim requirements (draft)

slaim is a lightweight cluster job scheduler for teams whose members mostly
submit work through AI agents. It schedules programs onto a set of bare-metal
machines over SSH, and uses an LLM policy agent to turn natural-language
requests ("this is urgent", "I need machine X exclusively for two days") and
admin policies into scheduling decisions.

Status: requirements under discussion. Items marked **Deferred** are agreed to
be decided later.

## Users and roles

- **Users** are members of a team. They submit work mostly through their own
  agents, which talk to slaim's API; they may also chat with slaim's own
  agent directly.
- **Admins** (one or more) manage the cluster and write scheduling policy in
  natural language, e.g. "use the x86 machines before the arm64 ones" or
  "user alice has higher priority this week".
- Identity is GitHub login. A user logs in on the website and creates a
  personal API token; their agent uses that token, so every submission is
  attributed to a GitHub identity. Admins and allowed users are listed by
  GitHub username.
- The team is assumed to trust each other. Isolation between users and abuse
  prevention are out of scope; disputes go to the admins through other
  channels.

## Deployment model

- One **head node** runs the slaim server. Any machine can be the head; the
  operator chooses. slaim is open source and must not assume a particular
  machine or OS for the head.
- **Workers** are reached from the head over SSH, on a LAN or a Tailscale
  network. Workers run bare metal and need **nothing installed** beyond SSH,
  a POSIX shell and common tools (e.g. rsync, ps).
- Workers may be **Linux or macOS**. No systemd or cgroups can be assumed.
- On every worker, all tasks run as a single service account (`slaim`).
  Users need no account and no home directory on workers.
- The server is **one process**: REST API, static website, scheduler and
  policy agent. It runs as a system service (systemd unit on Linux, launchd
  on macOS) and restarts automatically.
- State lives in SQLite on the head. Tasks run detached on workers, so a head
  restart does not kill them; on start-up the head reconciles state from the
  pid and exit-code files on workers.

## Jobs and tasks

- A **job** is one submission, e.g. a sweep of 10,000 simulations. Resource
  declarations, priority, intent text and the workspace belong to the job.
- A **task** is one execution of one program inside a job. Tasks are the unit
  of scheduling and execution.
- Tasks can be anything: single-threaded, multi-core, or using GPUs.
- A job declares per-task resources: cores, memory, GPUs (count and
  optionally type), optional disk, optional constraints (arch, labels).
  The user's agent estimates these.
- A job may carry free-text **intent** ("urgent, paper deadline Friday") for
  the policy agent.

## Files

- Each job gets a **workspace** on the head.
- Users upload inputs and download results over **HTTPS with their token**.
  Users need no SSH access to the head.
- When a task starts, the head syncs the workspace to the worker over the
  LAN; when it ends, results are synced back to the head.
- Tasks may also fetch their own inputs (git clone, URL download).
- Tasks can, in principle, delete other jobs' directories; this is accepted.

## Scheduling

Two layers.

### Deterministic scheduler

- Runs on events: task finished, job submitted, policy parameters changed.
  New work starts as soon as resources free up.
- Keeps a ledger per worker:
  `available = capacity − Σ(scheduled usage of running tasks) − reservations`.
- Scans pending tasks in priority order and places each one where it fits.
  Lower-priority tasks may backfill gaps.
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
- **Slow start**: when a fingerprint has no history, only a few tasks run
  first; once their peak memory is known, the scheduler computes how many fit
  per machine and opens up.
- Large mismatches between declared and observed memory are shown on the
  website.

### Policy agent

- An LLM agent that reads admin policy, user intent and messages, and cluster
  state. It changes only scheduler parameters: job priority, machine
  reservations (e.g. exclusive use of a machine for a time window), user
  quotas, and slow-start settings. It does not place tasks itself.
- Its tools are narrow (set priority, create/cancel reservation, message a
  user, query state). It has no shell or file-system access.
- Every change it makes is logged with a reason and shown on the website.
- It is **event-triggered**, not periodic. A rule-based filter decides which
  events wake it: new user message or intent, admin policy change, task
  failure, reservation expiry, long-waiting jobs. Ordinary task completion
  does not wake it.
- Events are coalesced: at most one agent run at a time; events arriving
  during a run are batched into the next run.
- Built on the **Vercel AI SDK** (open source; only model API costs).

## Website

- A fixed **instructions page** that tells users' agents how to submit work
  (an llms.txt-style document).
- A **dashboard**: queued jobs and tasks, which tasks run on which machines,
  and each machine's resources (cores, memory, disk, GPUs) and usage.
- A **policy agent log**: what it changed and why.
- An **admin page**: natural-language policies, user list.

## Implementation

- TypeScript on Node.js.
- Vercel AI SDK for the policy agent.

## Deferred

- How admins add and remove machines. (Sketch: the head generates an SSH key;
  a one-line join script creates the `slaim` account and installs the key; the
  admin registers the host; the head probes OS, arch, cores, memory, disk and
  GPUs; draining before removal.)
- Time limits and killing overdue tasks.
- Enforcing memory limits where the OS supports it.
- Abuse prevention.
- Using a small model, instead of rules, to decide when to wake the policy
  agent.
