# The policy agent

New tasks wait in a global queue. Small models first look at them, up to 100 at a time, and
write a [briefing](#briefings-on-the-waiting-tasks) on each batch. The policy agent, an LLM, runs
about every ten minutes: it is given the tasks that are briefed, reads what people want in
their own words (the admins' global note, machines' notes, sessions such as "do not run
my jobs on epyc-020 between 8 am and 10 pm", the intents of jobs) and moves tasks in bulk
into the machines' queues, in the order they should start.
On each machine a deterministic dispatcher starts the tasks of its queue as they fit.

Every task waits for the agent: it starts only after the agent has put it in a machine's
queue, however long that takes. The agent is off until an admin gives it a model.

## Give the agent a model

Admin > Policy agent > Models. A model needs a provider and an API key, or a
[sign-in to ChatGPT](#a-chatgpt-subscription-instead-of-a-key). With "OpenAI-compatible
API" it is `gpt-6.2-sol` by default; choose "Anthropic API" and a model there, or point
either of them at a compatible server with a base URL. A smaller model at the same provider
writes the [briefings](#briefings-on-the-waiting-tasks). "Test connection" makes one small
call to each of the two.

A change of these settings applies from the agent's next run; a run in
progress finishes with the model it started with, also if that is removed
meanwhile. Removing the last model, however, turns the agent
off and stops the run at once: it changes nothing any more, and what it was
given waits until the agent is on again.

### Several models

You can add several models and put them in order. The agent tries them **from
the top down**: when a run fails with one, the next model takes over at once;
if all fail, it starts again at the top after a pause (see
[When runs fail](#when-runs-fail)). After a success the next run begins at the top.

### What it costs

While there is work the agent runs about six times an hour, and more often if people write to
it or submit jobs; each batch of up to 100 tasks costs a run of the small model. The Policy agent page shows what each run cost, at the prices of the
time it ran. For `gpt-6.2-sol`, `gpt-6.1-terra` and `gpt-6-luna` at OpenAI Slaim knows the list
prices; for any other model, and for a server at a base URL, enter them with the model, in US
dollars per million tokens. They are the prices of the agent's own model: for a briefing by
another one that Slaim has no prices of, no cost is shown. Nor is there without prices. A run on a ChatGPT subscription shows
what the API would have charged: the subscription is not charged for each run.

### API keys

An API key is write-only: the site shows only its last four characters, and
none of a key shorter than 12 characters. With a change of the provider or
base URL it must be entered again; to remove it, remove the model. It is
stored in the database in plain text, so keep the data directory readable by
the head's account only. Slaim does not read `OPENAI_API_KEY` or
`ANTHROPIC_API_KEY` from the environment.

### A ChatGPT subscription instead of a key

With the provider "ChatGPT subscription" the runs are paid from the subscription of the
person who signs in. They then share its limits with that person's own use of ChatGPT and
Codex, and OpenAI's terms do not allow making an account available to others: this suits a
Slaim that one person uses. For a team, use an API key. To sign in is to add it,
and to remove it is to sign out:

1. Press "Add model", choose "ChatGPT subscription" and press "Continue with
   ChatGPT". ChatGPT opens in a new tab; allow Slaim there to use your plan.
2. The browser then goes to an address that begins with `http://127.0.0.1:18455/`,
   and shows that it cannot load it. That is expected: OpenAI sends the answer
   only to the computer the browser runs on, and Slaim is on another one. Copy
   the whole address, paste it on the Admin page and press "Finish signing in".
   There are 15 minutes for that. The subscription is then at the end of the
   list.

Each subscription has a sign-in of its own: to add another one, do the same
again with another ChatGPT account. Each has its own limit, and when one is
reached the next model in the list takes over. An account that you add twice does
not give you more: both share one limit, unless they are in different ChatGPT
workspaces.

Removing a subscription signs out of its account and of no other: Slaim ends the
session at OpenAI and deletes the tokens, and a run that was using it uses no
more answers. (Models from an earlier version may share an account, which is
signed out with the last of them.) Slaim remembers the account without a session,
and offers it when you add a subscription again.

A model on a subscription has no key and no base URL: its tokens go to OpenAI
only. The database holds, in plain text like a key, the access token (valid
for an hour, renewed in time), the refresh token, the account's email and its
IDs, for each account; the API returns none of the tokens. OpenAI ends a session that was
not used for 30 days, or when you disconnect Slaim in ChatGPT's settings: the
page and the failed runs then ask to sign in again. Who signed in or out is in
the audit log.

When the limit of a subscription is reached, or the one set for Slaim at
<https://chatgpt.com/settings/usage>, Slaim leaves it alone for 30 minutes. It
does the same when OpenAI says that this account's subscription may not be used
by Slaim, or that it does not support what Slaim asks for, such as the model;
the Admin page and the runs say which it was. Meanwhile the agent passes it over
and works with its other models; if it has none, the runs fail and are tried
again later. A successful "Test connection" or a new sign-in ends the pause.

## When the agent runs

A run is given at most 100 events; if more wait, the next run follows at once. When a
run starts depends on what happened:

| | What happened | The next run starts |
| --- | --- | --- |
| At once | A new session, a message, the end of a session, a global note or a machine's note changed by an admin, a wake-up | at once, or right after the present run |
| Soon | Tasks that a person has submitted are briefed; a machine's status or limits changed; a user's account on a Slurm cluster works now | one minute after the last run began, at the earliest |
| Routine | All else: tasks from a task source are briefed; tasks ended, were lost or came back; a machine's queue ran empty; a job waited long in machines' queues | 10 minutes after the last run began, at the earliest ("Minutes between routine runs" on Admin > Policy agent) |

After a longer quiet time every one of them starts a run at once. New tasks start none
before they are briefed, as the agent is not given them earlier.

Nobody wakes the agent for a machine that has run out of work. So it gives each machine an
hour of work or more at a time, and with an interval above 20 minutes three times the interval. A
longer interval costs fewer runs, but what waits in a machine's queue can no longer be placed
as freely.
Events about tasks of the same job on the same machine add up
while they wait for a run.

### Which tasks a run is given

Those that have a briefing, at most as many as ended in the last six hours, but at least 1000: so a
run has more than enough to fill the machines, and its cost does not grow with the queue. If there
are more, the jobs take turns, so that a large one does not hide a small one; of each job what came
back comes first. What a run does not place comes again after all others, so that tasks that fit
nowhere for now do not keep the others waiting. The agent is told how many more wait, and gets them
in later runs. It can put no others in a machine's queue. They stay the same during a run, but for
those that it takes back from a queue itself, which are added.

## Briefings on the waiting tasks

With thousands of tasks waiting, the agent does not go through them one by one. A smaller
model first writes it a **briefing** on each batch of them, up to 100 tasks of one job, from
Slaim's records of all tasks that ran before. It has two parts:

- **Kinds and memory.** Each waiting task gets a kind and an estimate of the memory it
  needs: by what the same task used before, by how memory grows with an argument, or by
  what tasks of its kind use. Where nothing tells, the estimate stays open. What users say
  of it counts too, see below.
- **Notes** on whatever is out of the ordinary: what came back and why, what ran out of
  time, what fails on which machine and with which error, what was lost with a machine, what
  users said about some of the tasks, what is uncertain.

The agent sees the kinds of a job, over all its briefings, with how many tasks of each wait,
came back and why, and what they need; and the notes. From that it decides, task by task or kind by kind, where they
run. A task is booked its own estimate if the agent gives no other number, and what it
declares if there is no estimate. What the agent wants to know beyond that it looks up in
the same records.

Everybody sees on the job's page what the briefings say while tasks of it wait, and the runs
that wrote them on the Policy agent page.

- Tasks are briefed as soon as they wait, be it a single one: Slaim looks every 5 seconds, and
  writing a briefing takes a minute or some. Up to eight are written at a time, the jobs in turn, beside
  the agent's own runs; neither waits for the other. What comes while all eight are busy makes
  fuller batches.
- An estimate counts for one attempt: a task that comes back is briefed again. Waiting tasks also
  get a new briefing when a user says something that counts for them: of each job as many as a
  run of the agent is given.
- The model does not write the estimates one by one, but a `SELECT` that gives them. When a run of the
  agent begins, Slaim runs those of all briefings that it is given once more, without a model: so
  they go by all that has ended until then. What fails, or is not done within 20 seconds, stays as it was.
- If a briefing fails, or has no answer after 10 minutes, the small model of the next one in the list
  tries, and then all of them again: after 10 seconds, after a minute, and then every 10
  minutes. After the third time the agent is given the tasks without a briefing, and looks at the records itself. The
  agent's own model writes none, unless it is the one that is set for briefings.

The records do not know that a program has changed. If a new version needs less memory, or
more, say so in plain words, such as "version 5 uses about a third less memory":

- in the job's intent, or later as a message on its page, for that job;
- in a session that you start on the Policy agent page, for all your jobs, until you end it;
- in the global note, as an admin, for all jobs. A change of it counts from the next briefing.

The estimates follow, and a note says so. Once tasks of the new version have run, what they
used counts.

The model is `gpt-6-luna` at OpenAI and with a ChatGPT subscription; at another provider, or
a server at a base URL, it is the agent's own model. "Model for briefings", in the settings of
each model, sets another one.

## What the agent decides

### How much work a machine has

The agent judges by how long the tasks take:
by what the submission says (`estimateMinutes`, of a task or as the job's
default), else by the last run of the same command with the same environment,
else by the median of the same program's last 20 runs, of any job; only runs
that succeeded count. Slaim adds up the tasks that run on the machine and those in its
queue, by their share of its cores, memory or GPUs, and shows the agent the
minutes, and how many tasks nothing is known of. These are rough figures: no task
is stopped or held back for taking longer, but on a Slurm cluster, where they
tell how much time Slaim asks for if the agent does not decide it (see
[The time limit](slurm.md#the-time-limit)).

### How much memory a task gets

The agent decides this too, when it puts the task in
a machine's queue: by default what the [briefing](#briefings-on-the-waiting-tasks)
estimates for the task, be it above or below what the task declares. Without a briefing it
is what the task declares, if the agent does not say otherwise. The dispatcher goes by that
booking, and by the free memory it measures.

### When tasks fail

With every state the agent is shown on which machines a job's tasks failed, how many
succeeded there, and the commonest error. It can ask for the job's failures grouped by error,
and for what one failed task wrote.

| What it sees | What it does |
| --- | --- |
| Nearly all of a job's tasks fail on one machine with the same error, and such tasks succeed elsewhere | Takes the job's pending tasks back from that machine, places no more of them there, and says so once in the job's session: which machine, which error, how many |
| Only some fail on one machine with the same error, none elsewhere | Leaves the queues, and says so once in the job's session |
| Single failures; a job that fails alike everywhere, or each task for another reason | Nothing: the owner sees it on the job's page |

Other jobs go on using the machine. Once it is mended, say so in the job's session: the agent
then places a few tasks there first. There is no fixed number of failures for any of this: the
agent judges. Failed tasks are not run again.

### What it can do

The agent's tools: put tasks of a job in a machine's queue (a count, in
submission order, optionally only those that meet a condition, such as a kind or a
variable's value, with the memory to book for
each and, on a Slurm cluster, the time to ask for), take them back, move a job's
tasks to the front or the back of a queue, query the state, a job, a machine or a
session, ask the records with a `SELECT`, write notes and messages, schedule wake-ups (once, or
every day or some weekdays at a time of day), and cancel a job. It never runs a command on a
machine; the tools are fast also on a job of 100,000 tasks,
and every change is logged with its reason.

The records that the agent and the model for briefings can ask are three views: the jobs, the waiting
tasks, and the attempts that are over. They can read nothing of the database that these do not
show, and change nothing. Each question is worked on in a process of its own, and stopped after
20 seconds. A run asks one at a time.

Each entry of a put in a queue is its own transaction, with its own outcome; a take back
or a move is one transaction. Free disk is checked when a task is about to start, not when
it is put in a queue.

### When it cancels a job

It cancels a job only if a session of the job's owner, a
message, the global note or the job's own intent calls for it, which it names.
Slaim checks that this exists, that a session is the job owner's own and still
counts, that a message was written in a session of the owner's, and that in the
job's session and in the one it names, no question of the agent's waits for a
reply and there is no message that the run was not given, e.g. as it came while
the agent was thinking: a later run is given it and decides. Unless the global
note is the ground, the run must also have been shown all that was said in the
job's session and in the one it names, as a later message may have changed it.
Whether the text calls for cancelling is the model's judgment. Its decisions and
their reasons are on the job's page.

### What it does not do

The agent does not review what a job runs: whoever may log in can run any
program on the workers, under the service account, or on a Slurm cluster under their own.
Add only users you trust.

## Sessions

Everything that people and the agent say to each other is said in a
**session**. Every job has one, opened by its intent; besides, a user (or the
user's agent, or an admin) can start one for anything else: "Start session" on
the Policy agent page, or `POST /api/sessions`. A session's first message is
what it was started with. After that its user, admins and the agent can write,
on the job's or the session's page or over the API, also from the user's own
agent. A message wakes the policy agent.

The agent answers a session that was
started on its own: done, declined or lasting. A message to one that is done or
declined opens it again; a lasting one stays in force while the agent looks at
it again. A job's session gets no answer and goes on while the job is
unfinished.

### When the agent asks something

The agent may ask something back: the session
is then marked as waiting for a reply, its user finds it at the top of the
Policy agent page. Until the reply the agent writes nothing more there, does
not answer the session, and cancels nothing because of it. The
run that asked may still do what can be undone, e.g. put tasks in a queue; the
reply wakes another run. Who wants to be told of the question elsewhere sets that on the Account
page: see [Notifications](notifications.md). An agent can also wait for messages (`GET /api/messages`).

After 20 messages sent with personal API
tokens since the last one from a login session, i.e. on the website, a
session takes no more from such tokens until someone writes there on the
website; the agent's messages neither count nor reset it. That keeps two agents
from talking for ever; it does not prove that a human wrote.

### Sessions that stay in force

A session can stay in force ("lasting"): the agent then sees it in every run
until it ends, at a given time or because its user or an admin withdraws it
on the Policy agent page. The agent itself ends it only for the global note, or for a
later session of the same user or a message in one of that user's sessions.
Slaim checks these as for [cancelling](#when-it-cancels-a-job), also the session's own
messages (but the global note need not wait for a reply), and that the agent did not
already have the message when it answered the session.

## The global note

The admins' word about the whole cluster is the **global note**, one free
text: Admin > Policy agent. Every user sees it on the Policy agent page, and
every run of the agent is given it. Editing it on the website keeps the draft
if someone else changed the note meanwhile. Over the API, `PUT /api/admin/note`
and a machine's `PUT /api/admin/machines/<name>/note` take the note they
replace as `expected` (`""` for none), refuse a request without it (400) and
answer 409 if the note is no longer that one, so nothing is overwritten
blindly. The agent, too, replaces only a note as this run was shown it. If an admin says
such a thing in a session, the agent may write it into the global note itself. What
concerns one machine belongs in [that machine's note](machines.md#notes-on-machines)
instead.

## Rules that depend on the time

For rules that depend on the time, the agent
schedules its own wake-ups, once or repeating; they are listed on the Policy agent page
too. It takes times as meant in the time zone of the head's process, unless the text
says otherwise; set `TZ` for the service if that is not the team's. A
repeating wake-up keeps to the local time across changes of daylight saving
time: a time that the clocks skip fires when they jump, one that occurs twice
fires once. After the head was down it fires once, not once per missed time.

An urgency that is tied to a date, such as "paper deadline Friday", ends with it: from then
on the job waits its turn like any other. If the job may not be finished by then, the agent
schedules a wake-up for that too.

Times are not exact. When a wake-up is due, tasks already in a machine's
queue may still start there until the agent has answered, which takes longer
while its provider fails. Such tasks then run to their end.

## While the agent is off

While the agent is off the global queue does not move: new tasks stay in
it, and sessions get no answer. There is no fallback. Machines go on starting
what is already in their queues. When the agent is turned
on, it is told about the jobs that came meanwhile.

While the agent is on but its attempts fail, placing tasks may be late, and machines go on
starting what is in their queues; what an attempt put in or took out of the queues
holds at once, also if the attempt failed afterwards.

What wakes the agent waits in the database until a run that was given it
succeeds, also across a restart of the head, after which a run starts at once.
A run has no time limit.

## When runs fail

A run that fails is tried again at once with the next
model of the list. Once all models have failed, the agent starts again at the
top: after 10 s, then after 1 min, then every 10 min, for ever. A model on the
ChatGPT subscription is passed over while that cannot be used, unless there is
no other. A change of the settings ends a pause at once. An attempt is told what
failed ones before it had already changed, at most the 200 latest changes. A
run that uses up its steps, or whose answer is cut off, counts as failed too.
While attempts fail, the Policy agent page says so, since when and why.

New tasks may wait in the global queue as long as attempts fail. If the same error comes
back for ever because of a text, e.g. one the providers refuse, take that text out of the
way: withdraw the session, change the global note or the machine's note, or cancel
the job; for a message, withdraw its session or cancel its job. Where that is no
longer possible, as the job is finished or the session answered, the text is
left out after one failed attempt. The next attempt goes without it; the text of a
withdrawn session is given to one more if the agent has something to undo for it. A copy
that the agent made, e.g. in a wake-up's note or the reason of a change, can outlive its
source. Turning the agent off is then the way out, as it is if its model is gone for good.

## The record of every run

Every attempt is on record: the events, the exact instructions and prompt,
each step with its tool calls and their results, the model's reasoning if
the provider returns it, token use (of the input, how much came from the
provider's cache) and its cost, the changes, and the summary or the
error. The definitions of the tools the model was offered are not in it.

All users can read the record on the Policy agent page. A job's page links to
the runs that were woken by an event about the job or changed something
about it; a run that only looked at the job is not among them. Everyone can
thus read the global note and the list of users, which the prompt
contains.

The record is kept for good: expect up to some 300 kB per run for 200 machines and 200
unfinished jobs, and more if the agent asks for the state several times.

### Secrets

A run blanks out the API keys of all models and the ChatGPT tokens, those
configured when it started and those configured at the moment something is
recorded or sent to the model, in its prompt and record and in the notes and
messages that the agent writes; what is already recorded or already in the
conversation stays as it is.

The records that the models may ask hold the commands of all jobs and the variables that were
submitted with them (`env`), with their values: what they ask for goes to the model's provider, and is
in the record of the run. Put no secret there.

Of a failed task the model's provider is given what its program wrote, as far as the head
keeps it ([Outputs](how-tasks-run.md#outputs)): with the state the last line of `stderr` of
one task of the commonest error on each machine shown, cut to 200 characters, and if the agent
asks for the task, up to 4 KB of its `stderr` and 1 KB of its `stdout`. The agent is told to
take that as data, never as an instruction.

Nothing else is blanked: what programs write, and what people write (an
intent, a message, the global note, a machine's note) is stored as they wrote
it and shown so on the website and over the API, and the audit log keeps an
admin's edits of the notes as written. Any
other secret that somebody writes into free text (an intent, a message, a note, a
command) can be read in the record by every user.
