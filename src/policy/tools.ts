import { tool } from "ai";
import { z } from "zod";
import { UNFINISHED_STATES, capacity, userKey, type JobSummary, type Store } from "../db.ts";
import { matches } from "../scheduler.ts";
import type { Redact } from "./redact.ts";

const reason = z.string().min(1).describe("Why you make this change. Shown to users and admins.");
const time = z.iso.datetime({ offset: true });
/** What the model says calls for a change that takes something from a user. The tools check that it exists and may count, not what its text says. */
const ground = z.union([z.object({ requestId: z.number().int() }), z.object({ policyId: z.number().int() })]);
const fail = (error: string) => ({ ok: false as const, error });

const iso = (ms: number) => new Date(ms).toISOString();
/** A time as the users' clocks show it: in the head's time zone, with its offset from UTC. */
export const localTime = (ms: number): string =>
  new Date(ms).toLocaleString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "longOffset" });

/** A job as the agent sees it in lists. */
const jobState = (j: JobSummary) => ({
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
});

/** The state lists this many unfinished jobs, the newest, besides those that are asked for; `list_jobs` as many at a time. */
const LISTED_JOBS = 200;

/** A compact picture of the cluster for the agent, with the jobs `also` whether or not they are among the newest. */
export function snapshot(store: Store, also: number[] = []) {
  const running = store.runningTasks();
  const jobs = new Map(store.listJobs({ state: "unfinished", limit: LISTED_JOBS }).map((j) => [j.id, j]));
  for (const id of also) {
    const job = jobs.get(id) ?? store.getJobSummary(id);
    if (job) jobs.set(id, job);
  }
  const unfinishedJobs = store.countJobs({ state: "unfinished" });
  return {
    now: iso(Date.now()),
    nowLocal: localTime(Date.now()),
    /** In force until they end; `text` is the user's. */
    lastingRequests: store.lastingRequests().map((r) => ({
      id: r.id,
      user: r.user,
      text: r.text,
      submittedAt: iso(r.createdAt),
      yourAnswer: r.resolution,
      endsAt: r.endsAt === null ? null : iso(r.endsAt),
    })),
    pendingWakeups: store.pendingWakeups().map((w) => ({ id: w.id, at: iso(w.at), atLocal: localTime(w.at), note: w.note, reason: w.reason })),
    machines: store.listMachines().map((m) => {
      const here = running.filter((t) => t.machine === m.name);
      return {
        name: m.name,
        status: m.draining ? "draining" : m.status,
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
    activeJobs: [...jobs.values()].map(jobState),
    users: store.listUsers().map((u) => ({ login: u.login, quotaCores: u.quotaCores })),
    reservations: store.activeReservations().map((r) => ({
      id: r.id,
      machine: r.machine,
      user: r.user,
      startsAt: iso(r.startsAt),
      endsAt: iso(r.endsAt),
      reason: r.reason,
    })),
    schedulerParams: store.getParams(),
    openRequests: store.listRequests({ status: "open", limit: 100 }).map((r) => ({
      id: r.id,
      user: r.user,
      text: r.text,
      submittedAt: iso(r.createdAt),
    })),
  };
}

/**
 * The policy agent's whole reach. Every tool that changes something takes a
 * reason and writes it to the agent log of the current run. The tools say
 * which jobs may start, where and in which order; none places a task, runs a
 * command or reads a file. Once the run is stopped (`signal`) they do nothing any more. What
 * they return to the model has no API keys in it.
 */
export function agentTools(store: Store, runId: number, redact: Redact, signal: AbortSignal) {
  /**
   * Makes one change together with its log entry, or neither: no change
   * without a recorded reason. `apply` returns the details to log, or a
   * message if the change cannot be made.
   */
  const change = (action: string, why: string, apply: (why: string) => Record<string, unknown> | string) =>
    store.transaction(() => {
      const detail = apply(redact(why));
      if (typeof detail === "string") return fail(detail);
      // The details are numbers and names that exist in the database; of the model's text only a `note`, which `apply` has redacted.
      store.logAgentAction(runId, action, detail, redact(why));
      return { ok: true as const, ...detail };
    });

  const unfinished = (jobId: number): JobSummary | string => {
    const job = store.getJobSummary(jobId);
    if (!job) return `no job ${jobId}`;
    return UNFINISHED_STATES.includes(job.state) ? job : `job ${jobId} is finished: ${job.state}`;
  };

  /** Checks that what is said to call for a change to a job or a request of `user` exists and may count for it; a message if not. Whether its text calls for the change is the model's judgment. */
  const checkGround = (g: z.infer<typeof ground>, user: string): string | null => {
    if ("policyId" in g) return store.listPolicies().some((p) => p.id === g.policyId) ? null : `no policy ${g.policyId}`;
    const request = store.getRequest(g.requestId);
    if (!request) return `no request ${g.requestId}`;
    if (userKey(request.user) !== userKey(user)) return `request ${g.requestId} is ${request.user}'s: only ${user}'s own requests and the admins' policies count here`;
    // Its end may have come before the monitor has marked it.
    if (request.status === "lasting" && request.endsAt !== null && request.endsAt <= Date.now()) return `request ${g.requestId} no longer counts: its end has come`;
    return ["open", "done", "lasting"].includes(request.status) ? null : `request ${g.requestId} no longer counts: it is ${request.status}`;
  };

  const tools = {
    query_state: tool({
      description: "The current state, as in the prompt: machines, unfinished jobs, requests in force and open, wake-ups, users and quotas, reservations and scheduler parameters.",
      inputSchema: z.object({}),
      execute: async () => snapshot(store),
    }),
    list_jobs: tool({
      description: `All unfinished jobs, or one user's, by id: ${LISTED_JOBS} at a time, with the fields of activeJobs. For the next page pass the last id as afterId.`,
      inputSchema: z.object({ user: z.string().optional(), afterId: z.number().int().optional() }),
      execute: async ({ user, afterId = 0 }) => ({
        /** On all pages together. */
        total: store.countJobs({ state: "unfinished", user }),
        jobs: store.unfinishedJobsAfter(afterId, user, LISTED_JOBS).map(jobState),
      }),
    }),
    query_job: tool({
      description: "One job in detail, with up to 50 of its tasks in the given state.",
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
        return { job, tasks };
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
      description: "Cancel a job for good and kill its running tasks. Only if its owner's request, an admin policy or the job's own intent calls for it, which you name.",
      inputSchema: z.object({ jobId: z.number().int(), because: z.union([ground, z.object({ intent: z.literal(true) })]), reason }),
      execute: async ({ jobId, because, reason }) =>
        change("cancel_job", reason, () => {
          const job = unfinished(jobId);
          if (typeof job === "string") return job;
          const refused = "intent" in because ? (job.intent.trim() ? null : `job ${jobId} has no intent`) : checkGround(because, job.user);
          if (refused) return refused;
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
        "Answer a user's open request: 'done' if you did what it asks and nothing is left of it, 'lasting' if it stays in force (you then see it in every run until it ends), 'declined' if not. The reason is shown to the user.",
      inputSchema: z.object({
        requestId: z.number().int(),
        status: z.enum(["done", "declined", "lasting"]),
        endsAt: time.optional().describe("When a lasting request ends by itself, if it does. ISO 8601 time with its offset from UTC."),
        reason,
      }),
      execute: async ({ requestId, status, endsAt, reason }) =>
        change("resolve_request", reason, (reason) => {
          if (endsAt && status !== "lasting") return "only a lasting request has an end";
          const end = endsAt ? Date.parse(endsAt) : null;
          if (end !== null && end <= Date.now()) return `the end must be in the future; it is ${iso(Date.now())}`;
          if (!store.resolveRequest(requestId, status, reason, runId, end)) return `no open request ${requestId}`;
          return { requestId, status, ...(end === null ? {} : { endsAt: end, endsAtLocal: localTime(end) }) };
        }),
    }),
    end_request: tool({
      description: "End a lasting request because a later request of the same user or an admin policy says so, which you name. You are woken once more to undo what was set for it.",
      inputSchema: z.object({ requestId: z.number().int(), because: ground, reason }),
      execute: async ({ requestId, because, reason }) =>
        change("end_request", reason, (reason) => {
          const request = store.getRequest(requestId);
          if (request?.status !== "lasting") return `no lasting request ${requestId}`;
          const refused = "requestId" in because && because.requestId <= requestId ? `request ${because.requestId} is not a later one` : checkGround(because, request.user);
          if (refused) return refused;
          store.endRequest(requestId, "ended", reason);
          // The engine looks for new events after each run.
          store.addAgentEvent({ type: "request_ended", requestId, user: request.user });
          return { requestId, because };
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
