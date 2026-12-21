import { tool } from "ai";
import { z } from "zod";
import { capacity, userKey, type Store } from "../db.ts";
import type { Redact } from "./redact.ts";

const reason = z.string().min(1).describe("Why you make this change. Shown to users and admins.");
const fail = (error: string) => ({ ok: false as const, error });

/** A compact picture of the cluster for the agent. */
export function snapshot(store: Store) {
  const running = store.runningTasks();
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    now: iso(Date.now()),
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
    activeJobs: store.listJobs({ state: "unfinished", limit: 200 }).map((j) => ({
      id: j.id,
      user: j.user,
      name: j.name,
      intent: j.intent,
      priority: j.priority,
      state: j.state,
      /** Its owner may add tasks to it later. */
      acceptsTasks: j.acceptsTasks,
      taskCounts: j.taskCounts,
      perTask: j.taskResources,
      constraints: { os: j.os, arch: j.arch, labels: j.labels },
      submittedAt: iso(j.createdAt),
    })),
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
 * reason and writes it to the agent log of the current run. The tools only
 * set scheduler parameters; none places a task, runs a command or reads a
 * file. Once the run is stopped (`signal`) they do nothing any more. What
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
      // The details are numbers and names that exist in the database: no text of the model.
      store.logAgentAction(runId, action, detail, redact(why));
      return { ok: true as const, ...detail };
    });

  const tools = {
    query_state: tool({
      description: "Current machines, unfinished jobs, users and quotas, reservations, scheduler parameters and open requests.",
      inputSchema: z.object({}),
      execute: async () => snapshot(store),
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
      description: "Close a user's request: 'done' if you did what it asks, 'declined' if not. The reason is shown to the user.",
      inputSchema: z.object({ requestId: z.number().int(), status: z.enum(["done", "declined"]), reason }),
      execute: async ({ requestId, status, reason }) =>
        change("resolve_request", reason, (reason) =>
          store.resolveRequest(requestId, status, reason, runId) ? { requestId, status } : `no open request ${requestId}`,
        ),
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
