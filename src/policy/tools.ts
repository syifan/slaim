import { tool } from "ai";
import { z } from "zod";
import { UNFINISHED_STATES, capacity, userKey, type JobSummary, type Message, type Session, type Store } from "../db.ts";
import { matches } from "../scheduler.ts";
import type { Redact } from "./redact.ts";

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

/** A job as the agent sees it, without what was said about it. */
const jobState = (j: JobSummary) => ({
  id: j.id,
  user: j.user,
  name: j.name,
  sessionId: j.sessionId,
  priority: j.priority,
  state: j.state,
  /** `waiting`: for your first decision. */
  yourHold: j.agentHold && { ...j.agentHold, since: iso(j.agentHold.since) },
  machines: j.machines ?? "any",
  ...(j.machinesReason ? { machinesReason: j.machinesReason } : {}),
  /** Until its owner starts it. */
  heldByOwner: j.held,
  /** Its owner may add tasks to it later. */
  acceptsTasks: j.acceptsTasks,
  taskCounts: j.taskCounts,
  perTask: j.taskResources,
  constraints: { os: j.os, arch: j.arch, labels: j.labels },
  submittedAt: iso(j.createdAt),
  /** In its session, the intent among them. */
  messages: j.messages,
  awaitingReply: j.awaitingReply,
});

/** A job as the agent sees it in lists: with its intent. If that is all that was said about it, its session is added to `shown`. */
const listedJob = (j: JobSummary, shown?: Set<number>) => {
  if (j.messages === (j.intent ? 1 : 0)) shown?.add(j.sessionId);
  return { ...jobState(j), intent: j.intent };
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
  if (!about.jobs.get(j.id)) return { ...jobState(j), ...conversation(store, j.sessionId, j.messages, about.messages, about.shown) };
  return { ...jobState(j), name: LEFT_OUT, intent: LEFT_OUT, ...(j.machinesReason ? { machinesReason: LEFT_OUT } : {}) };
}

/** A compact picture of the cluster for the agent, with the jobs and sessions that its events are about, whether or not they are listed anyway. */
export function snapshot(store: Store, about: Concerned = concernedWith()) {
  const running = store.runningTasks();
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
    pendingWakeups: store.pendingWakeups().map((w) => ({ id: w.id, at: iso(w.at), atLocal: localTime(w.at), note: w.note, reason: w.reason })),
    machines: store.listMachines().map((m) => {
      const here = running.filter((t) => t.machine === m.name);
      about.notes.add(noteKey(m.name, m.note));
      return {
        name: m.name,
        status: m.draining ? "draining" : m.status,
        /** The admins' word. */
        ...(m.note ? { note: m.note } : {}),
        /** By you. */
        ...(m.paused ? { paused: { since: iso(m.paused.since), reason: m.paused.reason } } : {}),
        os: m.os,
        arch: m.arch,
        labels: m.labels,
        preference: m.preference,
        cores: capacity(m).cores,
        memoryMb: Math.round(capacity(m).memoryMb),
        gpus: capacity(m).gpus,
        runningTasks: here.length,
        coresInUse: here.reduce((n, t) => n + t.cores, 0),
        measuredLoad: m.load1,
      };
    }),
    unfinishedJobs,
    unfinishedJobsNotListed: unfinishedJobs - [...jobs.values()].filter((j) => UNFINISHED_STATES.includes(j.state)).length,
    /** The newest of them, if there are many, and those that the events are about, finished or not. */
    activeJobs: [...jobs.values()].map((j) => (about.jobs.has(j.id) ? concernedJob(store, j, about) : listedJob(j, about.shown))),
    users: store.listUsers().map((u) => ({ login: u.login, isAdmin: u.isAdmin, quotaCores: u.quotaCores })),
    reservations: store.activeReservations().map((r) => ({
      id: r.id,
      machine: r.machine,
      user: r.user,
      startsAt: iso(r.startsAt),
      endsAt: iso(r.endsAt),
      reason: r.reason,
    })),
    schedulerParams: store.getParams(),
    /** Standalone ones: the newest, if there are many, and those that the events are about. */
    openSessions: [...open.values()].map((s) => sessionState(store, s, about)),
    /** Standalone ones that the events are about, e.g. as a message came while you answered. */
    ...(answered.length ? { answeredSessions: answered } : {}),
  };
}

/**
 * The policy agent's whole reach. Every tool that changes something takes a
 * reason and writes it to the agent log of the current run. The tools say
 * which jobs may start, where and in which order; none places a task, runs a
 * command or reads a file. Once the run is stopped (`signal`) they do nothing any more. What
 * they return to the model has no API keys in it. `about` is what the run's
 * prompt was made with.
 */
export function agentTools(store: Store, runId: number, redact: Redact, signal: AbortSignal, about: Concerned) {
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

  const tools = {
    query_state: tool({
      description:
        "The current state, as in the prompt: the global note, machines, unfinished jobs, standalone sessions in force and open, wake-ups, users and quotas, reservations and scheduler parameters.",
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
        jobs: store.unfinishedJobsAfter(afterId, user, LISTED_JOBS).map((j) => listedJob(j, about.queried)),
      }),
    }),
    query_job: tool({
      description: `One job in detail, with its session (its first and the latest ${QUERIED_MESSAGES} messages) and up to 50 of its tasks in the given state.`,
      inputSchema: z.object({
        jobId: z.number().int(),
        taskState: z.enum(["pending", "running", "succeeded", "failed", "lost", "cancelled"]).optional(),
      }),
      execute: async ({ jobId, taskState }) => {
        const job = store.getJobSummary(jobId);
        if (!job) return fail(`no job ${jobId}`);
        const tasks = store.listTasks({ jobId, state: taskState, limit: 50 }).map((t) => ({
          id: t.id,
          command: t.command,
          state: t.state,
          machine: t.machine,
          cores: t.cores,
          memoryMb: t.memoryMb,
          gpus: t.gpus,
          diskMb: t.diskMb,
          exitCode: t.exitCode,
          peakMemoryMb: t.peakMemoryMb,
        }));
        const { intent: _, ...fields } = job;
        if (about.jobs.get(jobId)) return { job: { ...fields, name: LEFT_OUT, intent: LEFT_OUT, ...(job.machinesReason ? { machinesReason: LEFT_OUT } : {}) }, tasks };
        return { job: fields, ...conversation(store, job.sessionId, job.messages, [], about.queried, QUERIED_MESSAGES), tasks };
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
    release_jobs: tool({
      description:
        "Let jobs start: your first decision about new ones, or the end of a hold. Their tasks then start as soon as there is room, so set a job's machines and priority in an earlier step.",
      inputSchema: z.object({ jobIds: z.array(z.number().int()).min(1), reason }),
      execute: async ({ jobIds, reason }) => {
        const results = [...new Set(jobIds)].map((jobId) => ({
          jobId,
          // One log entry per job, so that each job's page has its own.
          ...change("release_jobs", reason, (reason) => {
            const job = unfinished(jobId);
            if (typeof job === "string") return job;
            if (!job.agentHold) return `you do not hold job ${jobId}`;
            store.setAgentState(jobId, "released", reason, runId);
            return { jobId };
          }),
        }));
        return { ok: results.every((r) => r.ok), results };
      },
    }),
    hold_job: tool({
      description: "Keep a job's waiting tasks from starting until you release it; also a first decision. Running tasks go on. Nothing releases it but you: schedule a wake-up if that depends on time.",
      inputSchema: z.object({ jobId: z.number().int(), reason }),
      execute: async ({ jobId, reason }) =>
        change("hold_job", reason, (reason) => {
          const job = unfinished(jobId);
          if (typeof job === "string") return job;
          store.setAgentState(jobId, "held", reason, runId);
          return { jobId };
        }),
    }),
    set_job_machines: tool({
      description: "Say on which machines a job's tasks may start from now on: a list of names, or null for any machine. Running tasks stay where they are. Does not release the job.",
      inputSchema: z.object({ jobId: z.number().int(), machines: z.array(z.string()).min(1).nullable(), reason }),
      execute: async ({ jobId, machines, reason }) =>
        change("set_job_machines", reason, (reason) => {
          const job = unfinished(jobId);
          if (typeof job === "string") return job;
          const names = machines && [...new Set(machines)];
          const known = store.listMachines();
          const unknown = names?.filter((n) => !known.some((m) => m.name === n)) ?? [];
          if (unknown.length > 0) return `no machine ${unknown.join(", ")}`;
          if (names && !known.some((m) => names.includes(m.name) && matches(m, job))) {
            return `job ${jobId} could never start: none of these machines has the OS, architecture and labels it asks for`;
          }
          store.setJobMachines(jobId, names, reason);
          return { jobId, machines: names, before: job.machines };
        }),
    }),
    cancel_job: tool({
      description: "Cancel a job for good and kill its running tasks. Only if a standalone session of its owner's, a message in the owner's sessions, the global note or the job's own intent calls for it, which you name. Not while a question of yours in the job's session, or in the session you name, waits for a reply, nor if someone has written there what this run was not given. But for the global note, you must have been shown all that was said in the job's session, and in the session you name: call query_job or query_session first if not.",
      inputSchema: z.object({ jobId: z.number().int(), because: z.union([ground, z.object({ intent: z.literal(true) })]), reason }),
      execute: async ({ jobId, because, reason }) =>
        change("cancel_job", reason, () => {
          const job = unfinished(jobId);
          if (typeof job === "string") return job;
          const refused = "intent" in because ? (job.intent.trim() ? null : `job ${jobId} has no intent`) : checkGround(because, job.user);
          if (refused) return refused;
          // The global note is the admins' word, whatever the owner said; on the owner's word, all of it counts.
          const wait = unsettled(job.sessionId) ?? ("globalNote" in because ? null : unseen(job.sessionId)) ?? ("intent" in because ? null : groundUnsettled(because));
          if (wait) return wait;
          store.cancelJob(jobId);
          return { jobId, because };
        }),
    }),
    set_job_priority: tool({
      description: "Set a job's priority (-100 to 100, default 0). Higher runs first.",
      inputSchema: z.object({ jobId: z.number().int(), priority: z.number().int().min(-100).max(100), reason }),
      execute: async ({ jobId, priority, reason }) =>
        change("set_job_priority", reason, () => {
          const before = store.getJob(jobId)?.priority;
          if (!store.setJobPriority(jobId, priority)) return `no job ${jobId}`;
          return { jobId, priority, before };
        }),
    }),
    create_reservation: tool({
      description:
        "Reserve a machine for one user's exclusive use during a time window. While the window is open, only that user's tasks are placed there; tasks already running there are not stopped.",
      inputSchema: z.object({
        machine: z.string(),
        user: z.string(),
        startsAt: z.iso.datetime({ offset: true }).optional().describe("ISO 8601 time; omit to start now."),
        endsAt: z.iso.datetime({ offset: true }).describe("ISO 8601 time."),
        reason,
      }),
      execute: async ({ machine, user, startsAt: from, endsAt: until, reason }) =>
        change("create_reservation", reason, (reason) => {
          const startsAt = from ? Date.parse(from) : Date.now();
          const endsAt = Date.parse(until);
          if (!store.getMachine(machine)) return `no machine ${machine}`;
          const owner = store.getUser(user);
          if (!owner) return `no user ${user}`;
          if (endsAt <= startsAt || endsAt <= Date.now()) return "the window must end after it starts and in the future";
          const clash = store
            .activeReservations()
            .find((r) => r.machine === machine && userKey(r.user) !== userKey(owner.login) && r.startsAt < endsAt && startsAt < r.endsAt);
          if (clash) return `overlaps reservation ${clash.id} of ${clash.user}`;
          const reservationId = store.addReservation({ machine, user: owner.login, startsAt, endsAt, reason });
          return { reservationId, machine, user: owner.login, startsAt, endsAt };
        }),
    }),
    cancel_reservation: tool({
      description: "Cancel a reservation that has not ended.",
      inputSchema: z.object({ reservationId: z.number().int(), reason }),
      execute: async ({ reservationId, reason }) =>
        change("cancel_reservation", reason, () =>
          store.cancelReservation(reservationId) ? { reservationId } : `no active reservation ${reservationId}`,
        ),
    }),
    set_machine_preference: tool({
      description: "Set how eagerly a machine is used (integer, default 0). A task goes to the fitting machine with the highest preference.",
      inputSchema: z.object({ machine: z.string(), preference: z.number().int().min(-100).max(100), reason }),
      execute: async ({ machine, preference, reason }) =>
        change("set_machine_preference", reason, () => {
          const before = store.getMachine(machine)?.preference;
          if (before === undefined) return `no machine ${machine}`;
          store.updateMachine(machine, { preference });
          return { machine, preference, before };
        }),
    }),
    set_user_quota: tool({
      description: "Limit the total cores a user's running tasks may hold, or pass null to lift the limit.",
      inputSchema: z.object({ user: z.string(), maxCores: z.number().positive().nullable(), reason }),
      execute: async ({ user, maxCores, reason }) =>
        change("set_user_quota", reason, () => {
          const u = store.getUser(user);
          if (!u) return `no user ${user}`;
          store.setUserQuota(u.login, maxCores);
          return { user: u.login, maxCores, before: u.quotaCores };
        }),
    }),
    set_scheduler_params: tool({
      description:
        "Tune memory learning. slowStartTasks: tasks of a program with unknown memory use that may run at once. slowStartProbeSeconds: how long such a task must run before its memory use counts as known. memoryMargin: observed peaks are booked with this factor on top. maxLoadFactor and loadToleranceCores: a machine counts as full when its measured load exceeds cores × maxLoadFactor + loadToleranceCores.",
      inputSchema: z.object({
        slowStartTasks: z.number().int().min(1).optional(),
        slowStartProbeSeconds: z.number().min(0).optional(),
        memoryMargin: z.number().min(1).max(10).optional(),
        maxLoadFactor: z.number().positive().optional(),
        loadToleranceCores: z.number().min(0).optional(),
        reason,
      }),
      execute: async ({ reason, ...changes }) =>
        change("set_scheduler_params", reason, () => ({ before: store.getParams(), after: store.setParams(changes) })),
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
    pause_machine: tool({
      description: "Let no new tasks start on a machine, for anybody, until you resume it. Running ones finish. Nothing resumes it but you: schedule a wake-up if that depends on time.",
      inputSchema: z.object({ machine: z.string(), reason }),
      execute: async ({ machine, reason }) =>
        change("pause_machine", reason, (reason) => {
          if (!store.getMachine(machine)) return `no machine ${machine}`;
          store.pauseMachine(machine, reason);
          return { machine };
        }),
    }),
    resume_machine: tool({
      description: "Let tasks start again on a machine that you paused.",
      inputSchema: z.object({ machine: z.string(), reason }),
      execute: async ({ machine, reason }) =>
        change("resume_machine", reason, () => {
          if (!store.getMachine(machine)?.paused) return `you have not paused a machine ${machine}`;
          store.pauseMachine(machine, null);
          return { machine };
        }),
    }),
    schedule_wakeup: tool({
      description: "Be woken at a time, e.g. when a rule begins or ends to apply. Once: schedule the next one when it fires.",
      inputSchema: z.object({ at: time.describe("ISO 8601 time with its offset from UTC."), note: z.string().min(1).describe("What to do then; you will see it."), reason }),
      execute: async ({ at: from, note: text, reason }) =>
        change("schedule_wakeup", reason, (reason) => {
          const at = Date.parse(from);
          if (at <= Date.now()) return `the time must be in the future; it is ${iso(Date.now())}`;
          const note = redact(text);
          return { wakeupId: store.addWakeup({ at, note, reason, runId }), at, atLocal: localTime(at), note };
        }),
    }),
    cancel_wakeup: tool({
      description: "Cancel a pending wake-up.",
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
