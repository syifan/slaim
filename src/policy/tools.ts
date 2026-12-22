import { tool } from "ai";
import { z } from "zod";
import { TASK_STATES, UNFINISHED_STATES, admits, limits, userKey, type JobSummary, type Machine, type Message, type Session, type Store } from "../db.ts";
import { WEEKDAYS, headTimeZone, isTimeOfDay, nextDue, type Repeat } from "../recurrence.ts";
import { matches } from "../scheduler.ts";
import { cancelJob, type PolicyEvent } from "./events.ts";
import type { Redact } from "./redact.ts";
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
function conversation(store: Store, sessionId: number, total: number, named: number[] = [], shown?: Set<number>, limit = SHOWN_MESSAGES) {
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

/** A job as the agent sees it, without what was said about it. */
const jobState = (store: Store, j: JobSummary) => ({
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
  /** How many of its tasks are in each machine's queue: the machines with the most. */
  ...(j.pendingOn.length ? { pendingOn: Object.fromEntries(j.pendingOn.slice(0, SHOWN_PLACES).map((p) => [p.machine, p.tasks])) } : {}),
  ...(j.pendingOn.length > SHOWN_PLACES ? { pendingOnOtherMachines: others(j.pendingOn.slice(SHOWN_PLACES)) } : {}),
  perTask: j.taskResources,
  minutesPerTask: minutesPerTask(store, j.id),
  constraints: { os: j.os, arch: j.arch, labels: j.labels },
  submittedAt: iso(j.createdAt),
  /** In its session, the intent among them. */
  messages: j.messages,
  awaitingReply: j.awaitingReply,
});

/** A job as the agent sees it in lists: with its intent. If that is all that was said about it, its session is added to `shown`. */
const listedJob = (store: Store, j: JobSummary, shown?: Set<number>) => {
  if (j.messages === (j.intent ? 1 : 0)) shown?.add(j.sessionId);
  return { ...jobState(store, j), intent: j.intent };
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
function concernedJob(store: Store, j: JobSummary, about: Concerned) {
  if (!about.jobs.get(j.id)) return { ...jobState(store, j), ...conversation(store, j.sessionId, j.messages, about.messages, about.shown) };
  return { ...jobState(store, j), name: LEFT_OUT, intent: LEFT_OUT };
}

/** What tasks of a job may use of a machine at most: its size with its caps, and its free disk of the moment. */
const size = (m: Machine) => {
  const l = limits(m);
  return { cores: l.cores, memoryMb: Math.round(l.memoryMb), gpus: l.gpus, freeDiskMb: Math.round(l.diskMb) };
};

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

/** A compact picture of the cluster for the agent, with the jobs and sessions that its events are about, whether or not they are listed anyway. */
export function snapshot(store: Store, about: Concerned = concernedWith()) {
  const running = store.runningTasks();
  const queues = store.queues();
  const has = work(store);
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
        ...size(m),
        runningTasks: here.length,
        coresInUse: here.reduce((n, t) => n + t.cores, 0),
        measuredLoad: m.load1,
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
    activeJobs: [...jobs.values()].map((j) => (about.jobs.has(j.id) ? concernedJob(store, j, about) : listedJob(store, j, about.shown))),
    users: store.listUsers().map((u) => ({ login: u.login, isAdmin: u.isAdmin })),
    /** Standalone ones: the newest, if there are many, and those that the events are about. */
    openSessions: [...open.values()].map((s) => sessionState(store, s, about)),
    /** Standalone ones that the events are about, e.g. as a message came while you answered. */
    ...(answered.length ? { answeredSessions: answered } : {}),
  };
}

/** `query_job` tells how long the tasks of this many of a job's programs took, those with the most tasks that succeeded. */
const DURATION_PROGRAMS = 10;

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
 * has no API keys in it. `about` is what the run's prompt was made with.
 */
export function agentTools(store: Store, runId: number, redact: Redact, signal: AbortSignal, about: Concerned, hooks: AgentHooks) {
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
  const changeQueues = (action: string, why: string, apply: () => object[] | string) => {
    const result = store.transaction(() => {
      const changes = apply();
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
        "The current state, as in the prompt: the global note, machines with their queues, unfinished jobs, standalone sessions in force and open, wake-ups and users.",
      inputSchema: z.object({}),
      execute: async () => {
        const globalNote = store.getGlobalNote();
        about.queriedNotes.add(noteKey(null, globalNote));
        return { globalNote, ...snapshot(store, concernedWith(about.queried, about.queriedNotes)) };
      },
    }),
    list_jobs: tool({
      description: `All unfinished jobs, or one user's, by id: ${LISTED_JOBS} at a time, with the fields of activeJobs. For the next page pass the last id as afterId.`,
      inputSchema: z.object({ user: z.string().optional(), afterId: z.number().int().optional() }),
      execute: async ({ user, afterId = 0 }) => ({
        /** On all pages together. */
        total: store.countJobs({ state: "unfinished", user }),
        jobs: store.unfinishedJobsAfter(afterId, user, LISTED_JOBS).map((j) => listedJob(store, j, about.queried)),
      }),
    }),
    query_job: tool({
      description: `One job in detail, with its session (its first and the latest ${QUERIED_MESSAGES} messages), how long its tasks that succeeded took, by program, and up to 50 of its tasks in the given state, each with how long it ran (durationMs) or runs so far (runningForMs).`,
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
          machine: t.machine,
          index: t.idx,
          ...(t.state === "pending" ? { enqueuedAt: iso(t.enqueuedAt!) } : {}),
          attempt: t.attempt,
          cores: t.cores,
          memoryMb: t.memoryMb,
          gpus: t.gpus,
          diskMb: t.diskMb,
          ...(t.estimateMinutes === null ? {} : { estimateMinutes: t.estimateMinutes }),
          exitCode: t.exitCode,
          peakMemoryMb: t.peakMemoryMb,
          ...(t.startedAt === null ? {} : t.finishedAt !== null ? { durationMs: t.finishedAt - t.startedAt } : t.state === "running" ? { runningForMs: now - t.startedAt } : {}),
        }));
        /** Of its tasks that succeeded. */
        const durations = store.taskDurations(jobId, DURATION_PROGRAMS);
        const { intent: _, ...fields } = job;
        if (about.jobs.get(jobId)) return { job: { ...fields, name: LEFT_OUT, intent: LEFT_OUT }, durations, tasks };
        return { job: fields, ...conversation(store, job.sessionId, job.messages, [], about.queried, QUERIED_MESSAGES), durations, tasks };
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
      description: `One machine's queue in its order, as runs of tasks of one job that follow each other (their indices, what each declares at most, since when they wait), ${QUEUE_RUNS} runs at a time; and its running tasks by job. If more follow, the answer says how many tasks (tasksNotShown) and gives next: call again with after set to it for the runs that follow. A task keeps its position while it waits, so a later call shows tasks added or moved to the end meanwhile (a task moved there may show twice), but not those moved to the front, and no longer those that left the queue; for a fresh view, start again without after.`,
      inputSchema: z.object({
        machine: z.string(),
        after: z.number().int().optional().describe("Go on from an earlier answer: its next."),
      }),
      execute: async ({ machine: name, after }) => {
        const m = store.getMachine(name);
        if (!m) return fail(`no machine ${name}`);
        const { tasks, runs, tasksNotShown, next } = store.queueOrder(name, QUEUE_RUNS, after);
        const running = Map.groupBy(store.runningTasks(name), (t) => t.jobId);
        return {
          machine: name,
          status: m.draining ? "draining" : m.status,
          ...size(m),
          measuredLoad: m.load1,
          freeMemoryMb: m.freeMemoryMb,
          queuedTasks: tasks,
          queue: runs.map((r) => ({ ...r, since: iso(r.since) })),
          ...(next !== null ? { tasksNotShown, next } : {}),
          running: [...running].map(([jobId, tasks]) => ({ jobId, tasks: tasks.length, cores: tasks.reduce((n, t) => n + t.cores, 0) })),
        };
      },
    }),
    enqueue: tool({
      description:
        "Put queued tasks in machines' queues; the dispatcher starts the tasks in a machine's queue in its order as soon as they fit there, and one that fits now goes before one ahead of it that does not. Each entry takes up to count of a job's queued tasks, in submission order (within firstIndex to lastIndex, if given), to the end of the machine's queue. An entry is refused if the job's tasks could never run on the machine: another OS, architecture or labels, or more cores, memory or GPUs than it has (its caps included); then pick another machine. Tasks that only do not fit at the moment are taken and wait, also for free disk, which counts only when a task starts. Not for a job its owner holds. The answer also tells how much work each machine that got tasks now has (machines), as the state does.",
      inputSchema: z.object({
        entries: z
          .array(
            z.object({
              machine: z.string(),
              jobId: z.number().int(),
              count: z.number().int().min(1).describe("At most this many."),
              firstIndex: z.number().int().min(0).optional().describe("Only tasks with at least this index."),
              lastIndex: z.number().int().min(0).optional().describe("Only tasks with at most this index."),
            }),
          )
          .min(1),
        reason,
      }),
      execute: async ({ entries, reason }) => {
        // One log entry per entry, so that each job's page has its own.
        const results: ({ machine: string; jobId: number } & ReturnType<typeof change>)[] = [];
        try {
          for (const { machine: name, jobId, count, firstIndex, lastIndex } of entries) {
            results.push({
              machine: name,
              jobId,
              ...change("enqueue", reason, () => {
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
                const fit = admits(m);
                const range = { jobId, firstIndex, lastIndex, fit };
                const tasks = store.enqueue({ machine: name, count, ...range });
                const tooLarge = tasks < count ? store.countTooLarge(range) : 0;
                const { cores, memoryMb, gpus } = size(m);
                const has = `${name} has ${cores} cores, ${memoryMb} MB of memory and ${gpus} GPUs`;
                if (tasks === 0) {
                  if (tooLarge) return `the queued tasks of job ${jobId} need more than ${has}`;
                  const finished = unfinished(jobId);
                  return typeof finished === "string" ? finished : `job ${jobId} has no queued tasks${firstIndex ?? lastIndex ? " in that range" : ""}`;
                }
                return { machine: name, jobId, tasks, ...(tooLarge ? { tooLarge, why: `${tooLarge} of its queued tasks need more than ${has}: they stay queued` } : {}) };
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
        "Take pending tasks out of machines' queues, back to the global queue, where they wait until you put them in a queue again: of one machine or of all, of one job or of all, but not all of every machine; with count (and a machine) only that many, from the end of its queue. Running tasks go on.",
      inputSchema: z.object({
        machine: z.string().optional(),
        jobId: z.number().int().optional(),
        count: z.number().int().min(1).optional(),
        reason,
      }),
      execute: async ({ machine, jobId, count, reason }) =>
        changeQueues("dequeue", reason, () => {
          if (machine === undefined && jobId === undefined) return "name a machine, a job or both";
          if (count !== undefined && machine === undefined) return "count needs a machine: it takes tasks from the end of its queue";
          if (machine !== undefined && !store.getMachine(machine)) return `no machine ${machine}`;
          const changes = store.dequeue({ machine, jobId, count });
          return changes.length ? changes : `no pending tasks${jobId === undefined ? "" : ` of job ${jobId}`}${machine === undefined ? "" : ` in ${machine}'s queue`}`;
        }),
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
        const result = change("cancel_job", reason, () => {
          const job = unfinished(jobId);
          if (typeof job === "string") return job;
          const refused = "intent" in because ? (job.intent.trim() ? null : `job ${jobId} has no intent`) : checkGround(because, job.user);
          if (refused) return refused;
          // The global note is the admins' word, whatever the owner said; on the owner's word, all of it counts.
          const wait = unsettled(job.sessionId) ?? ("globalNote" in because ? null : unseen(job.sessionId)) ?? ("intent" in because ? null : groundUnsettled(because));
          if (wait) return wait;
          // As when its owner cancels it: the counts wake a later run, which can fill the room it leaves.
          const cancelled = cancelJob(store, hooks.emit, jobId);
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
          // The engine looks for new events after each run.
          store.addAgentEvent({ type: "session_ended", sessionId, user: session.user });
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
      }),
      // The text is also the reason on record.
      execute: async ({ sessionId, text, question }) =>
        change("send_message", text, (text) => {
          const session = store.getSession(sessionId);
          if (!session) return `no session ${sessionId}`;
          const job = session.jobId !== null ? store.getJobSummary(session.jobId)! : undefined;
          const over = job ? !UNFINISHED_STATES.includes(job.state) : ["ended", "withdrawn"].includes(session.status!);
          if (question && over) return "nobody can reply there any more";
          const refused = mayNotWrite(sessionId);
          if (refused) return refused;
          return { messageId: store.addMessage(sessionId, { text, question, runId }).id, sessionId, ...(job ? { jobId: job.id } : {}), question };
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
        note: z.string().min(1).describe('The rule it is for, with its hours, e.g. "session 3: nobody on marin-5 from 22:00 to 06:00"; you will see it.'),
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
