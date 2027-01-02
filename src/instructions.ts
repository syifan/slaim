/**
 * The instructions page: an llms.txt-style document that tells a user's
 * agent how to use this slaim server. Served as plain text at /llms.txt and
 * shown on the website.
 */
/**
 * The task of the documented upload-and-run example: slaim puts the binary
 * that matches the worker in its directory, and it runs that. The integration
 * tests run exactly this, so the documentation cannot drift from what works.
 */
export const INPUTS_EXAMPLE = { inputs: { sim: "bin/sim-{os}-{arch}" }, command: "./sim --size 64 > result.txt" };

/** How a task fetches one of its job's inputs itself, as documented; the integration tests run this too. */
export const PULL_EXAMPLE = `curl -fsS -H "Authorization: Bearer $SLAIM_JOB_TOKEN" -o in.txt "$SLAIM_URL/api/jobs/$SLAIM_JOB_ID/inputs/data/in.txt"`;

export function instructions(url: string): string {
  return `# Slaim

> Slaim is a job scheduler for a small cluster. You submit jobs (lists of
> shell commands) over a REST API; Slaim runs each command as a task on a
> worker machine (Linux or macOS) over SSH, or through Slurm on a cluster
> where your user has an account. This page tells you, an AI agent working for
> a team member, how to use it.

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
  basis leave it out rather than guess: Slaim then goes by how long the same
  program took before. It is used to decide how much work a machine's queue
  gets, and on a Slurm cluster for how long a task may run there (section 8).
  On other machines a wrong value never kills or limits a task.
- \`constraints\` is optional, e.g.
  \`"constraints": {"os": "linux", "arch": "x86_64", "labels": ["bigmem"]}\`:
  \`os\` is "linux" or "macos", \`arch\` is
  "x86_64" or "arm64", \`labels\` must all be present on the machine
  (see \`GET /api/machines\`). If the tasks need something else of a machine,
  e.g. Python 3.13, and no label there stands for it, say so in the intent.
- \`intent\` is free text for Slaim's policy agent, which decides when and
  where the job's tasks run: what matters for that, e.g. "urgent, paper
  deadline Friday", "do not use epyc-020 between 8 am and 10 pm" or "not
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
until the policy agent puts them in machines' queues: usually within some
minutes, but of a large job only some at a time, and the others later; see section 4. Without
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

Memory is not enforced but measured; only a Slurm cluster may enforce it
(section 8). What you declare is your best guess of the most a task uses; the
policy agent decides from it, and from what similar tasks were seen to use, how
much is booked for the task on its machine. So declare more for larger
configurations rather than one figure for all, and say in the intent what makes
a task larger. When a machine runs short of memory all the same, one
running task there is stopped and queued again: it starts over, in a new
directory. A declaration that is far too low or too high is shown on the
dashboard.

## 3. Input files

There is no shared file system. To run your own program, upload it (and any
data) to the head as job inputs, and name in \`inputs\` what each task needs.
Slaim puts these files in the task's directory before its command runs:

1. Submit the job with \`"hold": true\`, so that no task starts before the
   inputs are there; without it a job whose tasks have \`inputs\` is refused:

       curl -X POST ${url}/api/jobs \\
         -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
         -d @job.json

   with job.json:

       {
         "name": "cache sweep",
         "hold": true,
         "resources": {"cores": 1, "memoryMb": 2000},
         "inputs": ${JSON.stringify(INPUTS_EXAMPLE.inputs)},
         "tasks": [
           {"command": ${JSON.stringify(INPUTS_EXAMPLE.command)}}
         ]
       }

2. Upload the inputs, here one binary per kind of worker in the cluster:

       curl -X PUT --data-binary @build/sim-linux-x86_64 \\
         -H "Authorization: Bearer $SLAIM_TOKEN" \\
         ${url}/api/jobs/<id>/inputs/bin/sim-linux-x86_64

   \`GET /api/jobs/<id>/inputs\` lists what is uploaded.

3. Start the job; its tasks join the global queue:

       curl -X POST -H "Authorization: Bearer $SLAIM_TOKEN" ${url}/api/jobs/<id>/start

- \`inputs\` maps the name of a file in the task's directory, which may be in a
  subdirectory (\`"data/in.txt"\`), to its path among the job's uploads. In the
  path, \`{os}\` ("linux" or "macos") and \`{arch}\` ("x86_64" or "arm64")
  stand for those of the worker.
- The job's \`inputs\` apply to each of its tasks, also to those added later. A
  task can have its own, which are added to the job's, or for the same name
  replace it, e.g. \`{"command": "./sim in.txt", "inputs": {"in.txt": "data/7.txt"}}\`.
- A worker keeps the files it was sent, so one that many tasks and jobs need
  there is sent once. Each task gets a copy of its own, which is executable and
  which it may change.
- A task that is about to start fails without having run if one of its files was
  not uploaded: \`exitCode\` is null then, and \`errorLine\` names the path. Upload
  the files of an open job's next batch before you add the batch.

Every task runs with \`/bin/sh\` in its own directory on a worker, which is empty
but for its inputs, and has these environment variables:

- \`SLAIM_URL\`, \`SLAIM_JOB_ID\`, \`SLAIM_TASK_ID\`, \`SLAIM_TASK_INDEX\`
  (position in the job's task list, from 0)
- \`SLAIM_JOB_TOKEN\`: a token that can read this job's inputs, nothing else
- \`SLAIM_OS\` and \`SLAIM_ARCH\` of the worker, with the values that \`{os}\`
  and \`{arch}\` have

A task that can tell only while it runs which file it needs may fetch it itself:

    ${PULL_EXAMPLE}

It may also fetch files from anywhere else (git clone, any URL). Workers
have only standard tools: sh, curl, tar and the like. The nodes of a Slurm
cluster may have no access to the internet or to Slaim: name in \`inputs\` all
that a task needs if it may run there.

## 4. Watch a job

Scheduling has two levels. A task is first \`queued\`, in the global queue.
The policy agent moves tasks from there into machines' queues, where they
are \`pending\`, and may take them back. Each machine starts the tasks in
its queue in their order as they fit; a task that fits goes before one
ahead of it that does not fit yet. Then a task is \`running\`, and at last
\`succeeded\`, \`failed\` (non-zero exit, or an input file is missing) or
\`cancelled\`. A task counts as running from when its inputs are sent to the
machine; \`startedAt\` is null until its command has started. A running task
whose machine became unreachable, or ran short of memory, is queued again, for
a new attempt (\`GET /api/tasks/<taskId>/history\` tells what happened); failed
tasks are not retried (submit them again if you want). On a Slurm cluster this
differs in part: see section 8.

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
  and the last line of stderr, whatever the numbers, paths and random names in
  it; \`errorLine\` is that of one of them (those that did not run have
  \`exitCode\` null, and why in place of that line): the 20 largest groups,
  each with a \`key\`, and \`otherFailures\` counting the groups and failed
  tasks past those.
- \`GET /api/jobs/<id>/tasks?state=failed&limit=1000&offset=0\`: the tasks,
  with \`state\` as above and \`machine\`: for a pending task the machine in
  whose queue it waits, else where it runs or ran. A finished task has \`stderrTail\` (a text preview of the end of its stderr,
  decoded as UTF-8; null if stderr was empty or could not be read) and
  \`errorLine\` (the last line of that, or null; why, if it failed without having run).
  Of a task that succeeded the preview is up to 500 bytes. Of a failed one it
  is all of a stderr of up to 4096 bytes; of a longer one it is the last
  3072, and \`stderrHead\` has the first 1024. A failed one also has
  \`stdoutTail\` (up to the last 1024 bytes of its stdout), \`stderrBytes\`
  and \`stdoutBytes\` (how much it wrote in all) and \`failureKey\`. Those
  fields are null if it succeeded, and but for \`failureKey\` also if it
  failed before Slaim kept them: then the preview is up to 500 bytes.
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
  response. A task that had just exited, but whose result Slaim had not read
  yet, is recorded as cancelled too. What a task wrote before it was
  cancelled stays on the worker. A job ends as cancelled if all its tasks
  were cancelled; otherwise the other tasks decide.

Poll at a calm pace (every 30 seconds or slower). Slaim does not call you, unless your user has set
up a webhook: look for messages of its policy agent as section 7 says.

## 5. Fetch outputs

Outputs stay on the worker, in the task's directory. \`stdout\` and
\`stderr\` are captured there. The head reads files from the worker when you
ask; of the outputs it keeps only short text previews (section 4, \`stderrTail\`),
not an exact copy. Fetch what you need soon after the job finishes.

- \`GET /api/tasks/<taskId>/files\`: list of \`{path, size}\`
- \`GET /api/tasks/<taskId>/files/<path>\`: one file, e.g. \`.../files/stdout\`
- \`GET /api/tasks/<taskId>/archive\`: the whole directory as .tar.gz

This also works while the task is running.

## 6. Ask for something in plain language

For wishes that are not about one job, e.g. "I need machine epyc-020 to
myself for two days" or "until Friday, do not run my jobs on epyc-020 between
8 am and 10 pm", start a session with the policy agent. (What is about one
unfinished job you can also write in the job's session, section 7.)

    curl -X POST ${url}/api/sessions \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{"text": "I need epyc-020 exclusively until Friday 18:00 UTC for benchmarking"}'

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
\`author\` (null for Slaim's policy agent), \`token\` (the name
of the API token it was sent with, if any), \`text\`, \`question\`, \`needsAction\` and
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
- \`needsAction: true\` says that somebody has to do something that the policy agent
  cannot, e.g. install a program on a machine. Do it if it is yours to do, such as
  to change your job; else tell your user.
- Other messages need no answer. Send no thanks or confirmations: each message
  costs a run of the agent.
- After 20 messages sent with personal API tokens since the last one written from
  a login session, i.e. on the website, a session takes no more from such
  tokens (status 409); the policy agent's messages do not count and do not reset
  it. Ask your user to go on at the address in the error.

If your user has a service that Slaim can call, it can be told of every message and
of the end of each job instead: ${url}/notifications.md. Set that up, or mail, only if your
user asks for it.

## 8. Slurm clusters

A machine whose \`slurm\` in \`GET /api/machines\` is not null is one partition
of a Slurm cluster. Slaim runs your tasks there with \`sbatch\`, under your
user's own account on that cluster; without one, they run on the other machines
only. To connect it:

    # 1. See which clusters there are: each has the \`address\` of its login node.
    curl -H "Authorization: Bearer $SLAIM_TOKEN" ${url}/api/slurm

    # 2. Say what your user is called there. "account" is the Slurm account that jobs are charged to: leave it out if the cluster needs none.
    curl -X PUT ${url}/api/slurm/<address> \\
      -H "Authorization: Bearer $SLAIM_TOKEN" -H "Content-Type: application/json" \\
      -d '{"username": "<name there>", "account": "<Slurm account>"}'

    # 3. Add the "publicKey" of the answer, one line, to ~/.ssh/authorized_keys in that account. Then:
    curl -X POST -H "Authorization: Bearer $SLAIM_TOKEN" ${url}/api/slurm/<address>/check

Every answer lists the cluster's \`partitions\`: \`works\` says whether your
tasks can start on it, and \`error\` why not. Slaim logs in with a key that
belongs to your user alone; the private half stays on the head. It keeps the
tasks' files in that account, in the \`workDir\` of the machine: relative to the home
directory, or an absolute path in which \`{user}\` stands for your username there.
That must be on storage that the login node and the compute nodes share. Outside
of the home, the cluster may delete files after some time: fetch what you need before.
\`DELETE\` on the same address disconnects the account; it can neither be removed
nor changed while your tasks run there (status 409).

What is different there:

- Slaim hands a task to Slurm, where it may wait for a free node. It is
  \`running\` for Slaim, with \`waitsInSlurm\` true, until Slurm has started it;
  a job's \`waitingInSlurm\` counts such tasks. Until then \`slurmReason\` tells
  why it waits, in Slurm's words (e.g. \`Priority\`: others are ahead), and
  \`slurmStartsAt\` when Slurm expects to start it, both if Slurm says so;
  usually it is sooner. \`node\` then names the node.
- The policy agent may decide how long Slurm is asked to let a task run
  (\`askMinutes\` of the task). If it does not, Slaim asks for three times the
  task's \`estimateMinutes\`, or three times as long as the program took before,
  but for an hour at least; for the partition's \`maxMinutes\`, the most there
  is, if nothing is known. The less that is, the sooner Slurm may start the
  task, so a fair \`estimateMinutes\` helps. When the time is up, Slurm ends
  the task (\`time_limit\` in its history): it is queued again, starts over, and
  gets \`maxMinutes\` from then on unless the agent decides otherwise. A task
  whose \`estimateMinutes\` is above \`maxMinutes\` is not placed there.
- If the cluster enforces memory, Slurm also ends a task that uses more than is
  booked for it (\`memory_limit\`), also if its command ended with 0, as only
  one of its processes may have been killed. It is queued again and starts over.
- If Slaim could not reach the cluster for some minutes, and the cluster keeps
  no accounting, the reason may be lost: such a task is queued again as
  \`process_gone\`, or has ended with the exit code that was left behind, e.g.
  137 or 143, or 0 although a process was killed.
- If the login node cannot be reached, what was handed to Slurm goes on and
  still counts as running.
- What changes there is seen about once a minute.

## Other endpoints

- \`GET /api/machines\`: machines with OS, arch, labels, size and current use.
  \`note\` is what the admins say about the machine, e.g. when it may be used;
  \`queue\` is null or its pending \`tasks\`, the \`cores\` they declare and
  \`since\`, when the oldest of them was put there; \`draining\` means that it
  starts nothing more. Of a partition of a Slurm cluster, \`slurm\` has its
  \`size\`: nodes, \`freeCores\`, when Slurm expects to start a small new task
  that asks for an hour (\`hourStartsAt\`) or for the longest time
  (\`longestStartsAt\`; usually it is sooner), the largest nodes (a task must fit
  one of them) and \`maxMinutes\`, the longest a task may run (null: no limit)
- \`GET /api/tasks?state=running\`: tasks across all jobs, newest first
- \`GET /api/tasks/<taskId>/history\`: each change of the task's state, oldest
  first: \`at\`, the \`state\` it entered, the \`reason\` (submitted, enqueued,
  dequeued, machine_removed, too_large, access_lost, started, handed_to_slurm,
  start_not_sent, start_failed, low_memory, machine_lost, process_gone,
  time_limit, memory_limit, exited, input_missing, cancelled), \`machine\`,
  \`attempt\`, and what was known then of its memory and the machine's. On a
  Slurm cluster a task is first \`handed_to_slurm\`, with \`askedMinutes\`, the
  time asked for (null: no limit), and \`started\` once Slurm has started it,
  with \`waitedMs\` and \`expectedWaitMs\`, how long it waited there and how long
  that was expected to take
- \`GET /api/agent/runs?job=<jobId>\`: the policy agent's runs that were woken
  by an event about the job or changed something about it, newest first;
  also \`?session=<id>\` and \`?user=<login>\`.
  \`GET /api/agent/runs/<id>\`: one run in full, with what the agent was given,
  each step and every change. Any user can read them
- \`GET /api/cluster/summary\`: capacity and use, per-user use, and what
  needs attention; \`GET /api/cluster/history?hours=24\`: use every 5 minutes
- \`GET /api/machines/history?hours=24\`: each machine's use every 5 minutes, for
  one machine with \`&machine=<name>\`. \`at\` are the times; \`machines\` has by
  name \`usedCores\` and \`scheduledMemoryMb\` (held by Slaim's tasks), \`load1\`
  and \`memoryInUseMb\` (measured on the whole machine), each a list in the order
  of the times, with null where there is no value; for a Slurm partition also
  \`partition\`, with \`waitingCores\` (of tasks that wait in Slurm) and
  \`takenCores\` (of the whole partition, by anybody)
- \`GET /api/memory\`: declared and observed memory by job, program and
  declared memory. \`scheduledMb\` is the most that is booked now for one of
  these tasks, null if none runs or is in a machine's queue
- \`GET /api/sources\`: your user's task sources, i.e. services from which Slaim
  fetches work by itself; \`errors\` says which of its calls fail and why.
  ${url}/task-sources.md tells how to write such a service. To add one, use the
  Account page or \`POST /api/sources\` with \`name\`, \`url\` and \`token\`, but only
  if your user asks for that: whoever can put work into it runs programs as your user
- \`GET /api/agent/runs\`
- \`GET /api/tokens\`, \`DELETE /api/tokens/<id>\`
`;
}
