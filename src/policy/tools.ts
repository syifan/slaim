import { tool } from "ai";
import { z } from "zod";
import { TASK_STATES, UNFINISHED_STATES, accessWorks, admits, distinctNotes, limits, userKey, type FailuresThere, type JobSummary, type Machine, type MachineDurations, type Message, type Selection, type Session, type Store, type Task, type TaskEvent, type TaskPeaks, type WaitingKind } from "../db.ts";
import { usageInput } from "../dispatcher.ts";
import { FAILED, STDERR_WHOLE } from "../executor/scripts.ts";
import { WEEKDAYS, headTimeZone, isTimeOfDay, nextDue, type Repeat } from "../recurrence.ts";
import { holds, matches, obstacles, rooms } from "../scheduler.ts";
import { cancelJob, type PolicyEvent } from "./events.ts";
import type { Redact } from "./redact.ts";
import { Records, queryTool } from "./records.ts";
import { minutes, work, type Work } from "./work.ts";

const reason = z.string().min(1).describe("Why you make this change. Shown to users and admins.");
const time = z.iso.datetime({ offset: true });
/** What the model says calls for a change that takes something from a user. The tools check that it exists and may count, not what its text says. */
const ground = z.union([z.object({ sessionId: z.number().int() }), z.object({ messageId: z.number().int() }), z.object({ globalNote: z.literal(true) })]);
type Ground = z.infer<typeof ground>;
const fail = (error: string) => ({ ok: false as const, error });

const iso = (ms: number) => new Date(ms).toISOString();
/** A time as the users' clocks show it: in the head's time zone, with its offset from UTC. */
export const localTime = (ms: number): string =>
  new Date(ms).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "longOffset" });

/** In place of a text that may be what the provider refuses, and that its author can no longer take back. */
export const LEFT_OUT = "(left out after a failed attempt)";

const WAITS = "your question there still waits for a reply";
const NOT_SHOWN = "its texts were left out of your prompt after a failed attempt: do nothing that cannot be undone on the strength of them";
const NEWER = "there is a message there that this run was not given: leave this to a later run, which is woken by it and is given it";

/** The agent is shown this many messages of a session, the latest, besides its first. */
const SHOWN_MESSAGES = 20;

/** `query_job` and `query_session` show this many messages, the latest, besides the first. */
const QUERIED_MESSAGES = 1000;

/**
 * What was said in a session, oldest first; nothing if nothing was. Its first
 * message always, then of a long session the latest, and before them those
 * that the events name (`named`): the run counts as having been given them.
 * A session shown whole is added to `shown`.
 */
export function conversation(store: Store, sessionId: number, total: number, named: number[] = [], shown?: Set<number>, limit = SHOWN_MESSAGES) {
  if (total === 0) return (shown?.add(sessionId), {});
  const latest = store.listMessages({ session: sessionId, latest: true, limit });
  const first = store.listMessages({ session: sessionId, limit: 1 })[0]!;
  const earlier = [...new Set([first.id, ...named])]
    .filter((id) => id < latest[0]!.id)
    .sort((a, b) => a - b)
    .map((id) => store.getMessage(id)!)
    .filter((m) => m.sessionId === sessionId);
  const messages = [...earlier, ...latest].map((m) => ({
    id: m.id,
    from: m.author ?? "you",
    at: iso(m.at),
    text: m.text,
    ...(m.question ? { question: true } : {}),
    ...(m.needsAction ? { needsAction: true } : {}),
  }));
  if (messages.length === total) shown?.add(sessionId);
  return { conversation: messages, ...(total > messages.length ? { earlierMessagesNotShown: total - messages.length } : {}) };
}

/** A standalone session with what was said in it. */
export const sessionState = (store: Store, s: Session, about?: Concerned) => ({
  sessionId: s.id,
  user: s.user,
  startedAt: iso(s.createdAt),
  ...conversation(store, s.id, s.messages, about?.messages, about?.shown),
  awaitingReply: s.awaitingReply,
});

/**
 * The state shows this many machines whose queues hold a job's tasks, and of
 * a machine's queue this many jobs; the rest is counted. That keeps the state
 * small with many jobs over many machines; query_machine shows a queue in its order.
 */
const SHOWN_PLACES = 5;

/** What a list leaves out: how many of them, with how many tasks. */
const others = (rest: { tasks: number }[]) => ({ count: rest.length, tasks: rest.reduce((n, r) => n + r.tasks, 0) });

/** How much work a machine has, running and pending, as the agent is told it. */
const workState = (w: Work | undefined) => ({
  minutesOfWork: w?.minutes ?? 0,
  /** Not counted in the minutes. */
  ...(w?.tasksWithoutEstimate ? { tasksWithoutEstimate: w.tasksWithoutEstimate } : {}),
});

/** How long a task of the job can be expected to take, by those that would be enqueued next; null if nothing tells. */
const minutesPerTask = (store: Store, jobId: number): number | null => {
  const ms = store.typicalDuration(jobId);
  return ms === null ? null : minutes(ms);
};

const mb = (n: number | null): number | null => (n === null ? null : Math.round(n));

/** What tasks were seen to use, as the agent is told it; without what there is none of. */
const memoryUsed = (p: TaskPeaks) => ({
  ...(p.measured ? { measured: p.measured, medianMb: mb(p.medianMb), highestMb: mb(p.highestMb), aboveDeclared: p.aboveDeclared } : {}),
  ...(p.runningMb === null ? {} : { highestOfRunningMb: mb(p.runningMb) }),
  ...(p.stoppedForMemory ? { stoppedForMemory: p.stoppedForMemory } : {}),
});

/** How often Slurm ended a task as its time was up, if it did. */
const outOfTime = (times: number) => (times ? { ranOutOfTime: times } : {});

/** How long tasks ran on a machine, as the agent is told it; without what there is none of. */
const ranThere = ({ machine, succeeded, medianMs, p90Ms, longestMs, ranOutOfTime }: MachineDurations) => ({
  machine,
  succeeded,
  ...(succeeded ? { medianMinutes: minutes(medianMs!), p90Minutes: minutes(p90Ms!), longestMinutes: minutes(longestMs!) } : {}),
  ...outOfTime(ranOutOfTime),
});

/** Of an error line this much is shown: its start and its end, as either may tell what went wrong. */
const SHOWN_LINE = 200;
const shownLine = (line: string | null) =>
  line === null || line.length <= SHOWN_LINE ? line : `${line.slice(0, SHOWN_LINE / 2)} … ${line.slice(-SHOWN_LINE / 2)}`.toWellFormed();

/** How a failed task ended: the same, but for numbers and paths, as all that are alike. */
const errorOf = (store: Store, { taskId }: FailuresThere, redact: Redact) => {
  const { exitCode, errorLine } = store.getTask(taskId)!;
  // Before the cut, which could leave a part of a key that nothing would know for one.
  return { ...(exitCode === null ? {} : { exitCode }), line: shownLine(redact(errorLine)) };
};

/** Failures taken together: how many tasks, and when the first and the last of them failed. */
const together = (of: FailuresThere[]) =>
  of.reduce((all, f) => ({ tasks: all.tasks + f.tasks, firstAt: Math.min(all.firstAt, f.firstAt), lastAt: Math.max(all.lastAt, f.lastAt) }), { tasks: 0, firstAt: Infinity, lastAt: 0 });
const mostFirst = (a: { tasks: number; lastAt: number }, b: { tasks: number; lastAt: number }) => b.tasks - a.tasks || b.lastAt - a.lastAt;

/** On which machines a job's tasks failed, those with the most first, beside how many succeeded there, and the commonest error of each; nothing if none failed on a machine. */
function failures(store: Store, j: JobSummary, redact: Redact) {
  if (!j.taskCounts.failed) return {};
  const there = Map.groupBy(store.failures(j.id).filter((f) => f.machine !== null), (f) => f.machine!);
  const places = [...there].map(([machine, kinds]) => ({ machine, kinds, ...together(kinds) })).sort(mostFirst);
  if (places.length === 0) return {};
  return {
    failures: places.slice(0, SHOWN_PLACES).map(({ machine, kinds, tasks, lastAt }) => {
      const commonest = kinds.sort(mostFirst)[0]!;
      return { machine, failed: tasks, succeeded: store.countSucceeded(j.id, machine), lastAt: iso(lastAt), commonest: { tasks: commonest.tasks, ...errorOf(store, commonest, redact), exampleTaskId: commonest.taskId } };
    }),
    ...(places.length > SHOWN_PLACES ? { failuresOnOtherMachines: others(places.slice(SHOWN_PLACES)) } : {}),
  };
}

/** `query_job` shows this many groups of failed tasks, the largest, and counts the rest. */
const SHOWN_FAILURE_GROUPS = 10;

/** A job's failed tasks by error; nothing if none failed. */
function failureGroups(store: Store, j: JobSummary, redact: Redact) {
  if (!j.taskCounts.failed) return {};
  const groups = [...Map.groupBy(store.failures(j.id), (f) => f.key).values()].map((there) => ({ there, ...together(there) })).sort(mostFirst);
  return {
    failureGroups: groups.slice(0, SHOWN_FAILURE_GROUPS).map(({ there, tasks, firstAt, lastAt }) => {
      const places = there.filter((f) => f.machine !== null).sort(mostFirst);
      return {
        ...errorOf(store, there[0]!, redact), tasks, firstAt: iso(firstAt), lastAt: iso(lastAt),
        ...(places.length ? { machines: Object.fromEntries(places.slice(0, SHOWN_PLACES).map((f) => [f.machine, f.tasks])) } : {}),
        ...(places.length > SHOWN_PLACES ? { otherMachines: others(places.slice(SHOWN_PLACES)) } : {}),
        exampleTaskId: there[0]!.taskId,
      };
    }),
    ...(groups.length > SHOWN_FAILURE_GROUPS ? { otherFailures: others(groups.slice(SHOWN_FAILURE_GROUPS)) } : {}),
  };
}

/** What is kept of what a task wrote to one place, `bytes` in all (null: not recorded): its text if that is all, as it is up to `whole` bytes, else its end, and its start if that is kept. */
const written = (bytes: number | null, whole: number, end: string | null, start: string | null = null) => {
  if (bytes !== null && bytes <= whole) return { bytes, text: end ?? "" };
  return { ...(bytes === null ? {} : { bytes }), ...(start === null ? {} : { start }), ...(bytes === null ? {} : { bytesLeftOut: bytes - whole }), end };
};
/** Why a task failed, as far as that is known; nothing of one that did not. */
const failure = (t: Task) => {
  if (t.state !== "failed") return {};
  if (t.exitCode === null) return { error: t.errorLine };
  return {
    exitCode: t.exitCode,
    stderr: written(t.stderrBytes, STDERR_WHOLE, t.stderrTail, t.stderrHead),
    ...(t.stdoutBytes === null ? {} : { stdout: written(t.stdoutBytes, FAILED.stdoutTail, t.stdoutTail) }),
  };
};

/** That a task waits in Slurm, if it does, and what Slurm says of that. */
const slurmWait = ({ waitsInSlurm, slurmReason, slurmStartsAt }: Task) =>
  !waitsInSlurm ? {} : { waitsInSlurm, ...(slurmReason && { slurmReason }), ...(slurmStartsAt && { expectedWaitMinutes: minutesUntil(slurmStartsAt) }) };

/** One entry of a task's history, without what is not known of it or does not apply. */
const historyEntry = ({ id: _, taskId: _task, jobId: _job, at, ranMs, expectedWaitMs, waitedMs, ...e }: TaskEvent) => ({
  at: iso(at),
  ...Object.fromEntries(Object.entries(e).filter(([, v]) => v !== null).map(([k, v]) => [k, k.endsWith("Mb") ? Math.round(v as number) : v])),
  ...(ranMs === null ? {} : { ranMinutes: minutes(ranMs) }),
  ...waitedInSlurm({ expectedWaitMs, waitedMs }),
});
/** How long a task waited in Slurm and was expected to, as far as that is known. */
const waitedInSlurm = ({ expectedWaitMs, waitedMs }: Pick<TaskEvent, "expectedWaitMs" | "waitedMs">) => ({
  ...(waitedMs === null ? {} : { waitedMinutes: minutes(waitedMs) }),
  ...(expectedWaitMs === null ? {} : { expectedWaitMinutes: minutes(expectedWaitMs) }),
});

/** Of a job's waiting tasks the state shows this many kinds, the largest, and counts the rest. */
const SHOWN_KINDS = 40;

/** A kind of waiting tasks as the agent is told it. */
const kindState = ({ kind, tasks, cameBack, memoryMb, withoutEstimate }: WaitingKind) => ({
  ...(kind === null ? {} : { kind }),
  tasks,
  /** How many of them were sent back, and why they were the last time. */
  ...(Object.keys(cameBack).length ? { cameBack } : {}),
  /** What they need, as the briefing estimates it; nothing if it does not know. */
  ...(memoryMb ? { needMb: memoryMb.lowest === memoryMb.highest ? memoryMb.lowest : memoryMb } : {}),
  ...(memoryMb && withoutEstimate ? { withoutNeedMb: withoutEstimate } : {}),
});

/**
 * A job's tasks in the global queue as they are now, and what the briefings
 * say of them, all together; nothing if none waits there. Of those that the
 * run is not given (`given` has the others) only how many there are.
 */
function waiting(store: Store, j: JobSummary, given: number[] = []) {
  if (!j.taskCounts.queued) return {};
  const all = store.waitingByKind(j.id, given);
  const kinds = all.filter((k) => k.kind !== null);
  const unknown = all.find((k) => k.kind === null);
  const notes = distinctNotes(store.briefings(j.id, given));
  const notGiven = Object.entries(store.countBriefed(j.id, given)).filter(([, n]) => n > 0);
  return {
    waiting: {
      ...(notes.length ? { notes: notes.map(({ at, ...n }) => ({ ...n, at: iso(at) })) } : {}),
      ...(kinds.length ? { kinds: kinds.slice(0, SHOWN_KINDS).map(kindState) } : {}),
      ...(kinds.length > SHOWN_KINDS ? { otherKinds: others(kinds.slice(SHOWN_KINDS)) } : {}),
      ...(unknown ? { notBriefed: kindState(unknown) } : {}),
      ...(notGiven.length ? { notGiven: Object.fromEntries(notGiven) } : {}),
    },
  };
}

/** A job as the agent sees it, without what was said about it. */
const jobState = (store: Store, j: JobSummary, redact: Redact, given: Selection) => ({
  id: j.id,
  user: j.user,
  name: j.name,
  sessionId: j.sessionId,
  state: j.state,
  /** Until its owner starts it: its tasks may not be put in a machine's queue yet. */
  heldByOwner: j.held,
  /** Its owner may add tasks to it later. */
  acceptsTasks: j.acceptsTasks,
  taskCounts: j.taskCounts,
  /** Of those that run. */
  ...(j.waitingInSlurm ? { waitingInSlurm: j.waitingInSlurm } : {}),
  /** How many of its tasks are in each machine's queue: the machines with the most. */
  ...(j.pendingOn.length ? { pendingOn: Object.fromEntries(j.pendingOn.slice(0, SHOWN_PLACES).map((p) => [p.machine, p.tasks])) } : {}),
  ...(j.pendingOn.length > SHOWN_PLACES ? { pendingOnOtherMachines: others(j.pendingOn.slice(SHOWN_PLACES)) } : {}),
  perTask: j.taskResources,
  minutesPerTask: minutesPerTask(store, j.id),
  ...outOfTime(store.countOutOfTime(j.id)),
  ...failures(store, j, redact),
  memoryUsed: memoryUsed(store.taskPeaks(j.id)),
  ...waiting(store, j, given.get(j.id)),
  constraints: { os: j.os, arch: j.arch, labels: j.labels },
  submittedAt: iso(j.createdAt),
  /** In its session, the intent among them. */
  messages: j.messages,
  awaitingReply: j.awaitingReply,
});

/** A job as the agent sees it in lists: with its intent. If that is all that was said about it, its session is added to `shown`. */
const listedJob = (store: Store, j: JobSummary, redact: Redact, given: Selection, shown?: Set<number>) => {
  if (j.messages === (j.intent ? 1 : 0)) shown?.add(j.sessionId);
  return { ...jobState(store, j, redact, given), intent: j.intent };
};

/** The state lists this many unfinished jobs, the newest, besides those that are asked for; `list_jobs` as many at a time. */
const LISTED_JOBS = 200;
/** And this many open standalone sessions, the same way. */
const LISTED_SESSIONS = 100;

/** The jobs and sessions that a run's events are about, each with whether its texts are left out of the prompt. */
export interface Concerned {
  jobs: Map<number, boolean>;
  sessions: Map<number, boolean>;
  /** The messages that the events name. */
  messages: number[];
  /** The sessions that the run has been shown whole: in its prompt, or by a tool in an earlier step. */
  shown: Set<number>;
  /** Those that tools of the current step show. The model sees them only in its next step: `stepEnded` adds them to `shown`. */
  queried: Set<number>;
  /** The global note as the prompt shows it. */
  globalNote: string;
  /** The notes, the global one and machines' (`noteKey`), as the run has been shown them: in its prompt, by a tool in an earlier step, or as it wrote them. */
  notes: Set<string>;
  /** Those that tools of the current step show: `stepEnded` adds them to `notes`. */
  queriedNotes: Set<string>;
}

export const concernedWith = (shown = new Set<number>(), notes = new Set<string>()): Concerned =>
  ({ jobs: new Map(), sessions: new Map(), messages: [], shown, queried: new Set(), globalNote: "", notes, queriedNotes: new Set() });

/** What `Concerned.notes` holds of a note: of a machine's, or with null of the global one. */
export const noteKey = (machine: string | null, note: string) => JSON.stringify([machine, note]);

/** Call when a step of the run has ended: what its tools showed, the model has seen now. */
export function stepEnded(about: Concerned): void {
  for (const id of about.queried) about.shown.add(id);
  about.queried.clear();
  for (const key of about.queriedNotes) about.notes.add(key);
  about.queriedNotes.clear();
}

/** A job that the events are about, as the agent sees it: with its session, which its intent opens. */
function concernedJob(store: Store, j: JobSummary, redact: Redact, given: Selection, about: Concerned) {
  if (!about.jobs.get(j.id)) return { ...jobState(store, j, redact, given), ...conversation(store, j.sessionId, j.messages, about.messages, about.shown) };
  return { ...jobState(store, j, redact, given), name: LEFT_OUT, intent: LEFT_OUT, failures: undefined };
}

/** What tasks may use of a machine at most: its size with its caps, without the memory that is kept free, and its free disk of the moment. Rounded down, so that a task may need all that is told. */
const size = (store: Store, m: Machine) => {
  const l = limits(m, store.getParams());
  return { cores: l.cores, memoryMb: Math.floor(l.memoryMb), gpus: l.gpus, freeDiskMb: Math.floor(l.diskMb) };
};

/** What a single task may need at most on a partition: no more than one of these. */
const largestTask = (store: Store, partition: Machine) =>
  admits(partition, store.getParams()).map(({ cores, memoryMb }) => ({ cores, memoryMb: Math.floor(memoryMb) }));

/** The state shows this many of Slurm's latest starts of slaim's tasks on each partition. */
const SLURM_STARTS = 10;

/** What there is to know of a machine at this moment besides what tasks hold: of a partition, what Slurm says of it and who can use it; of the others, what was measured. */
function conditions(store: Store, m: Machine) {
  if (!m.slurm) return { measuredLoad: m.load1, measuredFreeMemoryMb: mb(m.freeMemoryMb) };
  const said = m.slurm.size;
  // Another partition may have had the name before.
  const starts = store.slurmStarts(m.name, Math.max(m.createdAt, Date.now() - 7 * 86_400_000), SLURM_STARTS);
  return {
    slurm: {
      ...(said && {
        nodes: said.nodes, freeCores: said.freeCores,
        /** For a small task that is handed to Slurm now; null: Slurm did not say. */
        expectedWaitMinutes: { askingForAnHour: minutesUntil(said.hourStartsAt), askingForTheLongest: minutesUntil(said.longestStartsAt) },
        largestTask: largestTask(store, m), maxMinutes: said.maxMinutes,
      }),
      waitingInSlurm: store.runningTasks(m.name).filter((t) => t.waitsInSlurm).length,
      users: store.slurmAccess(m).filter(accessWorks).map((a) => a.user),
      ...(starts.length && {
        latestStarts: starts.map(({ at, jobId, tasks, cores, askedMinutes, ...waited }) => ({ at: iso(at), jobId, tasks, cores, ...(askedMinutes !== null && { askedMinutes }), ...waitedInSlurm(waited) })),
      }),
    },
  };
}

/** From now until then, in whole minutes; 0 once it has come. */
const minutesUntil = (at: number | null): number | null => (at === null ? null : Math.max(0, Math.floor((at - Date.now()) / 60_000)));

const wakeupState = (w: { id: number; at: number; repeat: Repeat | null; note: string; reason: string }) => ({
  id: w.id,
  ...(w.repeat ? { repeat: w.repeat, nextAt: iso(w.at), nextAtLocal: localTime(w.at) } : { at: iso(w.at), atLocal: localTime(w.at) }),
  note: w.note,
  reason: w.reason,
});

/** What a machine is not of what a job asks for; null if it is all of it. */
function mismatch(m: Machine, j: Pick<JobSummary, "os" | "arch" | "labels">): string | null {
  if (matches(m, j)) return null;
  const wrong = [
    j.os !== null && j.os !== m.os && `OS ${j.os} (${m.name} has ${m.os})`,
    j.arch !== null && j.arch !== m.arch && `architecture ${j.arch} (${m.name} has ${m.arch})`,
    ...j.labels.filter((l) => !m.labels.includes(l)).map((l) => `label ${l}`),
  ].filter(Boolean);
  return `${m.name} is not what the job asks for: ${wrong.join(", ")}`;
}

/** A compact picture of the cluster for the agent, with the jobs and sessions that its events are about, whether or not they are listed anyway; `given` are the waiting tasks that the run may place. */
export function snapshot(store: Store, redact: Redact, about: Concerned = concernedWith(), given: Selection = store.tasksForAgent()) {
  const running = store.runningTasks();
  const queues = store.queues();
  const has = work(store);
  const held = new Map<string, { cores: number; memoryMb: number }>();
  for (const t of usageInput(store).running) {
    const { cores, memoryMb } = held.get(t.machine) ?? { cores: 0, memoryMb: 0 };
    held.set(t.machine, { cores: cores + holds(t).cores, memoryMb: memoryMb + holds(t).memoryMb });
  }
  const jobs = new Map(store.listJobs({ state: "unfinished", limit: LISTED_JOBS }).map((j) => [j.id, j]));
  for (const id of about.jobs.keys()) {
    const job = jobs.get(id) ?? store.getJobSummary(id);
    if (job) jobs.set(id, job);
  }
  const open = new Map(store.listSessions({ kind: "standalone", status: "open", limit: LISTED_SESSIONS }).map((s) => [s.id, s]));
  const answered = [...about.sessions].flatMap(([id, leftOut]) => {
    const s = store.getSession(id);
    if (s?.status === "open") open.set(id, s);
    if (s?.status !== "done" && s?.status !== "declined") return [];
    return leftOut
      ? { sessionId: id, user: s.user, status: s.status, text: LEFT_OUT }
      : { ...sessionState(store, s, about), status: s.status, yourAnswer: s.resolution };
  });
  const unfinishedJobs = store.countJobs({ state: "unfinished" });
  return {
    now: iso(Date.now()),
    nowLocal: localTime(Date.now()),
    /** Standalone sessions in force until they end. */
    lastingSessions: store.lastingSessions().map((s) => ({
      ...sessionState(store, s, about),
      yourAnswer: s.resolution,
      endsAt: s.endsAt === null ? null : iso(s.endsAt),
    })),
    pendingWakeups: store.pendingWakeups().map(wakeupState),
    machines: store.listMachines().map((m) => {
      const here = running.filter((t) => t.machine === m.name);
      const queue = queues.get(m.name);
      about.notes.add(noteKey(m.name, m.note));
      return {
        name: m.name,
        status: m.draining ? "draining" : m.status,
        /** The admins' word. */
        ...(m.note ? { note: m.note } : {}),
        os: m.os,
        arch: m.arch,
        labels: m.labels,
        ...size(store, m),
        runningTasks: here.length,
        coresInUse: held.get(m.name)?.cores ?? 0,
        bookedMemoryMb: mb(held.get(m.name)?.memoryMb ?? 0),
        ...conditions(store, m),
        ...workState(has.get(m.name)),
        /** Its pending tasks, by job, the job first that has waited longest; query_machine shows them in their order. */
        queue: queue
          ? {
              tasks: queue.tasks,
              cores: queue.cores,
              waitingSince: iso(queue.since),
              jobs: queue.jobs.slice(0, SHOWN_PLACES).map((j) => ({ ...j, since: iso(j.since) })),
              ...(queue.jobs.length > SHOWN_PLACES ? { otherJobs: others(queue.jobs.slice(SHOWN_PLACES)) } : {}),
            }
          : { tasks: 0 },
      };
    }),
    unfinishedJobs,
    unfinishedJobsNotListed: unfinishedJobs - [...jobs.values()].filter((j) => UNFINISHED_STATES.includes(j.state)).length,
    /** The newest of them, if there are many, and those that the events are about, finished or not. */
    activeJobs: [...jobs.values()].map((j) => (about.jobs.has(j.id) ? concernedJob(store, j, redact, given, about) : listedJob(store, j, redact, given, about.shown))),
    users: store.listUsers().map((u) => ({ login: u.login, isAdmin: u.isAdmin })),
    /** Standalone ones: the newest, if there are many, and those that the events are about. */
    openSessions: [...open.values()].map((s) => sessionState(store, s, about)),
    /** Standalone ones that the events are about, e.g. as a message came while you answered. */
    ...(answered.length ? { answeredSessions: answered } : {}),
  };
}

/** `query_job` tells of this many of a job's programs how long their tasks took, those with the most such tasks. */
const SHOWN_PROGRAMS = 10;

/** And how long they ran on this many machines. */
const SHOWN_MACHINES = 10;

/** `query_machine` shows this many runs of a machine's queue, the first, and counts the tasks after them. */
const QUEUE_RUNS = 100;

/** What the tools set going outside the database. */
export interface AgentHooks {
  /** Records an event for the agent, in the transaction of the change it is about. */
  emit: (event: PolicyEvent) => void;
  /** A machine's queue changed: the dispatcher runs soon, once for many changes. */
  queuesChanged: () => void;
  /** Running tasks wait to be killed: their machines are polled at once. */
  killsWaiting: () => void;
}

/**
 * The policy agent's whole reach. Every tool that changes something takes a
 * reason and writes it to the agent log of the current run. The tools put
 * tasks in the machines' queues and take them out, and say in which order
 * they start; none starts a task, runs a command or reads a file: the
 * dispatcher starts what fits, soon after `hooks.queuesChanged` (one
 * request per tool call that changed a queue). Once the run is stopped
 * (`signal`) the tools do nothing any more. What they return to the model
 * has no API keys in it. `about` is what the run's prompt was made with, and
 * `given` are the waiting tasks that it is given: no others can be put in a
 * queue, but for those that the run itself takes back, which are added.
 */
export function agentTools(store: Store, runId: number, redact: Redact, signal: AbortSignal, about: Concerned, hooks: AgentHooks, given: Selection = store.tasksForAgent()) {
  /**
   * Makes one change together with its log entry, or neither: no change
   * without a recorded reason. `apply` returns the details to log, or a
   * message if the change cannot be made.
   */
  const change = (action: string, why: string, apply: (why: string) => Record<string, unknown> | string) =>
    store.transaction(() => {
      const detail = apply(redact(why));
      if (typeof detail === "string") return fail(detail);
      // The details are numbers and names that exist in the database; other text only as `note` and `noteBefore`, which `apply` has redacted.
      store.logAgentAction(runId, action, detail, redact(why));
      return { ok: true as const, ...detail };
    });

  const records = new Records(store.path, given);
  const began = store.latestTaskEvent();

  const unfinished = (jobId: number): JobSummary | string => {
    const job = store.getJobSummary(jobId);
    if (!job) return `no job ${jobId}`;
    return UNFINISHED_STATES.includes(job.state) ? job : `job ${jobId} is finished: ${job.state}`;
  };

  /** A message that a user wrote. */
  const said = (messageId: number): Message | string => {
    const message = store.getMessage(messageId);
    if (!message) return `no message ${messageId}`;
    return message.author === null ? `message ${messageId} is your own` : message;
  };

  /** How the agent is told what a session is. */
  const named = (s: Pick<Session, "id" | "jobId">) => (s.jobId === null ? `session ${s.id}` : `session ${s.id} (job ${s.jobId})`);

  /**
   * Checks that what is said to call for a change to a job or a session of
   * `user` exists and may count for it; a message if not. Whether its text
   * calls for the change is the model's judgment.
   */
  const checkGround = (g: Ground, user: string): string | null => {
    if ("globalNote" in g) {
      const note = store.getGlobalNote();
      if (note !== about.globalNote) return "the global note was changed during this run: leave this to a later run, which is shown the new one";
      return note.trim() ? null : "the global note is empty";
    }
    if ("messageId" in g) {
      const message = said(g.messageId);
      if (typeof message === "string") return message;
      const session = store.getSession(message.sessionId)!;
      // Only its user or an admin could write there.
      if (session.jobId === null) return checkGround({ sessionId: session.id }, user);
      return userKey(session.user) === userKey(user) ? null : `message ${g.messageId} is about a job of ${session.user}: only what was said in ${user}'s own sessions counts here`;
    }
    const session = store.getSession(g.sessionId);
    if (!session) return `no session ${g.sessionId}`;
    if (session.jobId !== null) return `session ${g.sessionId} is job ${session.jobId}'s: name the message in it that calls for this`;
    if (userKey(session.user) !== userKey(user)) return `session ${g.sessionId} is ${session.user}'s: only ${user}'s own sessions and the global note count here`;
    return noLongerCounts(session);
  };

  /** Whether a standalone session's word still counts; a message if not. */
  const noLongerCounts = (session: Session): string | null => {
    // Its end may have come before the monitor has marked it.
    if (session.status === "lasting" && session.endsAt !== null && session.endsAt <= Date.now()) return `session ${session.id} no longer counts: its end has come`;
    return ["open", "done", "lasting"].includes(session.status!) ? null : `session ${session.id} no longer counts: it is ${session.status}`;
  };

  /** Whether the last word in a session is a question of the agent's; also where nobody can reply any more, as then it was never answered. */
  const unanswered = (sessionId: number): boolean => store.listMessages({ session: sessionId, latest: true, limit: 1 })[0]?.question ?? false;

  /**
   * What cannot be undone checks this of each session that it is about or
   * named as its ground; a message if it must wait. A message that the run has
   * not read may say the opposite, also one that answers the question asked in
   * this run. `evenIfAsked` lifts the wait for an answer only, not for what
   * the run has not read.
   */
  const unsettled = (sessionId: number, { evenIfAsked = false } = {}): string | null => {
    if (!evenIfAsked && unanswered(sessionId)) return WAITS;
    if (about.sessions.get(sessionId)) return NOT_SHOWN;
    if (!store.hasUnread(sessionId, runId)) return null;
    // No run is given the messages of a cancelled job any more.
    const { jobId } = store.getSession(sessionId)!;
    return jobId !== null && store.getJob(jobId)!.cancelled ? `job ${jobId} was cancelled before you had read all that was said about it: that no longer counts` : NEWER;
  };

  /**
   * Also before something that cannot be undone, on the word of a user: a
   * message if the run has not been shown all that was said in the session,
   * which may have changed it. Of a job that is its intent and what followed.
   */
  const unseen = (sessionId: number): string | null => {
    if (about.shown.has(sessionId)) return null;
    const session = store.getSession(sessionId)!;
    return `you have not been shown all that was said in ${named(session)} in this run, which may have changed it: call ${session.jobId === null ? "query_session" : "query_job"} first`;
  };

  /** The session that a ground is in, if any. */
  const groundSession = (g: Ground): number | null => {
    if ("globalNote" in g) return null;
    return "sessionId" in g ? g.sessionId : store.getMessage(g.messageId)!.sessionId;
  };

  /** What `unsettled` and `unseen` say of the session that a ground is in. */
  const groundUnsettled = (g: Ground): string | null => {
    const of = groundSession(g);
    return of === null ? null : (unsettled(of) ?? unseen(of));
  };

  /**
   * Every tool that writes into a session checks this first; a message if it
   * may not: what `unsettled` and `unseen` say. After a question of the
   * agent's own nothing goes there before the reply: the question would no
   * longer count as open, and what waits for the reply would go ahead. Nor
   * while a message there has not been given to the run, e.g. a reply that
   * came while it thought, while its texts are left out of the prompt, or
   * before the run has been shown all that was said there, e.g. an earlier
   * correction beyond what the prompt shows: what the run would write is
   * without them.
   */
  const mayNotWrite = (sessionId: number): string | null => unsettled(sessionId) ?? unseen(sessionId);

  /**
   * A note is the admins' word: checks that one of them said what it is
   * changed for. That is a message an admin wrote, in any session, or a
   * standalone session an admin started; either, of a standalone session,
   * only while that still counts. A job's session is no word by itself.
   */
  const checkAdmin = (g: Ground): string | null => {
    if ("globalNote" in g) return checkGround(g, "");
    let author: string;
    let session: Session | undefined;
    if ("messageId" in g) {
      const message = said(g.messageId);
      if (typeof message === "string") return message;
      author = message.author!;
      session = store.getSession(message.sessionId)!;
    } else {
      session = store.getSession(g.sessionId);
      if (!session) return `no session ${g.sessionId}`;
      if (session.jobId !== null) return `session ${g.sessionId} is job ${session.jobId}'s: name the message in it that calls for this`;
      author = session.user;
    }
    const over = session.jobId === null ? noLongerCounts(session) : null;
    if (over) return over;
    return store.getUser(author)?.isAdmin ? null : `${author} is not an admin: only admins' words belong in a note`;
  };

  /**
   * Changes the queues and puts that on record: one log entry for each job
   * in each machine's queue that it changed. `apply` returns those changes,
   * or a message if it can make none.
   */
  const changeQueues = (action: string, why: string, apply: (why: string) => object[] | string) => {
    const result = store.transaction(() => {
      const changes = apply(redact(why));
      if (typeof changes === "string") return fail(changes);
      for (const c of changes) store.logAgentAction(runId, action, c, redact(why));
      return { ok: true as const, changes };
    });
    if (result.ok) hooks.queuesChanged();
    return result;
  };

  const tools = {
    query_state: tool({
      description:
        "The current state, as in the prompt: the global note, machines with their queues, unfinished jobs, standalone sessions in force and open, wake-ups and users. bookedMemoryMb of a machine is what its running tasks hold: what is booked for each, or its peak so far if that is more.",
      inputSchema: z.object({}),
      execute: async () => {
        const globalNote = store.getGlobalNote();
        about.queriedNotes.add(noteKey(null, globalNote));
        return { globalNote, ...snapshot(store, redact, concernedWith(about.queried, about.queriedNotes), given) };
      },
    }),
    list_jobs: tool({
      description: `All unfinished jobs, or one user's, by id: ${LISTED_JOBS} at a time, with the fields of activeJobs. For the next page pass the last id as afterId.`,
      inputSchema: z.object({ user: z.string().optional(), afterId: z.number().int().optional() }),
      execute: async ({ user, afterId = 0 }) => ({
        /** On all pages together. */
        total: store.countJobs({ state: "unfinished", user }),
        jobs: store.unfinishedJobsAfter(afterId, user, LISTED_JOBS).map((j) => listedJob(store, j, redact, given, about.queried)),
      }),
    }),
    query: queryTool(records, redact, signal),
    query_job: tool({
      description: `One job in detail, with its session (its first and the latest ${QUERIED_MESSAGES} messages), how long its tasks that succeeded took by program, how long they took by machine, whatever the program (durationsByMachine, ${SHOWN_MACHINES} machines at most: of those that succeeded the median, the longest and p90Minutes, within which nine of ten were done; ranOutOfTime is how often Slurm ended one there as its time was up), its failed tasks by error (failureGroups, the largest ${SHOWN_FAILURE_GROUPS}; otherFailures counts the rest: in a group all have the same exit code and last lines of stderr that are alike, whatever the numbers and paths in them; line is that of one of them, null if it wrote nothing there, and query_task with exampleTaskId shows more of it), and up to 50 of its tasks in the given state, each with how long it ran (durationMs) or runs so far (runningForMs). A failed task without an exitCode never ran: one of its input files was not uploaded.`,
      inputSchema: z.object({
        jobId: z.number().int(),
        taskState: z.enum(TASK_STATES).optional(),
      }),
      execute: async ({ jobId, taskState }) => {
        const job = store.getJobSummary(jobId);
        if (!job) return fail(`no job ${jobId}`);
        const now = Date.now();
        const tasks = store.listTasks({ jobId, state: taskState, limit: 50 }).map((t) => ({
          id: t.id,
          command: t.command,
          state: t.state,
          ...slurmWait(t),
          machine: t.machine,
          index: t.idx,
          ...(t.state === "pending" ? { enqueuedAt: iso(t.enqueuedAt!) } : {}),
          attempt: t.attempt,
          cores: t.cores,
          declaredMemoryMb: t.memoryMb,
          ...(t.bookedMemoryMb === null ? {} : { bookedMemoryMb: t.bookedMemoryMb }),
          ...(t.askMinutes === null ? {} : { askMinutes: t.askMinutes }),
          peakMemoryMb: mb(t.peakMemoryMb),
          gpus: t.gpus,
          diskMb: t.diskMb,
          ...(t.estimateMinutes === null ? {} : { estimateMinutes: t.estimateMinutes }),
          exitCode: t.exitCode,
          ...(t.startedAt === null ? {} : t.finishedAt !== null ? { durationMs: t.finishedAt - t.startedAt } : t.state === "running" ? { runningForMs: now - t.startedAt } : {}),
        }));
        /** Of its tasks that succeeded. */
        const durations = store.taskDurations(jobId, SHOWN_PROGRAMS);
        const durationsByMachine = store.taskDurationsByMachine(jobId, SHOWN_MACHINES).map(ranThere);
        const errors = failureGroups(store, job, redact);
        const { intent: _, ...fields } = job;
        if (about.jobs.get(jobId)) return { job: { ...fields, name: LEFT_OUT, intent: LEFT_OUT }, durations, durationsByMachine, tasks };
        return { job: fields, ...conversation(store, job.sessionId, job.messages, [], about.queried, QUERIED_MESSAGES), ...errors, durations, durationsByMachine, tasks };
      },
    }),
    query_task: tool({
      description: "One task with all that happened to it, oldest first: when it was put in which queue with how much memory booked, when it started (on a partition also when it was handed to Slurm, and how long it waited there), and when and why it left a machine, with its memory and the machine's at that moment. Tasks from before this was recorded have no history, or not its beginning. Of a failed task also its exitCode and what it wrote, as far as that is kept: bytes in all, and text, or of more the end, of stderr also the start, and how much was left out (bytesLeftOut); without bytes, only the end of stderr was kept, 500 bytes at most. Of one that never ran the error says why.",
      inputSchema: z.object({ taskId: z.number().int() }),
      execute: async ({ taskId }) => {
        const t = store.getTask(taskId);
        if (!t) return fail(`no task ${taskId}`);
        const notYetOutOfSlurm = store.awaitingKill().get(taskId);
        return {
          taskId, jobId: t.jobId, index: t.idx, command: t.command, state: t.state, ...slurmWait(t), ...(notYetOutOfSlurm && { notYetOutOfSlurm }),
          machine: t.machine, ...(t.node === null ? {} : { node: t.node }), attempt: t.attempt,
          cores: t.cores, declaredMemoryMb: t.memoryMb, bookedMemoryMb: t.bookedMemoryMb, ...(t.askMinutes === null ? {} : { askMinutes: t.askMinutes }), peakMemoryMb: mb(t.peakMemoryMb), gpus: t.gpus, diskMb: t.diskMb,
          ...(about.jobs.get(t.jobId) ? {} : failure(t)),
          history: store.taskHistory(taskId).map(historyEntry),
        };
      },
    }),
    query_session: tool({
      description: `One session, also a job's, or one that is answered or over, with its first and the latest ${QUERIED_MESSAGES} messages.`,
      inputSchema: z.object({ sessionId: z.number().int() }),
      execute: async ({ sessionId }) => {
        const s = store.getSession(sessionId);
        if (!s) return fail(`no session ${sessionId}`);
        const what = {
          sessionId: s.id,
          user: s.user,
          ...(s.jobId === null ? { status: s.status, endsAt: s.endsAt === null ? null : iso(s.endsAt) } : { jobId: s.jobId }),
          startedAt: iso(s.createdAt),
        };
        // An answer may repeat the text.
        if (about.sessions.get(sessionId)) return { ...what, text: LEFT_OUT };
        return {
          ...what,
          ...(s.jobId === null ? { yourAnswer: s.resolution } : {}),
          ...conversation(store, sessionId, s.messages, [], about.queried, QUERIED_MESSAGES),
          awaitingReply: s.awaitingReply,
        };
      },
    }),
    query_machine: tool({
      description: `One machine's queue in its order, as runs of tasks of one job that follow each other and need the same (their indices, what each needs, askMinutes if you gave it, since when they wait, and what keeps each from starting now), ${QUEUE_RUNS} runs at a time; and its running tasks by job, bookedMemoryMb being what they hold together: what is booked for each, or its peak so far if that is more; of those that wait in Slurm (waitingInSlurm) also why, and expectedWaitMinutes of the first to start. waitsFor names what there is too little of now: cores_booked, memory_booked and gpus_booked, as running tasks hold them; load, as the machine is busy whoever uses it; free_memory, as measured, without what is kept free; free_disk. Without waitsFor there is room for one of them now: it starts with the next pass of the dispatcher, if the machine takes tasks (startsTasks) and those ahead leave the room; but none of notYetOutOfSlurm, which were taken back from a partition and wait until Slaim can tell Slurm there to drop them, or they could run twice. roomNow is what a task may need at most to start now, on a partition of Slurm to be handed to it, if it is no more than a largestTask. If more follow, the answer says how many tasks (tasksNotShown) and gives next: call again with after set to it for the runs that follow. A task keeps its position while it waits, so a later call shows tasks added or moved to the end meanwhile (a task moved there may show twice), but not those moved to the front, and no longer those that left the queue; for a fresh view, start again without after.`,
      inputSchema: z.object({
        machine: z.string(),
        after: z.number().int().optional().describe("Go on from an earlier answer: its next."),
      }),
      execute: async ({ machine: name, after }) => {
        const m = store.getMachine(name);
        if (!m) return fail(`no machine ${name}`);
        const { tasks, runs, tasksNotShown, next } = store.queueOrder(name, QUEUE_RUNS, after);
        const running = Map.groupBy(store.runningTasks(name), (t) => t.jobId);
        // As the dispatcher sees it.
        const input = usageInput(store);
        const room = rooms(input).get(name)!;
        const { unbooked, measured } = room;
        const waitsFor = (r: Omit<(typeof runs)[number], "askMinutes">) => obstacles({ cores: r.cores, memoryMb: r.bookedMemoryMb, gpus: r.gpus, diskMb: r.diskMb }, room);
        const held = new Map(input.running.map((t) => [t.id, holds(t)]));
        const sum = (tasks: { id: number }[], of: "cores" | "memoryMb") => tasks.reduce((n, t) => n + held.get(t.id)![of], 0);
        const notYetOut = [...store.awaitingKill()].flatMap(([id, partition]) => {
          const { jobId, state, machine } = store.getTask(id)!;
          return state === "pending" && machine === name ? [{ jobId, taskId: id, partition }] : [];
        });
        // Rounded down, to hundredths of a core.
        const least = (...of: number[]) => Math.max(0, Math.floor(Math.min(...of) * 100) / 100);
        return {
          machine: name,
          status: m.draining ? "draining" : m.status,
          startsTasks: input.machines.find((x) => x.name === name)!.schedulable,
          ...size(store, m),
          ...conditions(store, m),
          roomNow: { cores: least(unbooked.cores, measured.cores), memoryMb: Math.floor(least(unbooked.memoryMb, measured.memoryMb)), gpus: least(unbooked.gpus) },
          queuedTasks: tasks,
          queue: runs.map(({ askMinutes, ...r }) => ({ ...r, ...(askMinutes === null ? {} : { askMinutes }), since: iso(r.since), ...(waitsFor(r).length ? { waitsFor: waitsFor(r) } : {}) })),
          ...(next !== null ? { tasksNotShown, next } : {}),
          ...(notYetOut.length && { notYetOutOfSlurm: notYetOut }),
          running: [...running].map(([jobId, tasks]) => {
            const waiting = Map.groupBy(tasks.filter((t) => t.waitsInSlurm), (t) => t.slurmReason);
            return {
              jobId, tasks: tasks.length, cores: sum(tasks, "cores"), bookedMemoryMb: mb(sum(tasks, "memoryMb")),
              ...(waiting.size && {
                waitingInSlurm: [...waiting].map(([slurmReason, tasks]) => {
                  const starts = tasks.flatMap((t) => t.slurmStartsAt ?? []);
                  return { ...(slurmReason && { slurmReason }), tasks: tasks.length, ...(starts.length && { expectedWaitMinutes: minutesUntil(Math.min(...starts)) }) };
                }),
              }),
            };
          }),
        };
      },
    }),
    enqueue: tool({
      description:
        "Put queued tasks in machines' queues; the dispatcher starts the tasks in a machine's queue in its order as soon as they fit there, and one that fits now goes before one ahead of it that does not. Each entry takes up to count of a job's queued tasks that you are given, in submission order, those that meet the condition where if you give one, to the end of the machine's queue, and books memoryMb there for each of them. If you leave that out, each is booked what its briefing says it needs (needsMemoryMb), or what it declares if that is not known. The booking alone decides what starts beside what; the task is not held to it, but on a partition of Slurm it may be. There, askMinutes is how long Slurm is asked to let each of them run; if you leave it out, Slaim goes by how long each is expected to take. An entry is refused if the job's tasks could never run on the machine: another OS, architecture or labels, more cores or GPUs than it has, or a booking above its memoryMb (on a partition, more than its largestTask, an estimateMinutes or askMinutes above its maxMinutes, or an owner who is not among its users); then pick another machine. Tasks that only do not fit at the moment are taken and wait, also for free disk, which counts only when a task starts. Not for a job its owner holds. The answer also tells how much work each machine that got tasks now has (machines), as the state does.",
      inputSchema: z.object({
        entries: z
          .array(
            z.object({
              machine: z.string(),
              jobId: z.number().int(),
              count: z.number().int().min(1).describe("At most this many."),
              where: z.string().min(1).optional().describe("Only tasks that meet this condition as you make the call, before any entry of it is carried out: SQL on the columns of pool, e.g. kind = 'sweep' AND timesRun = 0. No later task is taken by it."),
              memoryMb: z.number().positive().optional().describe("Memory to book for each of these tasks, in place of what its briefing says."),
              askMinutes: z.number().int().min(1).optional().describe("Only for a partition of Slurm: how long Slurm is asked to let each of these tasks run, at most its maxMinutes."),
            }),
          )
          .min(1),
        reason,
      }),
      execute: async ({ entries, reason }) => {
        const conditions = entries.flatMap(({ jobId, where }) => (where === undefined ? [] : [{ jobId, where }]));
        let matching: number[][];
        try {
          matching = await records.matching(conditions, signal);
        } catch (e) {
          signal.throwIfAborted();
          return fail(redact(`nothing was put in a queue, as a condition (where) cannot be used: ${(e as Error).message}`));
        }
        // One log entry per entry, so that each job's page has its own.
        const results: ({ machine: string; jobId: number } & ReturnType<typeof change>)[] = [];
        try {
          for (const { machine: name, jobId, count, where, memoryMb: booking, askMinutes } of entries) {
            const indices = where === undefined ? (given.get(jobId) ?? []) : matching.shift()!;
            results.push({
              machine: name,
              jobId,
              ...change("enqueue", reason, (reason) => {
                const m = store.getMachine(name);
                if (!m) return `no machine ${name}`;
                // The job's row only: its summary would count the tasks of a large job for every entry.
                const job = store.getJob(jobId);
                if (!job) return `no job ${jobId}`;
                if (job.cancelled) return `job ${jobId} is finished: cancelled`;
                if (job.held) return `job ${jobId} is held by its owner until they start it: you are told when they do`;
                // Added, or its SSH settings changed: until a probe of it succeeds, what it is is not known for sure.
                if (m.status === "unprobed" || m.cores === null) return `${name} has not been probed yet: its size is not known`;
                const wrong = mismatch(m, job);
                if (wrong) return wrong;
                if (m.slurm && !store.hasSlurmAccess(m, job.user)) return `${job.user}'s tasks cannot run on ${name}: it is for users with an account of their own on that Slurm cluster, connected to Slaim and working`;
                const maxMinutes = m.slurm?.size?.maxMinutes ?? null;
                if (askMinutes !== undefined && !m.slurm) return `${name} is not a partition of Slurm: a task may run there for as long as it takes, so leave askMinutes out`;
                if (askMinutes !== undefined && maxMinutes !== null && askMinutes > maxMinutes) return `askMinutes is ${askMinutes}, but a task may run on ${name} for ${maxMinutes} minutes at most`;
                const fit = admits(m, store.getParams());
                const which = { jobId, indices, memoryMb: booking, fit };
                const tasks = store.enqueue({ machine: name, count, ...which, askMinutes, by: { runId, reason } });
                const tooLarge = tasks < count ? store.countTooLarge(which) : 0;
                const { cores, memoryMb, gpus } = size(store, m);
                const has = m.slurm
                  ? `a task may have on ${name}: ${largestTask(store, m).map((t) => `${t.cores} cores and ${t.memoryMb} MB of memory`).join(", or ")}, and no GPUs${maxMinutes ? `, for up to ${maxMinutes} minutes (estimateMinutes)` : ""}`
                  : `${name} has for tasks: ${cores} cores, ${memoryMb} MB of memory and ${gpus} GPUs`;
                const need = booking === undefined ? "need" : `with ${booking} MB booked for each need`;
                if (tasks === 0) {
                  if (tooLarge) return `the queued tasks of job ${jobId} ${need} more than ${has}`;
                  const finished = unfinished(jobId);
                  return typeof finished === "string" ? finished : `job ${jobId} has no queued tasks that you are given${where === undefined ? "" : " and that meet the condition"}`;
                }
                return {
                  machine: name, jobId, tasks,
                  ...(where === undefined ? {} : { where: redact(where) }),
                  ...(booking === undefined ? {} : { bookedMemoryMb: booking }),
                  ...(askMinutes === undefined ? {} : { askMinutes }),
                  ...(tooLarge ? { tooLarge, why: `${tooLarge} of its queued tasks ${need} more than ${has}: they stay queued` } : {}),
                };
              }),
            });
          }
        } finally {
          // Entries that went in hold, also if a later one failed: the dispatcher is to start what fits of them.
          if (results.some((r) => r.ok)) hooks.queuesChanged();
        }
        // After all entries, as several may be for one machine.
        const got = new Set(results.flatMap((r) => (r.ok ? [r.machine] : [])));
        const has = got.size > 0 ? work(store) : undefined;
        return { ok: results.every((r) => r.ok), results, ...(has && { machines: [...got].map((machine) => ({ machine, ...workState(has.get(machine)) })) }) };
      },
    }),
    dequeue: tool({
      description:
        "Take pending tasks out of machines' queues, back to the global queue, where they wait until you put them in a queue again: of one machine or of all, of one job or of all, but not all of every machine; with count (and a machine) only that many, from the end of its queue. Running tasks go on, but with waitingInSlurm also those come back that were handed to Slurm and wait there, after the pending ones and the last handed over first. What Slurm has started is seen about a minute later: a task that it started since the last look is stopped and starts over. Put in a queue again, such a task starts once Slurm has been told to drop it, mostly within seconds (query_machine: notYetOutOfSlurm). Tasks of which Slurm has not said in the last minutes that they still wait stay there, as they may have started; so do those handed over just now. The answer counts them (stayInSlurm).",
      inputSchema: z.object({
        machine: z.string().optional(),
        jobId: z.number().int().optional(),
        count: z.number().int().min(1).optional(),
        waitingInSlurm: z.boolean().optional().describe("Take back what waits in Slurm as well."),
        reason,
      }),
      execute: async ({ machine, jobId, count, waitingInSlurm, reason }) => {
        const result = changeQueues("dequeue", reason, (reason) => {
          if (machine === undefined && jobId === undefined) return "name a machine, a job or both";
          if (count !== undefined && machine === undefined) return "count needs a machine: it takes tasks from the end of its queue";
          if (machine !== undefined && !store.getMachine(machine)) return `no machine ${machine}`;
          const changes = store.dequeue({ machine, jobId, count, waitingInSlurm, by: { runId, reason } });
          return changes.length ? changes : `no pending tasks${jobId === undefined ? "" : ` of job ${jobId}`}${machine === undefined ? "" : ` in ${machine}'s queue`}${waitingInSlurm ? ", and none in Slurm that can be taken back now" : ""}`;
        });
        if (result.ok) for (const [job, indices] of store.takenBackBy(runId, began)) given.set(job, [...new Set([...(given.get(job) ?? []), ...indices])]);
        if (!waitingInSlurm) return result;
        if (result.ok) hooks.killsWaiting();
        const stay = store.countMayHaveStarted({ machine, jobId });
        return { ...result, ...(stay && { stayInSlurm: { tasks: stay, why: "Slurm has not said in the last minutes that they still wait: they may have started" } }) };
      },
    }),
    reorder: tool({
      description: "Move a job's pending tasks to the front or the end of a machine's queue, or of every queue they are in, keeping their order.",
      inputSchema: z.object({ jobId: z.number().int(), machine: z.string().optional(), to: z.enum(["front", "back"]), reason }),
      execute: async ({ jobId, machine, to, reason }) =>
        changeQueues("reorder", reason, () => {
          const changes = store.reorder({ jobId, machine, to });
          return changes.length ? changes.map((c) => ({ ...c, to })) : `no pending tasks of job ${jobId}${machine === undefined ? "" : ` in ${machine}'s queue`}`;
        }),
    }),
    cancel_job: tool({
      description: "Cancel a job for good and kill its running tasks. Only if a standalone session of its owner's, a message in the owner's sessions, the global note or the job's own intent calls for it, which you name. Not while a question of yours in the job's session, or in the session you name, waits for a reply, nor if someone has written there what this run was not given. But for the global note, you must have been shown all that was said in the job's session, and in the session you name: call query_job or query_session first if not.",
      inputSchema: z.object({ jobId: z.number().int(), because: z.union([ground, z.object({ intent: z.literal(true) })]), reason }),
      execute: async ({ jobId, because, reason }) => {
        const result = change("cancel_job", reason, (reason) => {
          const job = unfinished(jobId);
          if (typeof job === "string") return job;
          const refused = "intent" in because ? (job.intent.trim() ? null : `job ${jobId} has no intent`) : checkGround(because, job.user);
          if (refused) return refused;
          // The global note is the admins' word, whatever the owner said; on the owner's word, all of it counts.
          const wait = unsettled(job.sessionId) ?? ("globalNote" in because ? null : unseen(job.sessionId)) ?? ("intent" in because ? null : groundUnsettled(because));
          if (wait) return wait;
          // As when its owner cancels it: the counts wake a later run, which can fill the room it leaves.
          const cancelled = cancelJob(store, hooks.emit, jobId, { runId, reason });
          return { jobId, because, cancelled };
        });
        if (result.ok) hooks.killsWaiting();
        return result;
      },
    }),
    resolve_session: tool({
      description:
        "Answer a standalone session: 'done' if you did what it asks and nothing is left of it, 'lasting' if it stays in force (you then see it in every run until it ends), 'declined' if not. The reason is shown to the user as a message of the session, so send no other. Not while a question of yours there waits for a reply. Also to answer anew one that is done or declined, or, with 'lasting', one in force. A job's session gets no answer: write there with send_message.",
      inputSchema: z.object({
        sessionId: z.number().int(),
        status: z.enum(["done", "declined", "lasting"]),
        endsAt: time.nullable().optional().describe("When a lasting session ends by itself, if it does: an ISO 8601 time with its offset from UTC. For one in force, omit it to keep the end it has; null removes that."),
        reason,
      }),
      execute: async ({ sessionId, status, endsAt, reason }) =>
        change("resolve_session", reason, (reason) => {
          if (endsAt && status !== "lasting") return "only a lasting session has an end";
          const session = store.getSession(sessionId);
          if (!session) return `no session ${sessionId}`;
          if (session.jobId !== null) return `session ${sessionId} is job ${session.jobId}'s: it gets no answer; write there with send_message`;
          const keeps = endsAt === undefined && status === "lasting" && session.status === "lasting";
          const end = keeps ? session.endsAt : endsAt ? Date.parse(endsAt) : null;
          if (end !== null && end <= Date.now()) return `the end must be in the future; it is ${iso(Date.now())}`;
          const refused = mayNotWrite(sessionId);
          if (refused) return refused;
          if (!store.resolveSession(sessionId, status, reason, runId, end)) {
            return session.status === "lasting" ? `session ${sessionId} is in force: end it with end_session` : `session ${sessionId} is over: it is ${session.status}`;
          }
          store.addMessage(sessionId, { text: reason, runId });
          return { sessionId, status, ...(end === null ? {} : { endsAt: end, endsAtLocal: localTime(end) }) };
        }),
    }),
    end_session: tool({
      description: "End a lasting session because a later standalone session or a message of the same user, also one in this session since your answer, or the global note says so, which you name; not if someone has written in the session what this run was not given, and, but for the global note, not while a question of yours there or in the session you name waits for a reply, nor before you have been shown all that was said there (query_session, query_job). You are woken once more to undo what was set for it.",
      inputSchema: z.object({ sessionId: z.number().int(), because: ground, reason }),
      execute: async ({ sessionId, because, reason }) =>
        change("end_session", reason, (reason) => {
          const session = store.getSession(sessionId);
          if (session?.status !== "lasting") return `no lasting session ${sessionId}`;
          const refused = "sessionId" in because && because.sessionId <= sessionId ? `session ${because.sessionId} is not a later one` : checkGround(because, session.user);
          if (refused) return refused;
          // The global note needs no word from the user. But no run is given the messages of a session that has ended: all must be read before.
          const note = "globalNote" in because;
          const wait = groundUnsettled(because) ?? unsettled(sessionId, { evenIfAsked: note }) ?? (note ? null : unseen(sessionId));
          if (wait) return wait;
          // What the run that answered it was given, the answer has taken into account.
          if ("messageId" in because && store.wasRead(store.getMessage(because.messageId)!, session.runId!)) return `message ${because.messageId} is from before your answer`;
          store.endSession(sessionId, "ended", reason);
          hooks.emit({ type: "session_ended", sessionId, user: session.user });
          return { sessionId, because };
        }),
    }),
    send_message: tool({
      description:
        "Write to the user of a session: a job's owner in the job's session, or whoever started a standalone one. With question you ask for a reply and are woken when it comes; until then you can write nothing more there.",
      inputSchema: z.object({
        sessionId: z.number().int(),
        text: z.string().min(1).max(4000),
        question: z.boolean().describe("Whether you need a reply."),
        needsAction: z.boolean().optional().describe("Whether a person has to do something that you cannot, e.g. install a program on a machine. It then also goes out by mail. Not for a report, nor for a question."),
      }),
      // The text is also the reason on record.
      execute: async ({ sessionId, text, question, needsAction = false }) =>
        change("send_message", text, (text) => {
          const session = store.getSession(sessionId);
          if (!session) return `no session ${sessionId}`;
          const job = session.jobId !== null ? store.getJobSummary(session.jobId)! : undefined;
          const over = job ? !UNFINISHED_STATES.includes(job.state) : ["ended", "withdrawn"].includes(session.status!);
          if (question && over) return "nobody can reply there any more";
          const refused = mayNotWrite(sessionId);
          if (refused) return refused;
          return { messageId: store.addMessage(sessionId, { text, question, needsAction, runId }).id, sessionId, ...(job ? { jobId: job.id } : {}), question, ...(needsAction ? { needsAction } : {}) };
        }),
    }),
    set_machine_note: tool({
      description: "Replace a machine's note, or remove it with null. It is the admins' word and every user sees it: only for what an admin said about this machine, which you name: a message an admin wrote, a standalone session an admin started that still counts, or the global note. Only in place of the note as this run was shown it: if it has changed since, call query_state first. Not while a question of yours waits for a reply in the session of that word, nor if someone has written there what this run was not given, nor before you have been shown all that was said there.",
      inputSchema: z.object({
        machine: z.string(),
        replaces: z.string().nullable().describe("The note you replace, exactly as you were shown it; null if it has none."),
        note: z.string().min(1).max(4000).nullable(),
        because: ground,
        reason,
      }),
      execute: async ({ machine, replaces, note: text, because, reason }) =>
        change("set_machine_note", reason, () => {
          const before = store.getMachine(machine)?.note;
          if (before === undefined) return `no machine ${machine}`;
          // The admin's word, as for any change that is grounded: what this run was not given there may correct it.
          const refused = checkAdmin(because) ?? groundUnsettled(because);
          if (refused) return refused;
          // An admin may have changed it after the run was shown it, e.g. while the model thought.
          if (redact(before) !== (replaces ?? "") || !about.notes.has(noteKey(machine, before))) return "the note was changed meanwhile: look at it again";
          // As the website stores it.
          const note = text === null ? "" : redact(text.trim());
          store.updateMachine(machine, { note });
          about.notes.add(noteKey(machine, note));
          return { machine, note, noteBefore: redact(before), because };
        }),
    }),
    set_global_note: tool({
      description:
        "Replace the global note, or remove it with null. It is the admins' word about the whole cluster, every user sees it, and every run is given it: only for what an admin said, which you name: a message an admin wrote, or a standalone session an admin started that still counts. Only in place of the note as this run was shown it: if it has changed since, call query_state first. Not while a question of yours waits for a reply in the session of that word, nor if someone has written there what this run was not given, nor before you have been shown all that was said there. Keep what still holds; what is about one machine goes in its note.",
      inputSchema: z.object({
        replaces: z.string().nullable().describe("The note you replace, exactly as you were shown it; null if there is none."),
        note: z.string().min(1).max(8000).nullable(),
        because: ground,
        reason,
      }),
      execute: async ({ replaces, note: text, because, reason }) =>
        change("set_global_note", reason, () => {
          if ("globalNote" in because) return "the global note is no ground for changing itself: name what an admin said";
          const refused = checkAdmin(because) ?? groundUnsettled(because);
          if (refused) return refused;
          const before = store.getGlobalNote();
          // An admin may have changed it after the run was shown it, e.g. while the model thought.
          if (redact(before) !== (replaces ?? "") || !about.notes.has(noteKey(null, before))) return "the global note was changed meanwhile: look at it again (query_state)";
          const note = text === null ? "" : redact(text.trim());
          store.setGlobalNote(note);
          about.notes.add(noteKey(null, note));
          return { note, noteBefore: redact(before), because };
        }),
    }),
    schedule_wakeup: tool({
      description:
        "Be woken at a time, e.g. when a rule begins or ends to apply: once (at), or again and again (repeat) at a time of day in the cluster's time zone, every day or on some weekdays, until you cancel it. Give one of the two.",
      inputSchema: z.object({
        at: time.optional().describe("Once: an ISO 8601 time with its offset from UTC."),
        repeat: z
          .object({
            at: z.string().describe("A time of day, HH:MM on a 24-hour clock, as the cluster's clocks show it; daylight saving time is taken into account."),
            days: z.array(z.enum(WEEKDAYS)).min(1).optional().describe("The weekdays; omit for every day."),
          })
          .optional(),
        note: z.string().min(1).describe('The rule it is for, with its hours, e.g. "session 3: nobody on epyc-020 from 22:00 to 06:00"; you will see it.'),
        reason,
      }),
      execute: async ({ at: once, repeat: given, note: text, reason }) =>
        change("schedule_wakeup", reason, (reason) => {
          if ((once === undefined) === (given === undefined)) return "give either at, for once, or repeat";
          const repeat: Repeat | null = given ? { at: given.at, days: given.days ? [...new Set(given.days)] : null } : null;
          if (repeat && !isTimeOfDay(repeat.at)) return `repeat.at must be a time of day such as 18:00, not ${repeat.at}`;
          const at = repeat ? nextDue(repeat, Date.now(), headTimeZone()) : Date.parse(once!);
          if (at <= Date.now()) return `the time must be in the future; it is ${iso(Date.now())}`;
          const note = redact(text);
          return { wakeupId: store.addWakeup({ at, repeat, note, reason, runId }), ...(repeat ? { repeat } : {}), at, atLocal: localTime(at), note };
        }),
    }),
    cancel_wakeup: tool({
      description: "Cancel a pending wake-up; one that repeats is then not due again.",
      inputSchema: z.object({ wakeupId: z.number().int(), reason }),
      execute: async ({ wakeupId, reason }) =>
        change("cancel_wakeup", reason, () => (store.cancelWakeup(wakeupId) ? { wakeupId } : `no pending wake-up ${wakeupId}`)),
    }),
  };
  for (const t of Object.values(tools) as { execute?: (...args: unknown[]) => unknown }[]) {
    const execute = t.execute!;
    t.execute = async (...args) => {
      signal.throwIfAborted();
      try {
        return redact(await execute(...args));
      } catch (e) {
        throw new Error(redact((e as Error).message));
      }
    };
  }
  return tools;
}
