import { tool } from "ai";
import { z } from "zod";
import { UNFINISHED_STATES, capacity, userKey, type JobSummary, type Message, type Request, type Store, type Subject } from "../db.ts";
import { matches } from "../scheduler.ts";
import type { Redact } from "./redact.ts";

const reason = z.string().min(1).describe("Why you make this change. Shown to users and admins.");
const time = z.iso.datetime({ offset: true });
/** What the model says calls for a change that takes something from a user. The tools check that it exists and may count, not what its text says. */
const ground = z.union([z.object({ requestId: z.number().int() }), z.object({ messageId: z.number().int() }), z.object({ policyId: z.number().int() })]);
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

/** The agent is shown this many messages of a conversation, the latest. */
const SHOWN_MESSAGES = 20;

/** `query_job` and `query_request` show this many messages, the latest. */
const QUERIED_MESSAGES = 1000;

/** How a conversation is named in `Concerned.shown`. */
const key = (of: Subject) => ("jobId" in of ? `job ${of.jobId}` : `request ${of.requestId}`);

const inConversation = (of: Subject) => ("jobId" in of ? { job: of.jobId } : { request: of.requestId });

/**
 * What was said after the opening words, oldest first; nothing if that is
 * nothing. Of a long conversation the latest, and before them those that the
 * events name (`named`): the run counts as having been given them. A
 * conversation shown whole, with its opening words, is added to `shown`.
 */
function conversation(store: Store, of: Subject, total: number, named: number[] = [], shown?: Set<string>, limit = SHOWN_MESSAGES) {
  if (total === 0) return (shown?.add(key(of)), {});
  const latest = store.listMessages({ ...inConversation(of), latest: true, limit });
  const earlier = named
    .filter((id) => id < latest[0]!.id)
    .sort((a, b) => a - b)
    .map((id) => store.getMessage(id)!)
    .filter((m) => ("jobId" in of ? m.jobId === of.jobId : m.requestId === of.requestId));
  const messages = [...earlier, ...latest].map((m) => ({
    id: m.id,
    from: m.author ?? "you",
    at: iso(m.at),
    text: m.text,
    ...(m.question ? { question: true } : {}),
  }));
  if (messages.length === total) shown?.add(key(of));
  return { conversation: messages, ...(total > messages.length ? { earlierMessagesNotShown: total - messages.length } : {}) };
}

/** A request with what was said about it. */
export const requestState = (store: Store, r: Request, about?: Concerned) => ({
  id: r.id,
  user: r.user,
  text: r.text,
  submittedAt: iso(r.createdAt),
  ...conversation(store, { requestId: r.id }, r.messages, about?.messages, about?.shown),
  awaitingReply: r.awaitingReply,
});

/** A job as the agent sees it in lists. Of one without messages that is all that was said: it is added to `shown`. */
const jobState = (j: JobSummary, shown?: Set<string>) => (j.messages === 0 && shown?.add(key({ jobId: j.id })), {
  id: j.id,
  user: j.user,
  name: j.name,
  intent: j.intent,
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
  /** Said about it after its intent. */
  messages: j.messages,
  awaitingReply: j.awaitingReply,
});

/** The state lists this many unfinished jobs, the newest, besides those that are asked for; `list_jobs` as many at a time. */
const LISTED_JOBS = 200;
/** And this many open requests, the same way. */
const LISTED_REQUESTS = 100;

/** The jobs and requests that a run's events are about, each with whether its texts are left out of the prompt. */
export interface Concerned {
  jobs: Map<number, boolean>;
  requests: Map<number, boolean>;
  /** The messages that the events name. */
  messages: number[];
  /** The conversations that the run has been shown whole, as `key` names them: in its prompt, or by a tool in an earlier step. */
  shown: Set<string>;
  /** Those that tools of the current step show. The model sees them only in its next step: `stepEnded` adds them to `shown`. */
  queried: Set<string>;
}

export const concernedWith = (shown = new Set<string>()): Concerned => ({ jobs: new Map(), requests: new Map(), messages: [], shown, queried: new Set() });

/** Call when a step of the run has ended: what its tools showed, the model has seen now. */
export function stepEnded(about: Concerned): void {
  for (const k of about.queried) about.shown.add(k);
  about.queried.clear();
}

/** A job that the events are about, as the agent sees it. */
function concernedJob(store: Store, j: JobSummary, about: Concerned) {
  if (!about.jobs.get(j.id)) return { ...jobState(j), ...conversation(store, { jobId: j.id }, j.messages, about.messages, about.shown) };
  return { ...jobState(j), name: LEFT_OUT, intent: LEFT_OUT, ...(j.machinesReason ? { machinesReason: LEFT_OUT } : {}) };
}

/** A compact picture of the cluster for the agent, with the jobs and requests that its events are about, whether or not they are listed anyway. */
export function snapshot(store: Store, about: Concerned = concernedWith()) {
  const running = store.runningTasks();
  const jobs = new Map(store.listJobs({ state: "unfinished", limit: LISTED_JOBS }).map((j) => [j.id, j]));
  for (const id of about.jobs.keys()) {
    const job = jobs.get(id) ?? store.getJobSummary(id);
    if (job) jobs.set(id, job);
  }
  const open = new Map(store.listRequests({ status: "open", limit: LISTED_REQUESTS }).map((r) => [r.id, r]));
  const answered = [...about.requests].flatMap(([id, leftOut]) => {
    const r = store.getRequest(id);
    if (r?.status === "open") open.set(id, r);
    if (r?.status !== "done" && r?.status !== "declined") return [];
    return leftOut
      ? { id, user: r.user, status: r.status, text: LEFT_OUT }
      : { ...requestState(store, r, about), status: r.status, yourAnswer: r.resolution };
  });
  const unfinishedJobs = store.countJobs({ state: "unfinished" });
  return {
    now: iso(Date.now()),
    nowLocal: localTime(Date.now()),
    /** In force until they end; `text` is the user's. */
    lastingRequests: store.lastingRequests().map((r) => ({
      ...requestState(store, r, about),
      yourAnswer: r.resolution,
      endsAt: r.endsAt === null ? null : iso(r.endsAt),
    })),
    pendingWakeups: store.pendingWakeups().map((w) => ({ id: w.id, at: iso(w.at), atLocal: localTime(w.at), note: w.note, reason: w.reason })),
    machines: store.listMachines().map((m) => {
      const here = running.filter((t) => t.machine === m.name);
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
    activeJobs: [...jobs.values()].map((j) => (about.jobs.has(j.id) ? concernedJob(store, j, about) : jobState(j, about.shown))),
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
    /** The newest, if there are many, and those that the events are about. */
    openRequests: [...open.values()].map((r) => requestState(store, r, about)),
    /** Those that the events are about, e.g. as a message came while you answered. */
    ...(answered.length ? { answeredRequests: answered } : {}),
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

  /** Checks that what is said to call for a change to a job or a request of `user` exists and may count for it; a message if not. Whether its text calls for the change is the model's judgment. */
  const checkGround = (g: z.infer<typeof ground>, user: string): string | null => {
    if ("policyId" in g) return store.listPolicies().some((p) => p.id === g.policyId) ? null : `no policy ${g.policyId}`;
    if ("messageId" in g) {
      const message = said(g.messageId);
      if (typeof message === "string") return message;
      // Only its owner or an admin could write there.
      if (message.requestId !== null) return checkGround({ requestId: message.requestId }, user);
      const owner = store.getJob(message.jobId!)!.user;
      return userKey(owner) === userKey(user) ? null : `message ${g.messageId} is about a job of ${owner}: only what was said about ${user}'s own jobs and requests counts here`;
    }
    const request = store.getRequest(g.requestId);
    if (!request) return `no request ${g.requestId}`;
    if (userKey(request.user) !== userKey(user)) return `request ${g.requestId} is ${request.user}'s: only ${user}'s own requests and the admins' policies count here`;
    // Its end may have come before the monitor has marked it.
    if (request.status === "lasting" && request.endsAt !== null && request.endsAt <= Date.now()) return `request ${g.requestId} no longer counts: its end has come`;
    return ["open", "done", "lasting"].includes(request.status) ? null : `request ${g.requestId} no longer counts: it is ${request.status}`;
  };

  /** Whether the last word in a conversation is a question of the agent's; also where nobody can reply any more, as then it was never answered. */
  const unanswered = (of: Subject): boolean => store.listMessages({ ...inConversation(of), latest: true, limit: 1 })[0]?.question ?? false;

  /**
   * What cannot be undone checks this of each conversation that it is about or
   * named as its ground; a message if it must wait. A message that the run has
   * not read may say the opposite, also one that answers the question asked in
   * this run. `evenIfAsked` lifts the wait for an answer only, not for what
   * the run has not read.
   */
  const unsettled = (of: Subject, { evenIfAsked = false } = {}): string | null => {
    if (!evenIfAsked && unanswered(of)) return WAITS;
    if ("jobId" in of ? about.jobs.get(of.jobId) : about.requests.get(of.requestId)) return NOT_SHOWN;
    if (!store.hasUnread(of, runId)) return null;
    // No run is given the messages of a cancelled job any more.
    return "jobId" in of && store.getJob(of.jobId)!.cancelled ? `job ${of.jobId} was cancelled before you had read all that was said about it: that no longer counts` : NEWER;
  };

  /**
   * Also before something that cannot be undone, on the word of a user: a
   * message if the run has not been shown all that was said there, which may
   * have changed it. Of a job that is its intent, and its messages if it has any.
   */
  const unseen = (of: Subject): string | null => {
    if (about.shown.has(key(of))) return null;
    return `you have not been shown all that was said about ${key(of)} in this run, which may have changed it: call ${"jobId" in of ? "query_job" : "query_request"} first`;
  };

  /** The conversation that a ground is in, if any. */
  const groundSubject = (g: z.infer<typeof ground>): Subject | null => {
    if ("policyId" in g) return null;
    if ("requestId" in g) return g;
    const { jobId, requestId } = store.getMessage(g.messageId)!;
    return jobId !== null ? { jobId } : { requestId: requestId! };
  };

  /** What `unsettled` and `unseen` say of the conversation that a ground is in. */
  const groundUnsettled = (g: z.infer<typeof ground>): string | null => {
    const of = groundSubject(g);
    return of && (unsettled(of) ?? unseen(of));
  };

  /**
   * Every tool that writes into a conversation checks this first; a message if
   * it may not. After a question of the agent's own nothing goes there before
   * the reply: the question would no longer count as open, and what waits for
   * the reply would go ahead. Nor while a message there has not been given to
   * the run, e.g. a reply that came while it thought: what the run would write
   * is from before it.
   */
  const mayNotWrite = (to: Subject): string | null => (unanswered(to) ? WAITS : store.hasUnread(to, runId) ? NEWER : null);

  /** A machine's note is the admins' word: checks that one of them said what it is changed for. */
  const checkAdmin = (g: z.infer<typeof ground>): string | null => {
    if ("policyId" in g) return checkGround(g, "");
    const what = "messageId" in g ? said(g.messageId) : store.getRequest(g.requestId);
    if (typeof what === "string") return what;
    if (!what) return `no request ${(g as { requestId: number }).requestId}`;
    const author = "author" in what ? what.author! : what.user;
    return store.getUser(author)?.isAdmin ? null : `${author} is not an admin: only admins' words belong in a machine's note`;
  };

  const tools = {
    query_state: tool({
      description: "The current state, as in the prompt: machines, unfinished jobs, requests in force and open, wake-ups, users and quotas, reservations and scheduler parameters.",
      inputSchema: z.object({}),
      execute: async () => snapshot(store, concernedWith(about.queried)),
    }),
    list_jobs: tool({
      description: `All unfinished jobs, or one user's, by id: ${LISTED_JOBS} at a time, with the fields of activeJobs. For the next page pass the last id as afterId.`,
      inputSchema: z.object({ user: z.string().optional(), afterId: z.number().int().optional() }),
      execute: async ({ user, afterId = 0 }) => ({
        /** On all pages together. */
        total: store.countJobs({ state: "unfinished", user }),
        jobs: store.unfinishedJobsAfter(afterId, user, LISTED_JOBS).map((j) => jobState(j, about.queried)),
      }),
    }),
    query_job: tool({
      description: `One job in detail, with its conversation (the latest ${QUERIED_MESSAGES} messages) and up to 50 of its tasks in the given state.`,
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
        if (about.jobs.get(jobId)) return { job: { ...job, name: LEFT_OUT, intent: LEFT_OUT, ...(job.machinesReason ? { machinesReason: LEFT_OUT } : {}) }, tasks };
        return { job, ...conversation(store, { jobId }, job.messages, [], about.queried, QUERIED_MESSAGES), tasks };
      },
    }),
    query_request: tool({
      description: `One request, also one that is answered or over, with its conversation (the latest ${QUERIED_MESSAGES} messages).`,
      inputSchema: z.object({ requestId: z.number().int() }),
      execute: async ({ requestId }) => {
        const r = store.getRequest(requestId);
        if (!r) return fail(`no request ${requestId}`);
        const what = { id: r.id, user: r.user, status: r.status, submittedAt: iso(r.createdAt), endsAt: r.endsAt === null ? null : iso(r.endsAt) };
        // An answer may repeat the text.
        if (about.requests.get(requestId)) return { ...what, text: LEFT_OUT };
        return { ...what, text: r.text, yourAnswer: r.resolution, ...conversation(store, { requestId }, r.messages, [], about.queried, QUERIED_MESSAGES), awaitingReply: r.awaitingReply };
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
      description: "Cancel a job for good and kill its running tasks. Only if its owner's request, a message about the owner's jobs or requests, an admin policy or the job's own intent calls for it, which you name. Not while a question of yours about it, or in the conversation you name, waits for a reply, nor if someone has written there what this run was not given. But for a policy, you must have been shown all that was said about the job, and about a request or message you name: call query_job or query_request first if not.",
      inputSchema: z.object({ jobId: z.number().int(), because: z.union([ground, z.object({ intent: z.literal(true) })]), reason }),
      execute: async ({ jobId, because, reason }) =>
        change("cancel_job", reason, () => {
          const job = unfinished(jobId);
          if (typeof job === "string") return job;
          const refused = "intent" in because ? (job.intent.trim() ? null : `job ${jobId} has no intent`) : checkGround(because, job.user);
          if (refused) return refused;
          // A policy is the admins' word, whatever the owner said; on the owner's word, all of it counts.
          const wait = unsettled({ jobId }) ?? ("policyId" in because ? null : unseen({ jobId })) ?? ("intent" in because ? null : groundUnsettled(because));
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
    resolve_request: tool({
      description:
        "Answer a user's request: 'done' if you did what it asks and nothing is left of it, 'lasting' if it stays in force (you then see it in every run until it ends), 'declined' if not. The reason is shown to the user as a message of the conversation, so send no other. Not while a question of yours about it waits for a reply. Also to answer anew one that is done or declined, or, with 'lasting', one in force.",
      inputSchema: z.object({
        requestId: z.number().int(),
        status: z.enum(["done", "declined", "lasting"]),
        endsAt: time.nullable().optional().describe("When a lasting request ends by itself, if it does: an ISO 8601 time with its offset from UTC. For one in force, omit it to keep the end it has; null removes that."),
        reason,
      }),
      execute: async ({ requestId, status, endsAt, reason }) =>
        change("resolve_request", reason, (reason) => {
          if (endsAt && status !== "lasting") return "only a lasting request has an end";
          const request = store.getRequest(requestId);
          if (!request) return `no request ${requestId}`;
          const keeps = endsAt === undefined && status === "lasting" && request.status === "lasting";
          const end = keeps ? request.endsAt : endsAt ? Date.parse(endsAt) : null;
          if (end !== null && end <= Date.now()) return `the end must be in the future; it is ${iso(Date.now())}`;
          const refused = mayNotWrite({ requestId });
          if (refused) return refused;
          if (!store.resolveRequest(requestId, status, reason, runId, end)) {
            return request.status === "lasting" ? `request ${requestId} is in force: end it with end_request` : `request ${requestId} is over: it is ${request.status}`;
          }
          store.addMessage({ requestId }, { text: reason, runId });
          return { requestId, status, ...(end === null ? {} : { endsAt: end, endsAtLocal: localTime(end) }) };
        }),
    }),
    end_request: tool({
      description: "End a lasting request because a later request or message of the same user, also one about this request since your answer, or an admin policy says so, which you name; not if someone has written about the request what this run was not given, and, but for a policy, not while a question of yours about it or in the conversation you name waits for a reply, nor before you have been shown all that was said there (query_request, query_job). You are woken once more to undo what was set for it.",
      inputSchema: z.object({ requestId: z.number().int(), because: ground, reason }),
      execute: async ({ requestId, because, reason }) =>
        change("end_request", reason, (reason) => {
          const request = store.getRequest(requestId);
          if (request?.status !== "lasting") return `no lasting request ${requestId}`;
          const refused = "requestId" in because && because.requestId <= requestId ? `request ${because.requestId} is not a later one` : checkGround(because, request.user);
          if (refused) return refused;
          // A policy needs no word from the user. But no run is given the messages of a request that has ended: all must be read before.
          const policy = "policyId" in because;
          const wait = groundUnsettled(because) ?? unsettled({ requestId }, { evenIfAsked: policy }) ?? (policy ? null : unseen({ requestId }));
          if (wait) return wait;
          // What the run that answered it was given, the answer has taken into account.
          if ("messageId" in because && store.wasRead(store.getMessage(because.messageId)!, request.runId!)) return `message ${because.messageId} is from before your answer`;
          store.endRequest(requestId, "ended", reason);
          // The engine looks for new events after each run.
          store.addAgentEvent({ type: "request_ended", requestId, user: request.user });
          return { requestId, because };
        }),
    }),
    send_message: tool({
      description:
        "Write to the owner of a job or a request, in its conversation: name one of the two. With question you ask for a reply and are woken when it comes; until then you can write nothing more there.",
      inputSchema: z.object({
        requestId: z.number().int().optional(),
        jobId: z.number().int().optional(),
        text: z.string().min(1).max(4000),
        question: z.boolean().describe("Whether you need a reply."),
      }),
      // The text is also the reason on record.
      execute: async ({ requestId, jobId, text, question }) =>
        change("send_message", text, (text) => {
          if ((requestId === undefined) === (jobId === undefined)) return "name either a job or a request";
          const about: Subject = jobId !== undefined ? { jobId } : { requestId: requestId! };
          const job = jobId !== undefined ? store.getJobSummary(jobId) : undefined;
          const request = requestId !== undefined ? store.getRequest(requestId) : undefined;
          const what = job ?? request;
          if (!what) return jobId !== undefined ? `no job ${jobId}` : `no request ${requestId}`;
          const over = job ? !UNFINISHED_STATES.includes(job.state) : ["ended", "withdrawn"].includes(request!.status);
          if (question && over) return "nobody can reply there any more";
          const refused = mayNotWrite(about);
          if (refused) return refused;
          return { messageId: store.addMessage(about, { text, question, runId }).id, ...about, question };
        }),
    }),
    set_machine_note: tool({
      description: "Replace a machine's note, or remove it with null. It is the admins' word and every user sees it: only for what an admin said in a policy, a request or a message, which you name.",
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
          const refused = checkAdmin(because);
          if (refused) return refused;
          // An admin may have changed it while the model thought.
          if (redact(before) !== (replaces ?? "")) return "the note was changed meanwhile: look at it again";
          const note = text === null ? "" : redact(text);
          store.updateMachine(machine, { note });
          return { machine, note, noteBefore: redact(before), because };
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
