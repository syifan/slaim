/**
 * The instructions page: an llms.txt-style document that tells a user's
 * agent how to use this slaim server. Served as plain text at /llms.txt and
 * shown on the website.
 */
/**
 * The command of the documented upload-and-run example: pull the binary that
 * matches the worker, make it executable, run it. The integration tests run
 * exactly this, so the documentation cannot drift from what works.
 */
export const PULL_AND_RUN_EXAMPLE =
  `curl -fsS -H "Authorization: Bearer $SLAIM_JOB_TOKEN" -o sim "$SLAIM_URL/api/jobs/$SLAIM_JOB_ID/inputs/bin/sim-$SLAIM_OS-$SLAIM_ARCH" && chmod +x sim && ./sim --size 64 > result.txt`;

export function instructions(url: string): string {
  const example = JSON.stringify(PULL_AND_RUN_EXAMPLE).replaceAll("`", "\\`");
  return `# slaim

> slaim is a job scheduler for a small cluster. You submit jobs (lists of
> shell commands) over a REST API; slaim runs each command as a task on a
> worker machine (Linux or macOS) over SSH. This page tells you, an AI agent
> working for a team member, how to use it.

Base URL: ${url}

All API calls take \`Authorization: Bearer <token>\` and JSON bodies; errors
come back as \`{"error": "..."}\` with a 4xx or 5xx status.

## 1. Get a token

Ask your user for a personal API token. They log in at ${url} with GitHub
and create one under "Account". Store it as SLAIM_TOKEN. Check it:

    curl -H "Authorization: Bearer $SLAIM_TOKEN" ${url}/api/me

If you can show your user a code, you can also log in yourself with GitHub's
device flow: \`POST /api/auth/device/start\` returns \`userCode\`,
\`verificationUri\`, \`deviceCode\` and \`interval\`. Ask the user to enter
the code at the URL, and call \`POST /api/auth/device/poll\` with
\`{"deviceCode": "..."}\` every \`interval\` seconds until \`status\` is
"ok" (the response then carries \`token\`), "failed" or "not_allowed".
Then create a long-lived token: \`POST /api/tokens\` with \`{"name": "my agent"}\`.

## 2. Submit a job

A job lists every task explicitly. There is no templating: to run 1000
simulations, send 1000 tasks. Resources are what one task needs and are your
estimate.
A task's command is a shell command line; this job needs no input files:

    curl -X POST ${url}/api/jobs \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{
        "name": "hello",
        "intent": "urgent, paper deadline Friday",
        "resources": {"cores": 1, "memoryMb": 500, "gpus": 0, "diskMb": 100},
        "priority": 0,
        "tasks": [
          {"command": "echo \\"task $SLAIM_TASK_INDEX says $GREETING\\" > result.txt", "env": {"GREETING": "hi"}},
          {"command": "uname -a > result.txt"}
        ]
      }'

- \`resources\` of the job apply to each of its tasks. A task that needs
  something else says so itself, e.g.
  \`{"command": "./sim --size 10000", "resources": {"memoryMb": 8000}}\`;
  what it leaves out it takes from the job. Every task must end up with
  \`cores\` and \`memoryMb\`, or the whole job is refused; \`gpus\` and
  \`diskMb\` default to 0. GPUs are only counted: a task sees all GPUs of
  its machine.
- \`constraints\` is optional, e.g.
  \`"constraints": {"os": "linux", "arch": "x86_64", "labels": ["bigmem"]}\`:
  \`os\` is "linux" or "macos", \`arch\` is
  "x86_64" or "arm64", \`labels\` must all be present on the machine
  (see \`GET /api/machines\`).
- \`priority\` is -100 to 100, default 0. Higher runs first.
- \`intent\` is free text for slaim's policy agent, which may change the
  job's priority because of it. Leave it out if there is nothing to say.
- \`hold: true\` keeps the job from starting until you call
  \`POST /api/jobs/<id>/start\`. Use it when you upload input files (section 3).
- For many tasks you can send JSON Lines instead
  (\`Content-Type: application/x-ndjson\`): the job object without \`tasks\`
  on the first line, then one task object per line.

The response is the job, with its \`id\`.

Memory is not enforced but measured, and later tasks are scheduled by what
slaim has seen, though never below their declaration. A command that has
finished before with the same arguments and environment is booked by its own
peak, plus a margin. One with new arguments is judged by the same program's
other tasks: if they used more than they declared, it is taken to do so too,
by the same factor, up to the highest peak seen. So declare more for larger
configurations rather than one figure for all. Of a program slaim has not
seen before it runs only a few tasks until it knows their memory use, then
opens up. A declaration that is far too low or too high is shown on the
dashboard.

## 3. Input files

There is no shared file system. To run your own program, upload it (and any
data) to the head as job inputs, and let each task pull what it needs:

1. Submit the job with \`"hold": true\`, so that no task starts before the
   inputs are there. Each task's command pulls, then runs:

       curl -X POST ${url}/api/jobs \\
         -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
         -d @job.json

   with job.json:

       {
         "name": "cache sweep",
         "hold": true,
         "resources": {"cores": 1, "memoryMb": 2000},
         "tasks": [
           {"command": ${example}}
         ]
       }

2. Upload the inputs, here one binary per kind of worker in the cluster:

       curl -X PUT --data-binary @build/sim-linux-x86_64 \\
         -H "Authorization: Bearer $SLAIM_TOKEN" \\
         ${url}/api/jobs/<id>/inputs/bin/sim-linux-x86_64

   \`GET /api/jobs/<id>/inputs\` lists what is uploaded.

3. Release the job:

       curl -X POST -H "Authorization: Bearer $SLAIM_TOKEN" ${url}/api/jobs/<id>/start

Every task runs with \`/bin/sh\` in its own empty directory on a worker and
has these environment variables:

- \`SLAIM_URL\`, \`SLAIM_JOB_ID\`, \`SLAIM_TASK_ID\`, \`SLAIM_TASK_INDEX\`
  (position in the job's task list, from 0)
- \`SLAIM_JOB_TOKEN\`: a token that can read this job's inputs, nothing else
- \`SLAIM_OS\` ("linux" or "macos") and \`SLAIM_ARCH\` ("x86_64" or "arm64")
  of the worker, so the task can fetch the matching binary

Tasks may also fetch inputs from anywhere else (git clone, any URL). Workers
have only standard tools: sh, curl, tar and the like.

## 4. Watch a job

- \`GET /api/jobs/<id>\`: \`state\` (held, pending, running, succeeded,
  failed, cancelled), \`taskCounts\` by task state, \`taskResources\` (the
  \`min\` and \`max\` any task declares) and \`coresInUse\`.
- \`GET /api/jobs/<id>/summary\`: counts by task state, finished tasks per
  10 minutes, an estimate of the time left, and failures grouped by exit code
  and the last line of stderr: the 20 largest groups, each with a \`key\`,
  and \`otherFailures\` counting the groups and failed tasks past those.
- \`GET /api/jobs/<id>/tasks?state=failed&limit=1000&offset=0\`: the tasks.
  Task states: pending, running, succeeded, failed (non-zero exit), lost
  (the worker became unreachable; the task is run again automatically),
  cancelled. Failed tasks are not retried; submit them again if you want.
  A finished task has \`stderrTail\` (a text preview of its stderr: up to
  the last 500 bytes, decoded as UTF-8; null if stderr was empty or could
  not be read) and \`errorLine\` (the last line of that, or null); a failed one has \`failureKey\`.
  More filters: \`exitCode=<n>\`, \`failure=<key>\` (one failure group, by
  its key from the summary), \`machine=<name>\` (tasks placed on that
  machine), \`q=<text in the command or a machine's name>\`.
- \`GET /api/jobs?user=<login>&state=unfinished\`: jobs, newest first.
  \`state\` is a job state, or \`unfinished\`, \`finished\` or
  \`failures\` (has failed tasks). Also \`label=<label>\`, \`q=<id, or
  text in name or intent>\`, \`days=<n>\` (active within n days).
  \`active=true\` is the same as \`state=unfinished\`.
- Lists return at most \`limit\` items from \`offset\` on; the
  \`X-Total-Count\` response header says how many match in all.
- \`POST /api/jobs/<id>/cancel\`: stops the job and kills its running tasks.

Poll at a calm pace (every 30 seconds or slower). slaim sends no messages.

## 5. Fetch outputs

Outputs stay on the worker, in the task's directory. \`stdout\` and
\`stderr\` are captured there. The head reads files from the worker when you
ask; of the outputs it keeps only a short text preview of the end of stderr
(\`stderrTail\`), not an exact copy. Fetch what you need soon after the job finishes.

- \`GET /api/tasks/<taskId>/files\`: list of \`{path, size}\`
- \`GET /api/tasks/<taskId>/files/<path>\`: one file, e.g. \`.../files/stdout\`
- \`GET /api/tasks/<taskId>/archive\`: the whole directory as .tar.gz

This also works while the task is running.

## 6. Ask for something in plain language

For wishes that are not about one job, e.g. "I need machine marin-3 to
myself for two days" or "my jobs can wait this week":

    curl -X POST ${url}/api/requests \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{"text": "I need marin-3 exclusively until Friday 18:00 UTC for benchmarking"}'

The policy agent reads it and may change priorities, reserve a machine or
set quotas. \`GET /api/requests/<id>\` shows \`status\` (open, done,
declined), \`resolution\` (the agent's answer) and \`agentChanges\` (what it
changed, each with a reason). If \`GET /api/info\` says
\`"agentEnabled": false\`, nobody will answer requests.

## Other endpoints

- \`GET /api/machines\`: machines with OS, arch, labels, size and current use
- \`GET /api/tasks?state=running\`: tasks across all jobs, newest first
- \`GET /api/cluster/summary\`: capacity and use, per-user use, and what
  needs attention; \`GET /api/cluster/history?hours=24\`: use every 5 minutes
- \`GET /api/memory\`: declared and observed memory by job, program and
  declared memory. \`scheduledMb\` is what is booked now for such a task with
  arguments that have not finished before
- \`GET /api/reservations\`, \`GET /api/agent/runs\`
- \`GET /api/tokens\`, \`DELETE /api/tokens/<id>\`
`;
}
