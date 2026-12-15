# slaim

Slurm in the AI era: a lightweight cluster job scheduler for teams whose
members submit work through AI agents.

- **One head, bare workers.** The head is one Node.js process. Workers are
  Linux or macOS machines reached over SSH; they need nothing installed
  beyond sshd, a POSIX shell and common tools (curl, ps, tar).
- **Agents are the users.** Work comes in through a REST API. The site serves
  an [llms.txt](src/instructions.ts) that tells a user's agent how to submit
  jobs, upload inputs and fetch outputs.
- **Two layers of scheduling.** A deterministic scheduler places tasks
  (priorities, a resource ledger per worker, memory learning with slow
  start). An LLM policy agent turns natural-language requests ("I need
  marin-3 to myself for two days") and admin policies into scheduler
  parameters: priorities, reservations, quotas. It never places tasks.

The full specification is in [docs/requirements.md](docs/requirements.md).

## Quick start (development)

Requires Node.js 24 or newer.

    npm install
    npm run build
    cat > slaim.config.json <<'EOF'
    { "auth": { "admins": ["me"], "devMode": true } }
    EOF
    npm start                 # http://127.0.0.1:8420, log in as "me"

`devMode` skips GitHub: anyone who can reach the server can log in as any
known user. Never use it in a deployment.

During development, `npm run dev` restarts the head on changes (Node runs the
TypeScript directly) and `npm run dev:web` serves the site with hot reload.

## Deployment

### 1. Head

Pick any machine that can SSH to the workers.

    git clone https://github.com/syifan/slaim /opt/slaim && cd /opt/slaim
    npm ci && npm run build
    cp config.example.json /etc/slaim/config.json    # and edit it

Run it as a service, so that it restarts automatically:

- Linux: [deploy/slaim.service](deploy/slaim.service) (systemd)
- macOS: [deploy/com.slaim.head.plist](deploy/com.slaim.head.plist) (launchd)

On first start the head creates its SSH key pair in the data directory.
Stopping or restarting the head does not affect running tasks: they run
detached on the workers, and the head reconciles its database with them when
it starts.

### 2. HTTPS

slaim serves plain HTTP and should listen on 127.0.0.1. Put it on your
tailnet with HTTPS using [Tailscale Serve](https://tailscale.com/kb/1312/serve):

    tailscale serve --bg 8420

This makes it reachable at `https://<head>.<tailnet>.ts.net` for devices on
the tailnet only. Set `publicUrl` in the config to that URL: workers use it
to pull inputs, and it appears in the instructions and the join command. A
reverse proxy works as well. Do not expose slaim to the internet.

### 3. Login

Users log in with GitHub through the OAuth Device Flow: the site shows a
code and the user enters it at github.com/login/device. slaim ships with the
client ID of its own OAuth App, so there is nothing to set up. Only GitHub
users that an admin has added can log in; the first admins are named in the
config file.

### 4. Workers

On the Machines page, copy the join command and run it on each new machine:

    curl -fsSL https://<head>/join.sh | sudo sh

It creates the service account (default `slaim`) and installs the head's
public key. On macOS, also turn on Remote Login (System Settings > General >
Sharing). Then register the machine on the Machines page: name, address (if it
differs from the name), labels, and optionally how much of it slaim may use.
The head probes it and marks it ready.

The head uses the system `ssh`, so host aliases from the head account's
`~/.ssh/config` and Tailscale names work as machine addresses.

To remove a machine: drain it on the Machines page, wait for its tasks, remove it.
slaim refuses while it still has cancelled or requeued tasks to kill there
(it does so when it next reaches the machine); for a machine that is gone for
good, the page then offers to force the removal
(`DELETE /api/admin/machines/<name>?force=true`).

Each machine has a preference (default 0); a task goes to the fitting machine
with the highest preference, then by name. Admins set it on the Machines page,
and the policy agent sets it for policies such as "use the x86 machines
before the arm64 ones".

A machine gets tasks only while it is `ready`, which takes a successful probe
(the probe also measures its load and free memory). If a task cannot be
started on a machine (for example its disk is full), the machine goes into
the `error` state with the message shown on the website; the head probes it
again every `monitor.reprobeMinutes`, and "Probe" on the Machines page does so
at once. A machine that stops answering is `unreachable`; when it answers
again it is probed before it is used.

### 5. Policy agent

The agent uses OpenAI's `gpt-6.2-sol` by default: set `OPENAI_API_KEY` in the
head's environment (or `agent.apiKey` in the config). For Anthropic, set
`"agent": {"provider": "anthropic", "model": "<model id>"}` and
`ANTHROPIC_API_KEY`. `agent.baseURL` points either provider at a compatible
server. Without a key the scheduler works as usual, but requests, intents and
policies get no answer.

## Configuration

The head takes the path of a JSON config file as its argument (default
`./slaim.config.json`, or `$SLAIM_CONFIG`). Every key is optional. See
[config.example.json](config.example.json).

| Key | Default | Meaning |
| --- | --- | --- |
| `listen.host`, `listen.port` | `127.0.0.1`, `8420` | Where the HTTP server binds. |
| `publicUrl` | `http://127.0.0.1:8420` | URL at which users and workers reach the head. Given to tasks as `SLAIM_URL`. |
| `dataDir` | `./data` | SQLite database, uploaded inputs, the head's SSH key. |
| `retentionDays` | `365` | How long data is meant to be kept. Deleting expired data is not implemented yet. |
| `auth.admins` | `[]` | GitHub usernames made admins at every start. |
| `auth.githubClientId` | slaim's OAuth App | Client ID of a GitHub OAuth App with Device Flow enabled, to use your own. |
| `auth.devMode` | `false` | Log in as any known user without GitHub. Development only. |
| `ssh.user` | `slaim` | Default service account on workers; also what the join script creates. |
| `ssh.workDir` | `slaim` | Task directory on workers, relative to the service account's home. |
| `ssh.controlDir` | `/tmp/slaim-ssh-<uid>` | Directory for SSH ControlMaster sockets. Keep the path short. |
| `ssh.extraArgs` | `[]` | Extra arguments for every `ssh` call. |
| `monitor.pollIntervalSeconds` | `10` | How often workers are polled (one SSH round trip per worker). |
| `monitor.unreachableAfterPolls` | `3` | Failed polls in a row before a worker's tasks count as lost and are requeued. |
| `monitor.reprobeMinutes` | `5` | How often a machine on which a task start failed (state `error`) is probed again. |
| `monitor.longWaitMinutes` | `60` | A job that could not start anything for this long wakes the policy agent. |
| `agent.provider` | `openai` | `openai` or `anthropic`. |
| `agent.model` | `gpt-6.2-sol` | Model of the policy agent. Required for `anthropic`. |
| `agent.baseURL` | the provider's | Base URL of a compatible server, e.g. an OpenAI-compatible one. |
| `agent.apiKey` | `$OPENAI_API_KEY` or `$ANTHROPIC_API_KEY` | API key. |
| `agent.maxSteps` | `20` | Upper bound on model calls in one agent run. |

Scheduler parameters (slow start, memory margin, load factor) are not in the
config file: admins set them on the admin page and the policy agent may tune
them.

## How tasks run

Each task runs as `sh` in its own directory on a worker,
`~/slaim/tasks/<task>-<attempt>/`, with `stdout` and `stderr` captured there.
A small wrapper records the exit code and samples the memory of the task's
process group (VmHWM from `/proc` on Linux, RSS from `ps` on macOS). Memory
limits are not enforced; the scheduler learns from the measured peaks.
Outputs stay on the worker until someone asks for them through the API.

## Development

    npm run typecheck
    npm test                  # unit tests: fake executor, mock model, scripts on local sh
    npm run test:integration  # Docker containers with sshd as workers; skipped without Docker

Source layout:

| Path | What |
| --- | --- |
| `src/scheduler.ts` | The deterministic scheduler, a pure function from state to placements. |
| `src/dispatcher.ts` | Feeds the scheduler from the database and starts the placed tasks. |
| `src/monitor.ts` | Polls workers: finished and lost tasks, memory peaks, load. |
| `src/executor/` | What the head does on workers: `SshExecutor`, the sh scripts it runs, `FakeExecutor`. |
| `src/policy/` | Event filter and coalescing, the agent and its tools. |
| `src/api.ts`, `src/auth.ts` | REST API, GitHub device flow and tokens. |
| `src/db.ts` | SQLite schema and data access. |
| `web/` | The website (Vite + React, Mantine, TanStack Query). |

## License

MIT
