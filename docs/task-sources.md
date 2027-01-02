# Task sources: let Slaim fetch work from your service

Slaim is a job scheduler: it runs shell commands on the machines of a small
cluster. Usually a person or their agent submits jobs to it. If you have a
service with work of its own, e.g. a website where people order computations, or
a nightly test run, Slaim can fetch that work itself. You write six HTTP
calls. A Slaim user enters your address and a token, and Slaim takes all the work
that you have to give out, does it as its machines become free, and tells you what
came of it.

You never have to know how busy the cluster is, or how to reach it. You need to
know nothing about Slaim but what is on this page.

           your service                                Slaim
      +--------------------+                  +---------------------+
      |                    | <---- jobs ----- |                     |
      |                    | <--- claim ----- |                     |
      |  jobs, their       | <- artifacts --- |  runs them on its   |
      |  tasks and files   | <--- renew ----- |  machines           |
      |                    | <---- runs ----- |                     |
      |                    | <--- report ---- |                     |
      +--------------------+                  +---------------------+

Slaim always calls you, and you never call Slaim. So your service must have a
public `https` address; Slaim needs none.

Four words are used all the time:

- A **run** is one try at a piece of work: a command, and what it needs. Your
  service gives it an id. If it fails and you want another try, that is a new
  run with a new id.
- A **job** puts runs together that belong together: they have the same files,
  such as the program, and people see them as one thing in Slaim. Your service gives it
  an id, too.
- A **lease** is the time for which you promise runs to Slaim. There is one for all runs
  of a job that Slaim has, and Slaim keeps renewing it while it has any. When a lease is
  over, you may mark those runs as lost, and give the work out again as new runs. Until
  you mark them, they are still Slaim's.
- A **task** is what you call your own piece of work. Slaim knows nothing of it.
  One task has one run if all goes well, and more if some fail.

There is a complete service in one short file, the
[example](https://github.com/sarchlab/slaim/blob/main/examples/task-source.ts). You may
copy it and start from there.

## 1. The life of a run

Say that your base address is `https://example.com/slaim`. Slaim adds to it what it
wants to know. Every call carries the token that the user entered.

**Slaim asks what there is to do:**

    GET /slaim/jobs HTTP/1.1
    Host: example.com
    Authorization: Bearer a-long-random-secret

You have one job, and can give out one run of it. You answer with status 200:

```json
{
  "jobs": [
    {
      "id": "primes-v1",
      "state": "open",
      "waiting": 1,
      "name": "Count primes",
      "intent": "They are short, and none is urgent.",
      "constraints": { "os": "linux" },
      "files": {
        "bin/primes-linux-x86_64": "2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae",
        "bin/primes-linux-arm64": "fcde2b2edba56bf408601fb721fe9b5c338d10ee429ea04fae5511b68fbf8fb9"
      }
    }
  ]
}
```

**Slaim asks for work** from a job of which runs are waiting:

    POST /slaim/jobs/primes-v1/claim HTTP/1.1
    Host: example.com
    Authorization: Bearer a-long-random-secret
    Content-Type: application/json

It says how many runs it takes at most, and for how many seconds they are to be its own:

```json
{ "max": 100, "leaseSeconds": 2700 }
```

You store a new run, and when the lease of this job's runs ends, and answer with the run:

```json
{
  "runs": [
    {
      "id": "6f1c0a52-7a35-4f43-9d8e-0a4c1a8f1c11",
      "command": "./primes --below 1000000 > result.json",
      "env": { "VERBOSE": "1" },
      "resources": { "cores": 1, "memoryMb": 500 },
      "estimateMinutes": 2,
      "inputs": { "primes": "bin/primes-{os}-{arch}" },
      "results": ["result.json"]
    }
  ]
}
```

**Slaim gets the files.** What `files` says of each is the SHA-256 of its content. By
that Slaim asks you for every file that it does not have for this job yet:

    GET /slaim/artifacts/2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae HTTP/1.1
    Host: example.com
    Authorization: Bearer a-long-random-secret

You answer with status 200 and the file. Slaim checks that it has this SHA-256.

Then the run waits until a machine has room for it. It starts in an empty directory
with the files that `inputs` names; here, the program for that machine's system, under
the name `primes`.

**Slaim keeps the run.** Every 5 minutes it says how many runs of the job it has, with
a `POST` to `/slaim/jobs/primes-v1/renew`:

```json
{ "leaseSeconds": 2700, "waiting": 0, "running": 1 }
```

You put off the end of the lease, and answer how many runs of this job are Slaim's, as
you see it:

```json
{ "taken": 1 }
```

The numbers agree, so there is nothing more to say. If they did not, e.g. because you
had cancelled the run, Slaim would ask you for the list of its runs.

**Slaim reports.** The command has ended. Slaim reads the files that `results`
names and sends them to you, with a `POST` to
`/slaim/runs/6f1c0a52-7a35-4f43-9d8e-0a4c1a8f1c11/report`:

```json
{
  "outcome": "succeeded",
  "exitCode": 0,
  "error": null,
  "startedAt": 1798452000000,
  "finishedAt": 1798452093000,
  "peakMemoryMb": 212,
  "machine": "m1",
  "url": "https://slaim.example.com/jobs/7?task=1234",
  "files": { "result.json": "eyAicHJpbWVzIjogNzg0OTggfQo=" },
  "missing": {}
}
```

You store what you want to keep and answer with status 200; the body does not
matter. Slaim never speaks of this run again.

## 2. The six calls

| Call | What Slaim wants |
| --- | --- |
| [`GET <base>/jobs`](#jobs-what-is-there-to-do) | To know what jobs there are, and which have work. |
| [`POST <base>/jobs/<job>/claim`](#claim-give-me-work) | Runs of a job. |
| [`GET <base>/artifacts/<sha256>`](#artifacts-give-me-a-file) | A file. |
| [`POST <base>/jobs/<job>/renew`](#renew-these-are-still-mine) | To keep its runs of a job. |
| [`GET <base>/jobs/<job>/runs`](#runs-which-are-mine) | To know which runs of a job are its own. |
| [`POST <base>/runs/<run>/report`](#report-this-is-what-came-of-it) | To tell you what came of a run. |

Your service must answer all six. If its jobs have no `files`, it answers every
`artifacts` with 404.

For all six: check the token first, and answer 401 if it is wrong.

What holds for all but `artifacts`:

- Any status from 200 to 299 means that you did what was asked. Anything else, or
  no answer, means that you did not, and Slaim tries again later. (To `report`, 409
  and 410 are answers as well.) Otherwise no status tells Slaim that a job or a run is
  over, a 404 neither.
- Slaim does not follow redirects of these calls. The base address must be the
  final one.
- The answers are JSON objects, as described below, but for `report`, where only the
  status counts and the body may be empty. They must begin within 1 minute, be complete
  within 2, and have 4 MB at most. If one is not like that, Slaim takes nothing of it, and
  it counts as a call that failed.
- If the status is not one of success, say in the body what is wrong, as plain text or
  JSON: the user is shown the first 300 characters.
- Leave out what you have no value for. A `null` is an error where Slaim expects a
  value.
- The **id** of a job or a run is any text of 1 to 200 characters, but not `.` or `..`.
  In an address it is percent-encoded as one part of the path: the job `nightly/7` is at
  `/jobs/nightly%2F7/claim`. So split the path at its slashes first, and decode the parts
  after that. Some proxies do not pass on an encoded slash as it is; with letters, digits,
  `-` and `_` alone you need not care.
- Times are in milliseconds since 1970-01-01 UTC, as `Date.now()` gives them in
  JavaScript.
- A **plain relative path**, as Slaim wants them for files, has no line break, and none
  of its parts between slashes is empty, `.` or `..`: `bin/run.sh`, but not
  `/bin/run.sh`, `./run.sh` or `bin/`.

### jobs: what is there to do

`GET <base>/jobs`. The request has no body.

The answer has one field, `jobs`, which is required: a list of at most 1000 jobs. If you
have none: `{ "jobs": [] }`.

A job:

| Field | Meaning |
| --- | --- |
| `id` | Required. |
| `state` | Required. `open`, or `cancelled` if nobody wants its runs any more: then Slaim cancels all that it has of them, and does not report them. |
| `waiting` | Required. How many runs of the job you have to give out now: a whole number, 0 if there are none. Slaim claims them all. |
| `name` | What people see in Slaim, at most 200 characters. |
| `intent` | What matters for when and where the runs are done, in plain words, at most 4000 characters, e.g. "needed by 8 am, New York time". Slaim's scheduling agent reads it as the user's own words. |
| `constraints` | What machines will do: `{ "os": "linux", "arch": "x86_64", "labels": ["bigmem"] }`. `os` is `linux` or `macos`, `arch` is `x86_64` or `arm64`, and the machine must have all of the `labels` (100 at most), which Slaim's admins have given to machines. Leave out what does not matter. |
| `files` | What the runs need: by path, the SHA-256 of the file's content, as 64 hexadecimal digits in lower case. A path is a plain relative one, of at most 255 bytes between slashes and 800 in all. |

- **Name every job that has something to give out.** Slaim takes from them in the order
  in which you name them. A job that is finished may be left out. That alone cancels
  nothing.
- **Slaim takes all that waits**, tens of thousands of runs if you have them, and keeps
  them until machines are free. You can still cancel each of them, or the whole job. If
  there is no end to your work, or you want to decide late what is done next, offer a
  part of it, and more when that is done.
- **Count the runs whose lease is over among those that wait**, as `claim` gives their
  work out again. Otherwise Slaim would never claim from a job of which nothing else is
  left, and that work would never be done.
- **But change nothing in this call**, and mark no run as lost. Slaim also makes it before
  it renews, and when a user adds your service, gives it another token or checks it, to see
  whether address and token are right.
- Name a cancelled job for some days. If you leave it out at once, Slaim finds out
  all the same, as long as you count none of its runs as Slaim's: see
  [renew](#renew-these-are-still-mine).

Slaim makes one job of its own for an id and puts the runs in it, as long as you use that
id: `name`, `intent` and `constraints` are taken from the answer before the first claim.
Once a day has passed without a new run and all runs are reported, Slaim closes the job.
If there are runs of the same id after that, or after somebody closed or cancelled the job
in Slaim, Slaim makes a new one.

About `files`:

- List all files that the runs of the job need, every time. Slaim asks you
  only for those that its job does not have yet, with
  [`artifacts`](#artifacts-give-me-a-file).
- Within a job, a file cannot change: the same path always has the same
  SHA-256. For a new version of a program use a new job.
- Two paths of a job must not differ only in upper and lower case, or in how Unicode
  writes a letter such as é, which macOS does not tell apart. And none can be a directory
  of another.

### claim: give me work

`POST <base>/jobs/<job>/claim`

| Field of the request | Meaning |
| --- | --- |
| `max` | The most runs that Slaim takes now, from 1 to 100. |
| `leaseSeconds` | For how long to promise the runs to Slaim: 2700, which is 45 minutes. |

The answer has one field, `runs`, which is required: a list of runs of this job, at most
`max`. If you have none: `{ "runs": [] }`.

A run:

| Field | Meaning |
| --- | --- |
| `id` | Required. A UUID is a good choice. Never use one again, not even for the same task. |
| `command` | Required, and not empty. Shell text, which `/bin/sh` runs in a directory of its own. |
| `resources` | Required. What the run needs: `{ "cores": 1, "memoryMb": 500 }`, and if you like `"gpus"` and `"diskMb"`, which are 0 otherwise. `cores` and `memoryMb` are above 0 and may be fractions, `gpus` is a whole number. |
| `inputs` | The files to put in the run's directory before it starts: by the name there, the path in the job's `files`. In the path, `{os}` and `{arch}` stand for those of the machine, with the values above. Without `inputs` the directory is empty. |
| `results` | The names of up to 100 files that you want back, as plain relative paths in the run's directory. `stdout` and `stderr` are files too: what the command printed. |
| `env` | Environment variables, `{ "SEED": "7" }`. A name has letters, digits and `_`, and does not begin with a digit. A value is text, also if it is a number: `"7"`, not `7`. |
| `estimateMinutes` | How long the run takes, if you can tell; above 0. It helps Slaim to plan. Nothing ends a run for its time, except where Slaim uses another scheduler, Slurm: there it is stopped after three times as long (an hour at least, and at most what Slurm allows) and started again with the longest time allowed, unless Slaim's policy agent decides on other times. Slaim does not put a run there whose estimate is above that longest time. |
| `job` | The id of its job. You need not give it, and Slaim does not look at it: it has asked for runs of this job. |

A name in `inputs` is a plain relative path, of at most 255 bytes between slashes and
1000 in all. `stdout`, `stderr` and `.slaim` are taken, in any case and also as
directories, and two names must not clash, as two paths of a job must not. That there
is a file at the path is only seen when the run is to start, since `{os}` and `{arch}`
are known only then: if there is none, the run has `failed`.

If something is wrong, it depends on what, how much Slaim leaves out:

| What is wrong | What Slaim does |
| --- | --- |
| The answer to `jobs` as a whole: it is no JSON object, `jobs` is not a list, or one of them has no valid `id`, `state` or `waiting`. | It takes **nothing** of the answer, and shows the user why. The call has failed. |
| The answer to `claim` as a whole: it is no JSON object, `runs` is not a list, there are more than `max`, or one of them has no valid `id`. | It takes **nothing** of the answer, and shows the user why. The call has failed. Slaim asks you then which runs you have given it, and reports them as `lost`: see [runs](#runs-which-are-mine). |
| Another field of the job; or one of its files cannot be had, has another checksum, or had another one before. | It reports **all runs** in the answer to `claim` as `refused`, also those that do not need that file. |
| A run by itself: any other field. | It reports **this run** as `refused`, and takes the others. |

A field that Slaim does not know, in a job or a run, is wrong too, so that a typing
mistake does not go unnoticed. The `error` in the report says which one it is. After a
refusal Slaim waits for a minute before it asks for more.

Slaim claims from a job again and again, until you have given it as many runs as were
`waiting`, or an answer has fewer than `max`. Then it goes on with the next job. Only if it
has to fetch files of a job first, it claims no more from that one until they are there. Once
it has been through all jobs, it asks for `jobs` again after a minute.

If a call fails, or no job has anything to give, Slaim asks again after 1 minute, then 2,
4, and then every 5 minutes. It does not ask for work while `renew` is due or fails.

### artifacts: give me a file

`GET <base>/artifacts/<sha256>`, for each file that Slaim's job does not have yet.

The address has the SHA-256 that `files` gives, and nothing says for which job or path
Slaim wants the file. The request has no body.

| Your answer | What Slaim does |
| --- | --- |
| 200, with the file as the body | It takes the file if its SHA-256 is the one it asked for. If it has another, Slaim does not ask again. |
| 301, 302, 303, 307 or 308, with a `Location` | It asks there, and follows up to five redirects in a row. So the file can be somewhere else. Each must lead to a public `https` address. If that is below your base address, Slaim sends the token along; to others it does not. |
| 404 if you do not have the file; any other status, or no answer | It asks again after 5 seconds, and once more after another 30. |

Without the right file, Slaim refuses all runs in that answer to `claim`, and
their reports say why.

- Send the file as it is. Slaim does not ask for compression and does not undo any: a
  compressed answer has another SHA-256.
- An answer must begin within 1 minute, and then never stand still for as long. The
  whole file must come within an hour. Slaim sets no limit to its size, but your host
  may.
- Slaim may ask for the same file more than once: for another path, for another job, or for
  another user who has your service as a source.

### renew: these are still mine

`POST <base>/jobs/<job>/renew`, every 5 minutes, for each job of which Slaim has runs
that it has not reported.

| Field of the request | Meaning |
| --- | --- |
| `leaseSeconds` | For how long from now to promise the runs to Slaim: 2700. |
| `waiting` | How many of them wait for a machine. |
| `running` | How many of them run. One that has ended but is not reported yet counts as running. |

It holds for **all** runs of this job that you gave to this token and that are still
Slaim's. They have one lease together, so you write one row, however many they are.
You may show the two numbers to your users. You need not check them: Slaim does that.

The answer has one field, `taken`, which is required: how many runs of the job are
Slaim's, as you see it. That is as many as [`runs`](#runs-which-are-mine) would name. If
Slaim has as many, all is well. If not, it asks for `runs` to see which they are. It allows
for reports that are on their way. If you know nothing of the job, answer
`{ "taken": 0 }`.

**To cancel a run**, count it no more, and do not name it in `runs`. Slaim then finds out at
the next renewal, cancels it, and does not report it. **To cancel a job**, give its `state`
as `cancelled` in [`jobs`](#jobs-what-is-there-to-do).

If a call fails, Slaim asks again after 1 minute, then 2, 4, and then every 5
minutes. So your service can be away for 40 minutes before the first lease is over.

**When a lease is over**, Slaim goes on with the runs all the same: they end only when you
count them no more. If your service was away for an hour, the work of that hour need not be
lost. The runs are Slaim's until you mark them as lost, and the place to do that is the
beginning of `claim`. Until then, take a late renewal like any other, and a late report,
too. Slaim does its part: after an interruption, on whichever side, it renews what it has
before it asks for more work.

### runs: which are mine

`GET <base>/jobs/<job>/runs`, and for the pages after the first
`GET <base>/jobs/<job>/runs?after=<id>`. The request has no body. Slaim asks only if
`taken` is not what it has, if it did not get a proper answer to a `claim`, or once after
it was started.

| Field of the answer | Meaning |
| --- | --- |
| `runs` | Required. At most 1000 runs, each with its `id`: `[{ "id": "6f1c…" }]`. Slaim ignores other fields. |
| `next` | Required. The id of the last run in `runs`, if there are more: Slaim asks for the next page with that as `after`. Null on the last page. |

Name the runs of this job that are Slaim's: you gave them to this token, and they are
neither reported nor lost nor cancelled. Keep to one order, whichever it is, and begin after
the run that `after` gives, also if that one is over by then.

Once Slaim has all pages, it compares them with what it has:

| | What Slaim does |
| --- | --- |
| It has a run that you do not name. | It cancels the run and does not report it. |
| You name a run that it does not have. | It reports the run as `lost`. Give the work out again, as a new run. |

The second happens if the connection broke before your answer to a `claim` was there: you have
given out runs that never came to Slaim. They are found at once, and you need not wait for the
end of their lease.

### report: this is what came of it

`POST <base>/runs/<run>/report`, one call for each run, soon after it ended.

| Field of the request | Meaning |
| --- | --- |
| `outcome` | See below. |
| `exitCode` | Of the command. Null if it did not run to its end. |
| `error` | Why the run failed or was refused: for a failed command the last line of its `stderr`, for a refused run what is wrong with it. Null if it `succeeded` or was `cancelled`, or if a failed command wrote nothing there. |
| `startedAt` | When the command started. Null if it never did. |
| `finishedAt` | When the run was over: when the command had ended, or the run was cancelled or could not start. Null only if it was `refused`. |
| `peakMemoryMb` | The most memory that it used. Null, or 0, if that could not be measured, e.g. as the command was too short. |
| `machine` | The name of the machine that it was on. Null if it was on none. |
| `url` | The page about it in Slaim, where people who may use Slaim find all that it wrote. Null for a refused run. |
| `files` | The content of the files that `results` named, by name, as base64. |
| `missing` | Those that are not in `files`, by name, and why, in words: the command did not write it, it is too large, or its machine is gone. |

All fields are always there, unless the run is `lost`: then there is only the `outcome`.
`files` and `missing` together have every name in `results`, but nothing for a run that was
`cancelled` or `refused`.

| `outcome` | What happened |
| --- | --- |
| `succeeded` | The command ended with exit code 0. Look at `missing` all the same: without its results the run may be worth nothing to you. |
| `failed` | It ended with another exit code, or could not start, as a file in `inputs` is not among those of the job. Then `exitCode` and `startedAt` are null. |
| `cancelled` | Somebody cancelled it in Slaim, before it started or while it ran. |
| `refused` | Slaim did not take the run: see [claim](#claim-give-me-work). |
| `lost` | Slaim does not have the run, though you named it in [`runs`](#runs-which-are-mine). |

If a machine is lost while it runs a command, or runs short of memory, or if Slurm
stops the command as its time is up, Slaim starts the command again, and you hear only
of the end. Slaim does not start a command again that failed.

The files of one report have 4 MB at most, all together; as base64, a request can
have nearly 6 MB. See whether your host takes that much, or name only small files.
Of a run that failed you get the files as well, as far as it wrote them. If the
machine with the files cannot be reached, Slaim tries again for an hour from the
first try before it reports without them.

On Slurm clusters, the head reads results together across partitions that
share an authorized account, storage and transfer endpoint. Each command
reads up to 64 files and 4 MiB of content. Every two seconds the head checks
for completed runs and starts available batches without waiting for more
files. Slow endpoints have separate queues. A batch can include several runs,
but each run keeps its own size limit and its own HTTP report.

What Slaim does with your answer:

| Status | |
| --- | --- |
| 200 to 299 | Done. The body does not matter. |
| 409 or 410 | The run is not Slaim's any more, as you have marked it as lost or do not want it. Slaim forgets it. The body does not matter. |
| any other, or no answer | It asks for `jobs`. If you answer that as you should, the failure is about this run, e.g. as its report is too large for your host: Slaim reports it again after 1 minute, then 2, 4, 8, and then every 15 minutes, for as long as it takes, and goes on with the others. If not, e.g. as the token is wrong, all reports wait: for 1 minute, then 2, 4, and then every 5 minutes. |

## 3. What your service must do right

1. **Store first, then answer.** A run must be in your database before you answer
   `claim`, and a result before you answer `report`. After your answer Slaim does
   not ask again.
2. **Take a report twice and count it once.** If your answer gets lost, Slaim reports
   the run again. The `outcome` is the same then, but `files` and `missing` may differ,
   e.g. if the machine with the files has gone away since. So go by the run's id: if you have
   stored a report of this run, keep that one and answer 200.
3. **Give a run to one claim only.** Several users can have your service as a
   source, and one of them can ask while you still answer another. Section 4 has
   a query that is safe.
4. **Never use a run id again.** Slaim takes each id once and ignores it from then
   on.
5. **Count what you would name.** `taken` is the number of runs that `runs` names, by the
   same condition. Otherwise Slaim reads the whole list at every renewal.
6. **Give up on lost runs.** At the beginning of each `claim`, if the lease of the job's
   runs is over, mark them as lost. Their tasks can then be given out as new runs, by this
   claim or a later one. Do not mark them earlier: until then, Slaim may still come back with
   them, as said under [renew](#renew-these-are-still-mine). But count them as `waiting`, so
   that Slaim claims.
7. **Then say so.** Count a run that you have marked as lost no more, do not name it, and
   answer its report with 409, also if its task was not given out again yet. The same goes for
   a run that you have cancelled.
8. **Limit the tries.** A run that always fails would come back for ever. Count
   the runs of a task and stop after, say, three. Leave out those that were lost: that says
   nothing of the task. After `cancelled`, do not try again at all: somebody wanted it to
   stop.
9. **Keep the files.** Have a file ready until all tasks that need it are over, also if
   Slaim has fetched it before: for every new job that Slaim makes, it asks for all of its
   files again.

## 4. Three tables

Keep your tasks and their runs apart: a task is what you want done, and a run is one
try. The third table has the leases. For Postgres:

```sql
CREATE TABLE task (
  id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job    text NOT NULL,                -- the id of its job
  work   jsonb NOT NULL,               -- command, resources, inputs, results
  state  text NOT NULL DEFAULT 'open', -- 'running' while Slaim has a run of it; at last 'done', 'failed' or 'cancelled'
  result jsonb
);
CREATE INDEX task_open ON task (job, id) WHERE state = 'open';

CREATE TABLE run (
  id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task   bigint NOT NULL REFERENCES task,
  holder text NOT NULL,                    -- the user whose token it was given to
  state  text NOT NULL DEFAULT 'claimed',  -- then the outcome that was reported; or 'lost' or 'cancelled'
  error  text,
  url    text                              -- the task's page in Slaim
);
CREATE INDEX run_task ON run (task);
CREATE INDEX run_claimed ON run (id) WHERE state = 'claimed';

CREATE TABLE lease (                       -- of all runs of a job that one user's Slaim has
  job    text NOT NULL,
  holder text NOT NULL,
  until  timestamptz NOT NULL,
  PRIMARY KEY (job, holder)
);
```

In what follows, `$1` is the job and `$2` the user whose token came with the call.

**jobs**: how many runs wait, by job. Those whose lease is over are among them. Add what
else you know of each job, and the jobs that were cancelled, with `waiting` 0:

```sql
SELECT task.job, count(*) AS waiting
FROM task
LEFT JOIN run ON run.task = task.id AND run.state = 'claimed'
LEFT JOIN lease ON lease.job = task.job AND lease.holder = run.holder
WHERE task.state = 'open' OR lease.until < now()
GROUP BY task.job;
```

**claim**, in one transaction. First, lock the job's leases: a `renew` that comes at the same
time waits, and then does not count what is lost by now. Then the runs of this job whose
leases have ended, whoever had them:

```sql
SELECT FROM lease WHERE job = $1 ORDER BY holder FOR UPDATE;

WITH lost AS (
  UPDATE run SET state = 'lost' FROM task, lease
  WHERE run.state = 'claimed' AND task.id = run.task AND task.job = $1
    AND lease.job = task.job AND lease.holder = run.holder AND lease.until < now()
  RETURNING run.task
)
UPDATE task SET state = 'open' WHERE id IN (SELECT task FROM lost);
```

Then the new runs, with `$3` for `max`. `FOR UPDATE SKIP LOCKED` lets claims that come
at the same time take different tasks, without waiting for each other:

```sql
WITH open AS MATERIALIZED (
  SELECT id FROM task WHERE state = 'open' AND job = $1 ORDER BY id LIMIT $3 FOR UPDATE SKIP LOCKED
), picked AS (
  UPDATE task SET state = 'running' FROM open WHERE task.id = open.id RETURNING task.id, task.work
), started AS (
  INSERT INTO run (task, holder) SELECT id, $2 FROM picked RETURNING id, task
)
SELECT started.id, picked.work FROM started JOIN picked ON picked.id = started.task;
```

And last the lease, with `$3` for `leaseSeconds`:

```sql
INSERT INTO lease (job, holder, until) VALUES ($1, $2, now() + make_interval(secs => $3))
ON CONFLICT (job, holder) DO UPDATE SET until = excluded.until;
```

**renew**: the same lease once more, and then the number for `taken`. This also keeps
runs whose lease is over, if `claim` has not marked them as lost yet:

```sql
SELECT count(*) AS taken FROM run JOIN task ON task.id = run.task
WHERE task.job = $1 AND run.holder = $2 AND run.state = 'claimed';
```

**runs**, with `$3` for `after`, which is null on the first page. If there are 1000 rows,
`next` is the id of the last one, and otherwise null:

```sql
SELECT run.id FROM run JOIN task ON task.id = run.task
WHERE task.job = $1 AND run.holder = $2 AND run.state = 'claimed' AND ($3::uuid IS NULL OR run.id > $3)
ORDER BY run.id LIMIT 1000;
```

**report**, in one transaction, with `$1` for the run and `$2` for the outcome. If this
gives no row, the run was reported before, or is not Slaim's any more. Look at its `state`:
answer 200 if it is `$2`, else 409.

```sql
UPDATE run SET state = $2, error = $3, url = $4 WHERE id = $1 AND state = 'claimed' RETURNING task;
```

If there is a row, set the `state` and the `result` of that task: `done` if the run
succeeded and no result is `missing`, `cancelled` if it was cancelled, `open` if it was
lost, and otherwise `open` or, if it was tried often enough, `failed`.

**To cancel** a task, set its `state` and that of its `claimed` run to `cancelled`.

## 5. Safety

- **Whoever can put work into your pool runs programs on the cluster**, as the Slaim
  user who added your service, on every machine that this user may use. So guard
  that side well. Do not let it be filled from outside, e.g. by pull requests from
  forks, or by a form on a public page that takes a command.
- **The token is a password.** Make it long and random, e.g. with
  `openssl rand -hex 32`, and give each Slaim user one of their own, and each Slaim another
  one: by the token you tell apart whose a run is, and a Slaim reports as lost what you name
  and it does not have. Slaim needs at
  least 8 characters without spaces, quotes and backslashes. It sends the token only
  to addresses below your base address and never shows it again.
- **The checksums guard the files.** Slaim takes no file that has another SHA-256 than
  you said, wherever a redirect led. So take care that nobody but you can change the
  checksums.
- **All users of that Slaim can read what your runs consist of and what they write**:
  the name and the intent of a job, the job's files, commands with their `env`, and all
  files in a run's directory, its results and output among them. Put no secrets in any
  of these. That your service gives a file only for the token protects it on your
  side, and not in Slaim.
- Slaim does not go to addresses that are not public, neither for your service nor after a
  redirect.

## 6. Try it

Before you add your service to Slaim, ask it what Slaim would ask. Here for the
example, which runs with Node.js 24 and needs nothing else:

    TOKEN=a-long-random-secret node examples/task-source.ts

    BASE=http://127.0.0.1:8421
    get() { curl -sS -w '\n%{http_code}\n' -H "Authorization: Bearer a-long-random-secret" "$BASE/$1"; }
    post() { curl -sS -w '\n%{http_code}\n' -H "Authorization: Bearer a-long-random-secret" -H "Content-Type: application/json" -d "$2" "$BASE/$1"; }

    get jobs                                                                   # 200, and a job; its id is JOB in what follows, and SHA256 is that of its file
    post jobs/JOB/claim '{"max": 1, "leaseSeconds": 2700}'                     # a run; its id is RUN
    curl -sS -H "Authorization: Bearer a-long-random-secret" "$BASE/artifacts/SHA256" | openssl dgst -sha256   # the same again
    post jobs/JOB/renew '{"leaseSeconds": 2700, "waiting": 0, "running": 1}'   # taken is 1
    get jobs/JOB/runs                                                          # the run, and next is null
    post runs/RUN/report '{"outcome": "succeeded", "exitCode": 0, "error": null, "startedAt": 1798452000000, "finishedAt": 1798452093000, "peakMemoryMb": 10, "machine": "m1", "url": null, "files": {"result.json": "e30="}, "missing": {}}'

Send the report a second time: the answer must be 200 again, and nothing may be
counted twice. Then renew once more: `taken` must be 0. Claim another run and report
`{"outcome": "lost"}` of it: the next claim must give its work again, with another id. Try a
wrong token: 401.

Then log in to Slaim, open **Account**, and choose **Add source** under "Task
sources". Enter a name, the base address and the token. Slaim asks for `jobs`
at once and adds the source only if the answer is right; if not, it says why. It does not
try the other calls then. From then on the page shows:

- when your service last answered, and how many of its runs wait, run, or have ended and
  are not reported yet;
- for `claim`, `renew` and `report`, why the last one failed, if it did. To `claim` and
  `renew` belongs that Slaim asks for `jobs` first, and to `renew` also `runs`. **Check now**
  tries again without waiting for a pause to end;
- **Pause**: Slaim takes nothing new, and finishes and reports what it has;
- **Remove**: Slaim cancels what it has not finished, and begins no more calls to you:
  what has ended and is not reported yet is never reported. The leases of all those
  runs end. If you want the results, pause first, and remove the source once no run
  waits, runs or is still to be reported.

The runs are in a job of that user in Slaim, which names the source. What is wrong
with a single run, or with a file that it needs, you find in the report that you get for
the run: keep its `error`.

If Slaim adds your service and then takes nothing: it asks for work only while its
scheduling agent is on and works.

To try a service on your own computer, use a Slaim there with `devMode` on (see
[Development](https://github.com/sarchlab/slaim/blob/main/docs/development.md#quick-start)):
it also takes `http` addresses, and those of your own network.

## 7. What it does not do

- Files of more than 4 MB do not come back. Let the command upload them to a place of
  yours and report where they are.
- You do not see what a command writes while it runs.
- You cannot tell Slaim that there is work: it finds it within 5 minutes, as long as your
  service answers.
- You are not told which machines are free. If runs need a certain kind, say so in the
  job's `constraints`.

## 8. Coming from the older API

Before version 0.2, Slaim made four calls. Slaim now speaks only the API on this page. If
your service still has the older one, Slaim says so where it shows what is wrong with the
source.

| Before | Now |
| --- | --- |
| `POST <base>/claim`, for runs of any job, with the `jobs` in the answer | `GET <base>/jobs`, and then `POST <base>/jobs/<job>/claim` for runs of one job |
| `POST <base>/renew`, with all runs; you answered which are `gone` | `POST <base>/jobs/<job>/renew`, with their number; you answer with yours, and if it is another one, `GET <base>/jobs/<job>/runs` tells which they are |
| `POST <base>/report`, with the `id` in the body | `POST <base>/runs/<run>/report`; the `outcome` can also be `lost` |
| `GET <base>/artifacts/<sha256>` | the same |

Let your service answer both first. Then upgrade Slaim, and take the older calls out after
that. Slaim goes on with the runs that it has, under the same ids of runs and jobs, and
renews them at once. So a run that came by the older `claim` must be counted and named as
well, and is not lost before the lease is over that it got there.
