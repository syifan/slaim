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
        "estimateMinutes": 1,
        "tasks": [
          {"command": "echo \\"task $SLAIM_TASK_INDEX says $GREETING\\" > result.txt", "env": {"GREETING": "hi"}},
          {"command": "uname -a > result.txt"}
        ]
      }'

- \`name\` says in a few words what the job is, e.g. "L2 size sweep, fir":
  at most 200 characters. It is the job's title on the website and in every
  list, so make it one your user recognizes and can tell from their other jobs.
- \`resources\` of the job apply to each of its tasks. A task that needs
  something else says so itself, e.g.
  \`{"command": "./sim --size 10000", "resources": {"memoryMb": 8000}}\`;
  what it leaves out it takes from the job. Every task must end up with
  \`cores\` and \`memoryMb\`, or the whole job is refused; \`gpus\` and
  \`diskMb\` default to 0. GPUs are only counted: a task sees all GPUs of
  its machine.
- \`estimateMinutes\` is how long one task takes, in minutes. Please give it
  whenever you have a basis for it: an earlier run, or a formula in the size
  of the input. If the job's tasks are alike, give it once for the job; if
  they differ much, give each its own, e.g.
  \`{"command": "./sim --size 10000", "estimateMinutes": 90}\`. Without a
  basis leave it out rather than guess: slaim then goes by how long the same
  program took before. It is used only to decide how much work a machine's
  queue gets; a wrong value never kills or limits a task.
- \`constraints\` is optional, e.g.
  \`"constraints": {"os": "linux", "arch": "x86_64", "labels": ["bigmem"]}\`:
  \`os\` is "linux" or "macos", \`arch\` is
  "x86_64" or "arm64", \`labels\` must all be present on the machine
  (see \`GET /api/machines\`). If the tasks need something else of a machine,
  e.g. Python 3.13, and no label there stands for it, say so in the intent.
- \`intent\` is free text for slaim's policy agent, which decides when and
  where the job's tasks run: what matters for that, e.g. "urgent, paper
  deadline Friday", "do not use marin-5 between 8 am and 10 pm" or "not
  before Monday". What the job is belongs in \`name\`; there is no need to
  explain its code, which the agent does not review. Write it as your user
  would say it, with the time zone if it is not the cluster's. Leave it out if
  there is nothing to say. It is the first message of the job's session, its
  conversation with the policy agent: the agent may ask something back, and you
  can add to it later (section 7). For a wish about more than this job see
  section 6.
  Put no secrets into an intent, a message or a command: the agent's runs are
  on record, and every user can read them there.
- \`hold: true\` keeps the job from starting until you call
  \`POST /api/jobs/<id>/start\`. Use it when you upload input files (section 3).
- For many tasks you can send JSON Lines instead
  (\`Content-Type: application/x-ndjson\`): the job object without \`tasks\`
  on the first line, then one task object per line.

The response is the job, with its \`id\`. Its tasks wait in the global queue
until the policy agent puts them in machines' queues: usually soon, but of a
large job only some at a time, and the others later; see section 4. Without
the agent the global queue does not move: if \`GET /api/info\` says
\`"agentEnabled": false\`, new tasks stay in it until an admin sets the agent
up. Tasks already in machines' queues still start.

### Adding tasks later

If you choose later tasks from the results of earlier ones, submit the job
with \`"open": true\`. It then takes more tasks until you close it, and may
start with none:

    # 1. Create the job and keep its id. Its resources (and estimateMinutes, if given) are the defaults for every batch.
    JOB_ID=$(curl -sS -X POST "${url}/api/jobs" \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{"name": "search", "open": true, "resources": {"cores": 1, "memoryMb": 2000}}' | jq .id)

    # 2. Add a batch, look at its results, add the next one, and so on.
    curl -X POST "${url}/api/jobs/$JOB_ID/tasks" \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{"batchId": "round-1", "tasks": [{"command": "./sim --size 64", "estimateMinutes": 5}, {"command": "./sim --size 128", "estimateMinutes": 40}]}'

    # 3. No more tasks will come.
    curl -X POST -H "Authorization: Bearer $SLAIM_TOKEN" "${url}/api/jobs/$JOB_ID/close"

- A batch is added in full or not at all, and its tasks join the global
  queue at once, unless you hold the job. The response has \`batch\`, with
  \`batchId\`, \`firstIndex\` and \`count\`, and \`job\`, the job as
  \`GET /api/jobs/<id>\` gives it. Indices go on across batches: the batch's tasks
  are \`GET /api/jobs/<id>/tasks?offset=<firstIndex>&limit=<count>\`.
  One call returns at most 10,000 tasks: read a larger batch in pages,
  raising \`offset\` by 10,000 each time.
- \`batchId\` is required: any text of up to 200 characters (valid
  Unicode) that you use once per job. If you got no answer, send the same batch again under the
  same id. Status 201 means it was added now, 200 that it had been before
  and nothing changed; that also works after the job was closed or
  cancelled. Status 409 means that the id was used for other tasks, or that
  the job takes no more: it was closed or cancelled, or not submitted as
  open.
- An open job without queued, pending or running tasks is \`idle\`: unfinished, but
  it uses nothing. \`acceptsTasks\` in the job says whether it is open.
- After closing, the job's remaining tasks still run, and it ends as
  succeeded, failed or cancelled as any other; an idle job ends at once. Closing twice does no
  harm. Cancelling also ends the intake. Please close jobs you are done with.
- Creating a job is not safe to repeat: if you got no answer, you may end up
  with two. An extra empty open job does no harm; close it when you see it.
- JSON Lines work here too: \`{"batchId": "..."}\` on the first line, then
  one task per line.

Memory is not enforced but measured, and later tasks are scheduled by what
slaim has seen, though never below their declaration. A command that has
succeeded before with the same arguments and environment is booked by its own
peak, plus a margin. Any other is judged by the same program's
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

3. Start the job; its tasks join the global queue:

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

Scheduling has two levels. A task is first \`queued\`, in the global queue.
The policy agent moves tasks from there into machines' queues, where they
are \`pending\`, and may take them back. Each machine starts the tasks in
its queue in their order as they fit; a task that fits goes before one
ahead of it that does not fit yet. Then a task is \`running\`, and at last
\`succeeded\`, \`failed\` (non-zero exit) or \`cancelled\`. A running task
whose machine became unreachable is queued again, for a new attempt; failed
tasks are not retried (submit them again if you want).

- \`GET /api/jobs/<id>\`: \`state\` (held, queued, pending, running, idle,
  succeeded, failed, cancelled: held is your hold, queued that tasks wait
  only in the global queue, pending that some wait in machines' queues),
  \`sessionId\` (its session, section 7), \`taskCounts\` by task state,
  \`pendingOn\` (the machines whose queues hold its pending tasks, with
  how many), \`taskResources\` (the
  \`min\` and \`max\` any task declares; null without tasks), \`coresInUse\`
  and \`acceptsTasks\` (see "Adding tasks later").
  There is no need to submit a job again because it waits: while the
  agent's model cannot be reached (\`GET /api/agent/status\` says whether
  it is \`failing\`), machines go on starting what is in their queues, and
  the rest waits. \`awaitingReply\` is true while the agent
  waits for an answer to a question in the job's session (section 7).
- \`GET /api/jobs/<id>/summary\`: counts by task state, finished tasks per
  10 minutes, an estimate of the time left, and failures grouped by exit code
  and the last line of stderr: the 20 largest groups, each with a \`key\`,
  and \`otherFailures\` counting the groups and failed tasks past those.
- \`GET /api/jobs/<id>/tasks?state=failed&limit=1000&offset=0\`: the tasks,
  with \`state\` as above and \`machine\`: for a pending task the machine in
  whose queue it waits, else where it runs or ran. A finished task has \`stderrTail\` (a text preview of its stderr: up to
  the last 500 bytes, decoded as UTF-8; null if stderr was empty or could
  not be read) and \`errorLine\` (the last line of that, or null); a failed one has \`failureKey\`.
  More filters: \`exitCode=<n>\`, \`failure=<key>\` (one failure group, by
  its key from the summary), \`machine=<name>\` (tasks pending
  on, running on or finished on that machine), \`q=<text in the command or
  a machine's name>\`.
- \`GET /api/jobs?user=<login>&state=unfinished\`: jobs, newest first.
  \`state\` is a job state, or \`unfinished\`, \`finished\` or
  \`failures\` (has failed tasks). Also \`label=<label>\`, \`q=<id, or
  text in name or intent>\`, \`days=<n>\` (active within n days).
  \`active=true\` is the same as \`state=unfinished\`.
- Lists return at most \`limit\` items from \`offset\` on; the
  \`X-Total-Count\` response header says how many match in all.
- \`POST /api/jobs/<id>/cancel\`: stops the job and kills its running tasks.
  They are told to terminate (SIGTERM); what ignores that is killed 5 s later.
- \`POST /api/tasks/<taskId>/cancel\`: cancels one task of your job and
  returns it. A queued or pending task will not run; a running one is killed. The rest
  of the job goes on, and an open job still takes batches. Repeating it does
  no harm, and a finished task stays as it is: read \`state\` in the
  response. A task that had just exited, but whose result slaim had not read
  yet, is recorded as cancelled too. What a task wrote before it was
  cancelled stays on the worker. A job ends as cancelled if all its tasks
  were cancelled; otherwise the other tasks decide.

Poll at a calm pace (every 30 seconds or slower). slaim does not call you: look
for messages of its policy agent as section 7 says.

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
myself for two days" or "until Friday, do not run my jobs on marin-5 between
8 am and 10 pm", start a session with the policy agent. (What is about one
unfinished job you can also write in the job's session, section 7.)

    curl -X POST ${url}/api/sessions \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{"text": "I need marin-3 exclusively until Friday 18:00 UTC for benchmarking"}'

The text is the session's first message. The policy agent reads it and
decides which tasks go into which machine's queue, in what order, and when;
it may take tasks back from a queue, or cancel jobs. Say until
when a wish holds, if it ends; times are read in the cluster's time zone
unless you name another. They are not exact: the agent wakes itself at the
time, and tasks already in a machine's queue can still start there after it,
until the agent has changed that queue; a task that started runs to its end. \`GET /api/sessions/<id>\` shows \`status\` (open,
done, declined, lasting, ended, withdrawn), \`resolution\` (the agent's answer) and \`agentChanges\` (what it
changed, each with a reason). \`lasting\` means that what you asked for stays in force,
also for jobs you submit later, until \`endsAt\` or, if that is null, until
you take it back:

    curl -X POST -H "Authorization: Bearer $SLAIM_TOKEN" ${url}/api/sessions/<id>/withdraw

That also works for an open session, and takes effect at once. What the agent
had set because of the session it reviews in its next run: that may take a
while, or until the agent is on again. \`GET /api/sessions?user=<login>&status=lasting\` lists what is
in force. While the agent's model cannot be reached
(\`GET /api/agent/status\` says whether it is \`failing\`), sessions wait and are
answered later; do not start them again. If \`GET /api/info\` says
\`"agentEnabled": false\`, nobody will answer until the
agent is on. Put no secrets into a message: every user can read it.

The admins' word about the whole cluster is in the global note,
\`GET /api/note\`; the policy agent keeps to it in every run. An admin's agent
changes it with \`PUT /api/admin/note\` and a body such as
\`{"note": "Use m1 only at night", "expected": ""}\`, where \`expected\` is
exactly the note that it replaces, as \`GET /api/note\` gave it: an empty string
if there is none. Status 409 if the note is no longer that one (look at it
again), 400 without \`expected\`. A machine's note,
\`PUT /api/admin/machines/<name>/note\`, takes the same, with \`expected\` the
\`note\` that \`GET /api/machines\` gave. Both are stored as written: put no
secrets into them.

## 7. Talk with the policy agent

A session is a conversation with the policy agent: every job has one, its
\`sessionId\`, which its \`intent\` opens, and those you start yourself
(section 6) are standalone. Say more at any time, e.g. "this is urgent now" or
"let it wait until tonight":

    curl -X POST ${url}/api/sessions/<sessionId>/messages \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{"text": "this is urgent now"}'

Status 409 has two causes; the
\`error\` says which. Either the session's job is finished or the standalone session over: start a new
session. Or 20 messages there were sent with personal API tokens since the last
one from a login session: ask your user to go on on the website. A message in a standalone session
that was done or declined opens it again.

\`GET /api/sessions/<id>\` is one session: \`jobId\` and \`jobName\` (null for a standalone one),
\`text\` (a standalone session's first message, or the intent its job was
submitted with, empty if it had none: a later message never becomes it), \`status\` (null for a job's), \`messages\`
and \`awaitingReply\`. \`GET /api/sessions\` lists them, newest first, jobs' ones too; filters:
\`user=<login>\`, \`kind=standalone\` or \`kind=job\`, \`status=<status>\`, \`awaitingReply=true\`.

\`GET /api/messages\` lists messages, oldest first: \`id\`, \`sessionId\`,
\`author\` (null for slaim's policy agent), \`token\` (the name
of the API token it was sent with, if any), \`text\`, \`question\` and
\`at\`. Filters: \`session=<id>\`, \`user=<login>\` (all of that user's sessions),
\`after=<message id>\`.
With \`wait=<seconds>\`, up to 60, the answer comes as soon as there is a
matching message, or is an empty list when the time is up.

After you submit something, wait for the agent's messages in the background. This
prints every new message once, one per line, also what was said on the website,
and exits when the policy agent has written to your user:

    # SEEN: the id of the last message you have read, 0 at first.
    SEEN=\${SEEN:-0}
    while true; do
      NEW=$(curl -fsS -H "Authorization: Bearer $SLAIM_TOKEN" \\
        "${url}/api/messages?user=<login>&after=$SEEN&wait=60") || { sleep 30; continue; }
      SEEN=$(printf %s "$NEW" | jq "last.id // $SEEN")
      printf %s "$NEW" | jq -c '.[]'
      if printf %s "$NEW" | jq -e 'any(.[]; .author == null)' > /dev/null; then break; fi
    done

Handle what it printed, then start it again with \`SEEN\` set to the last id.

- \`question: true\` says that a message is a question, not that it is still
  open: someone may have replied on the website. Before you reply, get
  \`/api/sessions/<sessionId>\`. Reply only if its
  \`awaitingReply\` is true, and only to the latest question there. A reply to a
  settled question would open a finished session again.
- Answer an open question if you know the answer; if not, ask your user, and do
  not guess. The agent says what it does until then.
  \`GET /api/sessions?user=<login>&awaitingReply=true&limit=1000\` lists what waits
  for you, newest first; without \`limit\` (at most 10000) it returns up to 100.
- Other messages need no answer. Send no thanks or confirmations: each message
  costs a run of the agent.
- After 20 messages sent with personal API tokens since the last one written from
  a login session, i.e. on the website, a session takes no more from such
  tokens (status 409); the policy agent's messages do not count and do not reset
  it. Ask your user to go on at the address in the error.

## Other endpoints

- \`GET /api/machines\`: machines with OS, arch, labels, size and current use.
  \`note\` is what the admins say about the machine, e.g. when it may be used;
  \`queue\` is null or its pending \`tasks\`, the \`cores\` they declare and
  \`since\`, when the oldest of them was put there; \`draining\` means that it
  starts nothing more
- \`GET /api/tasks?state=running\`: tasks across all jobs, newest first
- \`GET /api/agent/runs?job=<jobId>\`: the policy agent's runs that were woken
  by an event about the job or changed something about it, newest first;
  also \`?session=<id>\` and \`?user=<login>\`.
  \`GET /api/agent/runs/<id>\`: one run in full, with what the agent was given,
  each step and every change. Any user can read them
- \`GET /api/cluster/summary\`: capacity and use, per-user use, and what
  needs attention; \`GET /api/cluster/history?hours=24\`: use every 5 minutes
- \`GET /api/machines/history?hours=24\`: each machine's use every 5 minutes, for
  one machine with \`&machine=<name>\`. \`at\` are the times; \`machines\` has by
  name \`usedCores\` and \`scheduledMemoryMb\` (held by slaim's tasks), \`load1\`
  and \`memoryInUseMb\` (measured on the whole machine), each a list in the order
  of the times, with null where there is no value
- \`GET /api/memory\`: declared and observed memory by job, program and
  declared memory. \`scheduledMb\` is what is booked now for such a task with
  arguments that have not succeeded before
- \`GET /api/agent/runs\`
- \`GET /api/tokens\`, \`DELETE /api/tokens/<id>\`
`;
}
