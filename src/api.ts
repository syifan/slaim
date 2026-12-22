import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { LanguageModel } from "ai";
import { z } from "zod";
import { newSecret, type Auth } from "./auth.ts";
import { GITHUB_LOGIN, type Config } from "./config.ts";
import { JOB_FILTER_STATES, SESSION_STATES, TASK_STATES, UNFINISHED_STATES, contentHash, jobDir, runDir, userKey, type Job, type Machine, type NewTask, type Session, type Store, type User } from "./db.ts";
import { targetOf, usageInput, type Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import { instructions } from "./instructions.ts";
import { HOST_KEY, JoinRequests, fingerprint as hostKeyFingerprint, joinScript, type JoinRequest, type JoinRequestView } from "./join.ts";
import type { Monitor } from "./monitor.ts";
import { SignInError, type Along, type ChatGPT, type ChatGPTAccountView } from "./policy/chatgpt.ts";
import type { PolicyEngine } from "./policy/engine.ts";
import { cancelJob, emitRequeued } from "./policy/events.ts";
import { testModel } from "./policy/model.ts";
import type { Redact } from "./policy/redact.ts";
import { fingerprint, learntMemory } from "./scheduler.ts";
import { auditChanges, isSection, sshUserSchema, workDirSchema, type ModelSettings, type Settings, type SettingsView } from "./settings.ts";
import { clusterSummary, machineViews } from "./views.ts";

export interface ApiContext {
  config: Config;
  dataDir: string;
  store: Store;
  settings: Settings;
  chatgpt: ChatGPT;
  auth: Auth;
  executor: Executor;
  dispatcher: Dispatcher;
  monitor: Monitor;
  policy: PolicyEngine;
  /** The model for these settings. With `evenAtRest` a ChatGPT subscription is used also while it is left alone. */
  agentModel: (settings: ModelSettings, evenAtRest?: boolean) => LanguageModel;
  /** Takes out the API keys the policy agent has at the time of this call, and those it has when the result is used. */
  currentRedactor: () => Redact;
  headPublicKey: string;
  /** Directory of the built website; nothing is served if absent. */
  webDir?: string;
  /** Aborted when the head shuts down: nobody is kept waiting for messages then. */
  closing: AbortSignal;
}

/** `tokenName`: of the API token that the call came with; null for the website's. */
type Env = { Variables: { user: User; tokenName: string | null } };

interface ChatGPTStatus {
  /** Those of the models on a subscription, and those that were signed out, for the next sign-in. */
  accounts: ChatGPTAccountView[];
  /** The sign-in that this admin has begun, if any: OpenAI's page, and the ID of the account if slaim knows it. */
  signIn: { url: string; account: string | null } | null;
}

/** What `GET /api/admin/settings` returns. */
export interface AdminSettings extends SettingsView {
  chatgpt: ChatGPTStatus;
}

/** After this many messages sent with API tokens in a row, a session goes on only once someone writes on the website: two agents must not talk for ever. */
export const TOKEN_MESSAGES = 20;

/** How often a request that waits for messages looks for them. */
const LOOK_MS = 1000;

const resourcesSchema = z.strictObject({
  cores: z.number().positive().optional(),
  memoryMb: z.number().positive().optional(),
  gpus: z.number().int().min(0).optional(),
  diskMb: z.number().min(0).optional(),
});

/** How long a task takes, as its owner expects: for planning only, it limits nothing. */
const estimateSchema = z.number().positive().optional();

const taskSchema = z.strictObject({
  command: z.string().min(1),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({}),
  resources: resourcesSchema.default({}),
  estimateMinutes: estimateSchema,
});

const jobSchema = z.strictObject({
  name: z.string().max(200).default(""),
  intent: z.string().max(4000).default(""),
  /** For the tasks that do not say otherwise, as is `estimateMinutes`. */
  resources: resourcesSchema.default({}),
  estimateMinutes: estimateSchema,
  constraints: z
    .strictObject({
      os: z.enum(["linux", "macos"]).optional(),
      arch: z.string().optional(),
      labels: z.array(z.string()).default([]),
    })
    .prefault({}),
  hold: z.boolean().default(false),
  /** Tasks may be added later, until the job is closed; it may start without any. */
  open: z.boolean().default(false),
  tasks: z.array(taskSchema).default([]),
}).refine((j) => j.open || j.tasks.length > 0, { path: ["tasks"], message: "a job needs at least one task, unless it is open" });

const batchSchema = z.strictObject({
  /** Chosen by the client and unique within the job: sending a batch again under its id adds nothing. */
  batchId: z.string().min(1).max(200)
    // SQLite stores half a surrogate pair as U+FFFD: different ids would become the same.
    .refine((s) => s.isWellFormed(), "must be valid Unicode, without lone surrogates"),
  tasks: z.array(taskSchema).min(1),
});

/**
 * Submitted tasks as they are stored: each resource, and the estimate, is the
 * task's own, or else the job's default. One task without cores or memory
 * refuses them all.
 */
function newTasks(tasks: z.infer<typeof taskSchema>[], job: Pick<Job, "defaultResources" | "defaultEstimateMinutes">): NewTask[] {
  return tasks.map(({ command, env, resources, estimateMinutes = job.defaultEstimateMinutes }, i) => {
    const { cores, memoryMb, gpus = 0, diskMb = 0 } = { ...job.defaultResources, ...resources };
    if (cores === undefined || memoryMb === undefined) {
      const missing = [cores === undefined && "cores", memoryMb === undefined && "memoryMb"].filter(Boolean).join(" and ");
      throw new HTTPException(400, { message: `tasks[${i}] has no ${missing}: give it in the task's resources, or in the job's for all tasks` });
    }
    return { command, env, cores, memoryMb, gpus, diskMb, estimateMinutes, fingerprint: fingerprint(command) };
  });
}

const machineSchema = z.strictObject({
  // Names stand in addresses, where "." and ".." mean something else. Neither a name, which is the default
  // host, nor a host starts with "-": ssh would take it for an option.
  name: z.string().regex(/^[\w.][\w.-]*$/).refine((n) => n !== "." && n !== "..", { message: 'must not be "." or ".."' }),
  host: z.string().regex(/^[\w.:][\w.:-]*$/).optional(),
  port: z.number().int().positive().optional(),
  sshUser: sshUserSchema.optional(),
  workDir: workDirSchema.optional(),
  labels: z.array(z.string().regex(/^[\w.-]+$/)).default([]),
  capCores: z.number().positive().optional(),
  capMemoryMb: z.number().positive().optional(),
  capGpus: z.number().int().min(0).optional(),
});

const paramsSchema = z.strictObject({
  slowStartTasks: z.number().int().min(1).optional(),
  slowStartProbeSeconds: z.number().min(0).optional(),
  memoryMargin: z.number().min(1).max(10).optional(),
  maxLoadFactor: z.number().positive().optional(),
  loadToleranceCores: z.number().min(0).optional(),
});

function parse<T>(schema: z.ZodType<T>, data: unknown): T {
  const r = schema.safeParse(data);
  if (!r.success) throw new HTTPException(400, { message: z.prettifyError(r.error) });
  return r.data;
}

async function json(c: Context): Promise<unknown> {
  return c.req.json().catch(() => {
    throw new HTTPException(400, { message: "the body is not valid JSON" });
  });
}

/** A job as JSON, or as JSON Lines: the job without `tasks` on the first line, then one task per line. */
async function bodyWithTasks(c: Context): Promise<unknown> {
  const type = c.req.header("content-type") ?? "";
  if (!/ndjson|jsonl/.test(type)) return json(c);
  try {
    const [head, ...tasks] = (await c.req.text()).split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    return { ...head, tasks };
  } catch {
    throw new HTTPException(400, { message: "the body is not valid JSON Lines" });
  }
}

const id = (c: Context, name = "id") => {
  const n = Number(c.req.param(name));
  if (!Number.isInteger(n)) throw new HTTPException(404, { message: "not found" });
  return n;
};

/** `?limit=`: a whole number, at least 1 and at most 10,000; `fallback` when absent. */
const limit = (c: Context, fallback: number) => {
  const raw = c.req.query("limit");
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new HTTPException(400, { message: "limit must be a whole number" });
  return Math.min(Math.max(n || fallback, 1), 10_000);
};

/** A filter that is either left out or `true`. */
const onlyTrue = z.literal("true").transform(() => true).optional();

/** The filters of the job list; `active=true` is the older spelling of `state=unfinished`. */
const jobQuery = z.object({
  user: z.string().optional(),
  active: z.string().optional(),
  state: z.enum(JOB_FILTER_STATES).optional(),
  label: z.string().optional(),
  q: z.string().optional(),
  days: z.coerce.number().positive().optional(),
  awaitingReply: onlyTrue,
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * The filters of task lists. `failure` is a failure group's key, from the
 * job's summary. `machine` is exact; `q` is free text.
 */
const taskQuery = z.object({
  state: z.enum([...TASK_STATES, "waiting"]).optional(),
  machine: z.string().min(1).optional(),
  q: z.string().optional(),
  exitCode: z.coerce.number().int().optional(),
  failure: z.string().min(1).optional(),
  sort: z.enum(["index", "newest", "recent"]).optional(),
  offset: z.coerce.number().int().min(0).default(0),
});

/** The filters of the policy agent's runs: those that concern a job, a user or a session. */
const runQuery = z.object({
  job: z.coerce.number().int().optional(),
  user: z.string().min(1).optional(),
  session: z.coerce.number().int().optional(),
  offset: z.coerce.number().int().min(0).default(0),
});

const messageQuery = z.object({
  session: z.coerce.number().int().optional(),
  user: z.string().min(1).optional(),
  after: z.coerce.number().int().min(0).default(0),
  /** Seconds. */
  wait: z.coerce.number().min(0).max(60).default(0),
});

const textSchema = z.object({ text: z.string().min(1).max(4000) });
/** `expected`: the note as the editor showed it ("" for none), so that an old draft does not overwrite a newer note. */
const noteSchema = (max: number) => z.strictObject({ note: z.string().trim().max(max), expected: z.string() });

const query = <T>(c: Context, schema: z.ZodType<T>): T => parse(schema, c.req.query());

/** The part of the URL path after `marker`, checked to be a plain relative path. */
function relativePath(c: Context, marker: string): string {
  const raw = new URL(c.req.url).pathname;
  const at = raw.indexOf(marker);
  const path = at < 0 ? "" : decodeURIComponent(raw.slice(at + marker.length));
  const ok = path.split("/").every((s) => s !== "" && s !== "." && s !== "..") && !/[\0\n]/.test(path);
  if (!ok) throw new HTTPException(400, { message: "invalid file path" });
  return path;
}

const bearer = (c: Context) => c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];

const download = (stream: Readable, type = "application/octet-stream") =>
  new Response(Readable.toWeb(stream) as ReadableStream, { headers: { "content-type": type } });

export function createApi(ctx: ApiContext): Hono<Env> {
  const { config, store, settings, chatgpt, auth, executor, dispatcher, monitor, policy } = ctx;
  const app = new Hono<Env>();
  const inputDir = (job: Job) => join(ctx.dataDir, jobDir(job), "inputs");
  const stagingDir = join(ctx.dataDir, "staging");
  const joinRequests = new JoinRequests();

  /** A machine to register, with the SSH defaults of the moment for what is not given. */
  const newMachine = (m: z.infer<typeof machineSchema>): Parameters<Store["addMachine"]>[0] => {
    const defaults = settings.get("ssh");
    return {
      name: m.name,
      host: m.host ?? m.name,
      port: m.port ?? null,
      sshUser: m.sshUser ?? defaults.user,
      workDir: m.workDir ?? defaults.workDir,
      labels: m.labels,
      capCores: m.capCores ?? null,
      capMemoryMb: m.capMemoryMb ?? null,
      capGpus: m.capGpus ?? null,
    };
  };
  /** To be called when a machine was added or probed: it may be ready now. */
  const machinesChanged = () => {
    monitor.announceMachines();
    dispatcher.schedule();
  };

  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
    if (e instanceof z.ZodError) return c.json({ error: z.prettifyError(e) }, 400);
    console.error(e);
    return c.json({ error: (e as Error).message }, 500);
  });

  // ---- public

  app.get("/llms.txt", (c) => c.text(instructions(config.publicUrl)));
  app.get("/join.sh", (c) => c.text(joinScript(config.publicUrl, settings.get("ssh").user, ctx.headPublicKey)));
  app.get("/api/info", (c) => c.json({ devMode: config.auth.devMode, agentEnabled: policy.enabled }));

  app.post("/api/auth/dev-login", async (c) => {
    const { login } = parse(z.object({ login: z.string() }), await json(c));
    return c.json(auth.devLogin(login));
  });
  app.post("/api/auth/device/start", async (c) => c.json(await auth.startDeviceFlow()));
  app.post("/api/auth/device/poll", async (c) => {
    const { deviceCode } = parse(z.object({ deviceCode: z.string() }), await json(c));
    return c.json(await auth.pollDeviceFlow(deviceCode));
  });

  /** Task side: a job's inputs can be read with the job's token as well as with a user's. */
  app.get("/api/jobs/:id/inputs/*", async (c, next) => {
    if (!c.req.path.includes("/inputs/")) return next(); // the listing, below
    const job = store.getJob(id(c));
    const token = bearer(c);
    if (!token || !(job?.token === token || auth.authenticate(token))) {
      throw new HTTPException(401, { message: "a job token or user token is required" });
    }
    if (!job) throw new HTTPException(404, { message: "no such job" });
    const file = join(inputDir(job), relativePath(c, "/inputs/"));
    if (!(await stat(file).catch(() => null))?.isFile()) throw new HTTPException(404, { message: "no such input file" });
    return download(createReadStream(file));
  });

  /**
   * Machine side of the join command (join.ts), without a login: a machine
   * asks to join, and later how that went. The answers are plain text, for
   * the person at the machine. Until an admin approves, the head does not
   * connect to the machine. It never says what it knew of its name or address.
   */
  app.post("/api/join", bodyLimit({ maxSize: 4096 }), async (c) => {
    const body = await c.req.parseBody();
    const field = (name: string) => (typeof body[name] === "string" ? body[name] : "");
    const [, host = "", port] = field("address").match(/^([^:]+)(?::(\d{1,5}))?$/) ?? [];
    const asked = machineSchema.safeParse({ name: field("name"), host, port: port && Number(port) });
    if (!asked.success) {
      return c.text(
        `slaim takes no machine named "${field("name")}" at "${field("address")}": both have letters, digits, ".", "_" and "-" only, with no "-" in front, and the address may end in ":PORT". ` +
          "To choose others, end the command with: sudo sh -s -- --name NAME --address HOST[:PORT]",
        400,
      );
    }
    const hostKey = field("hostKey");
    if (!HOST_KEY.test(hostKey)) return c.text("The machine did not send a valid ed25519 host key.", 400);
    // Without a port, ssh could take one from the head's configuration, which the admin would not see.
    return c.text(joinRequests.add({ name: asked.data.name, host, port: asked.data.port ?? 22, hostKey }).code, 201);
  });
  app.get("/api/join/:code", (c) => {
    const r = joinRequests.get(c.req.param("code"));
    if (!r) return c.text("The link has expired, or the head was restarted meanwhile. Run the join command again for a new link.", 404);
    // A machine that cannot be used is not a 502 or 504, whose text Cloudflare, for one, replaces by a page of its own.
    return c.text(r.outcome ?? "Waiting for an admin.", ({ waiting: 202, checking: 202, joined: 200, failed: 422, refused: 403 } as const)[r.state]);
  });

  // ---- everything else under /api needs a user token

  app.use("/api/*", async (c, next) => {
    const token = bearer(c);
    const known = token ? auth.authenticate(token) : undefined;
    if (!known) throw new HTTPException(401, { message: "missing or invalid token" });
    c.set("user", known.user);
    c.set("tokenName", known.token.kind === "api" ? known.token.name : null);
    await next();
  });
  app.use("/api/admin/*", async (c, next) => {
    if (!c.get("user").isAdmin) throw new HTTPException(403, { message: "admins only" });
    await next();
  });

  app.get("/api/me", (c) => c.json(c.get("user")));
  app.get("/api/tokens", (c) => c.json(store.listTokens(c.get("user").login)));
  app.post("/api/tokens", async (c) => {
    const { name } = parse(z.object({ name: z.string().min(1).max(100) }), await json(c));
    return c.json(auth.issueToken(c.get("user").login, name, "api"), 201);
  });
  app.delete("/api/tokens/:id", (c) => {
    if (!store.deleteToken(c.get("user").login, id(c))) throw new HTTPException(404, { message: "no such token" });
    return c.json({ ok: true });
  });

  // ---- jobs and tasks

  /** Only a job's owner and admins may change it or its tasks. */
  const requireOwner = (c: Context<Env>, job: Job) => {
    const user = c.get("user");
    if (userKey(job.user) !== userKey(user.login) && !user.isAdmin) throw new HTTPException(403, { message: "not your job" });
  };
  const ownJob = (c: Context<Env>) => {
    const job = store.getJob(id(c));
    if (!job) throw new HTTPException(404, { message: "no such job" });
    requireOwner(c, job);
    return job;
  };

  app.post("/api/jobs", async (c) => {
    const j = parse(jobSchema, await bodyWithTasks(c));
    const user = c.get("user").login;
    const defaults = { defaultResources: j.resources, defaultEstimateMinutes: j.estimateMinutes ?? null };
    // With its event or not at all; so it is with everything that wakes the policy agent.
    const jobId = store.transaction(() => {
      const jobId = store.createJob({
        user,
        name: j.name,
        intent: j.intent.trim(),
        tokenName: c.get("tokenName"),
        os: j.constraints.os ?? null,
        arch: j.constraints.arch ?? null,
        labels: j.constraints.labels,
        token: newSecret("job"),
        held: j.hold,
        acceptsTasks: j.open,
        ...defaults,
        tasks: newTasks(j.tasks, defaults),
      });
      policy.emit(store.jobSubmitted(store.getJob(jobId)!));
      return jobId;
    });
    // Its tasks are in the global queue: nothing can start before the agent puts them in a machine's queue, which asks for a pass.
    return c.json(store.getJobSummary(jobId), 201);
  });

  /** Newest first. `X-Total-Count` says how many jobs match, for paging with `offset`. */
  app.get("/api/jobs", (c) => {
    const { active, offset, ...rest } = query(c, jobQuery);
    const filter = { ...rest, state: rest.state ?? (active === "true" ? ("unfinished" as const) : undefined) };
    c.header("X-Total-Count", String(store.countJobs(filter)));
    return c.json(store.listJobs({ ...filter, limit: limit(c, 100), offset }));
  });
  /** How many jobs each group of the job list holds, under the same filters; finished jobs and jobs with failures within `days` (default 7). */
  app.get("/api/jobs/counts", (c) => {
    const { user, label, q, days } = query(c, jobQuery);
    return c.json(store.jobCounts({ user, label, q }, days ?? 7));
  });
  app.get("/api/jobs/:id/summary", (c) => {
    const progress = store.jobProgress(id(c));
    if (!progress) throw new HTTPException(404, { message: "no such job" });
    return c.json(progress);
  });
  app.get("/api/jobs/:id", (c) => {
    const job = store.getJobSummary(id(c));
    if (!job) throw new HTTPException(404, { message: "no such job" });
    return c.json(job);
  });
  /** In submission order unless `sort` says otherwise. `X-Total-Count` says how many tasks match. */
  app.get("/api/jobs/:id/tasks", (c) => {
    const { sort, ...filter } = { ...query(c, taskQuery), jobId: id(c) };
    c.header("X-Total-Count", String(store.countTasks(filter)));
    return c.json(store.listTasks({ ...filter, order: sort, limit: limit(c, 1000) }));
  });
  /** Starts a job that was submitted with `hold`: its tasks may now be put in machines' queues. */
  app.post("/api/jobs/:id/start", (c) => {
    const job = ownJob(c);
    store.transaction(() => {
      const tasks = store.startJob(job.id);
      if (tasks) policy.emit({ type: "job_started", jobId: job.id, tasks });
    });
    return c.json(store.getJobSummary(id(c)));
  });
  /**
   * Adds tasks to an open job. Safe to repeat: 201 when they are added, 200
   * with the same `batch` when they had been before.
   */
  app.post("/api/jobs/:id/tasks", async (c) => {
    const job = ownJob(c);
    const { batchId, tasks } = parse(batchSchema, await bodyWithTasks(c));
    const result = store.transaction(() => {
      const result = store.appendTasks(job.id, batchId, contentHash(tasks), (job) => newTasks(tasks, job));
      // Those of a held job wait for its start, which tells the agent of them all.
      if (result.outcome === "added" && !store.getJob(job.id)!.held) policy.emit({ type: "tasks_queued", jobId: job.id, tasks: result.batch.count });
      return result;
    });
    if (result.outcome === "conflict") throw new HTTPException(409, { message: `batch ${batchId} was already added with other tasks` });
    if (result.outcome === "refused") {
      throw new HTTPException(409, { message: "the job takes no more tasks: it was closed or cancelled, or not submitted as open" });
    }
    return c.json({ batch: result.batch, job: store.getJobSummary(job.id) }, result.outcome === "added" ? 201 : 200);
  });
  /** Ends an open job's intake; what it has still runs. Without effect on other jobs. */
  app.post("/api/jobs/:id/close", (c) => {
    store.closeJob(ownJob(c).id);
    return c.json(store.getJobSummary(id(c)));
  });
  app.post("/api/jobs/:id/cancel", async (c) => {
    const job = ownJob(c);
    cancelJob(store, (e) => policy.emit(e), job.id);
    // Carries out the kills right away rather than with the next periodic
    // polls, and gives the freed resources to other tasks.
    void monitor.requestTick().catch((e) => console.error(e));
    return c.json(store.getJobSummary(id(c)));
  });

  app.put("/api/jobs/:id/inputs/*", async (c) => {
    const job = ownJob(c);
    const file = join(inputDir(job), relativePath(c, "/inputs/"));
    // Staged outside the inputs, so that a half-received file is never
    // listed or served, and moved into place when complete.
    const staged = join(stagingDir, randomBytes(8).toString("hex"));
    await mkdir(stagingDir, { recursive: true });
    try {
      const body = c.req.raw.body;
      await pipeline(body ? Readable.fromWeb(body as never) : Readable.from([]), createWriteStream(staged));
      await mkdir(dirname(file), { recursive: true });
      await rename(staged, file);
    } catch (e) {
      await rm(staged, { force: true });
      throw new HTTPException(400, { message: `the upload failed: ${(e as Error).message}` });
    }
    return c.json({ ok: true, size: (await stat(file)).size }, 201);
  });
  app.get("/api/jobs/:id/inputs", async (c) => {
    const job = store.getJob(id(c));
    if (!job) throw new HTTPException(404, { message: "no such job" });
    const root = inputDir(job);
    const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
    const files = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const full = join(e.parentPath, e.name);
      files.push({ path: full.slice(root.length + 1), size: (await stat(full)).size });
    }
    return c.json(files.sort((a, b) => a.path.localeCompare(b.path)));
  });

  /** Tasks of all jobs, newest first unless `sort` says otherwise. `X-Total-Count` says how many match. */
  app.get("/api/tasks", (c) => {
    const { sort, ...filter } = query(c, taskQuery);
    c.header("X-Total-Count", String(store.countTasks(filter)));
    return c.json(store.listTasks({ ...filter, order: sort, limit: limit(c, 200) }));
  });
  app.get("/api/tasks/:id", (c) => {
    const task = store.getTask(id(c));
    if (!task) throw new HTTPException(404, { message: "no such task" });
    return c.json(task);
  });
  /** Cancels one task and leaves the rest of its job alone. A finished task stays as it is. */
  app.post("/api/tasks/:id/cancel", (c) => {
    const task = store.getTask(id(c));
    if (!task) throw new HTTPException(404, { message: "no such task" });
    requireOwner(c, store.getJob(task.jobId)!);
    const cancelled = store.transaction(() => {
      const before = store.cancelTask(task.id);
      if (before) {
        const machine = before.state === "queued" ? null : before.machine;
        policy.emit({ type: "tasks_finished", jobId: task.jobId, machine, succeeded: 0, failed: 0, cancelled: 1 });
      }
      return before;
    });
    // Kills it and reuses its resources right away, as when a job is cancelled.
    if (cancelled) void monitor.requestTick().catch((e) => console.error(e));
    return c.json(store.getTask(task.id));
  });

  /** Where a task's files are. Outputs stay on the worker; the head only passes them through. */
  const taskLocation = (c: Context) => {
    const task = store.getTask(id(c));
    if (!task) throw new HTTPException(404, { message: "no such task" });
    // A pending task's machine is the one in whose queue it waits.
    const machine = task.machine && task.state !== "pending" ? store.getMachine(task.machine) : undefined;
    if (!machine) throw new HTTPException(404, { message: "the task has no files: it has not started, or its machine was removed" });
    return { target: targetOf(machine), dir: runDir(store.getJob(task.jobId)!, task) };
  };
  const reach = async <T>(what: Promise<T>): Promise<T> =>
    what.catch((e) => {
      throw new HTTPException(502, { message: `cannot read from the worker: ${(e as Error).message}` });
    });

  app.get("/api/tasks/:id/files", async (c) => {
    const { target, dir } = taskLocation(c);
    const files = await reach(executor.listFiles(target, dir));
    if (!files) throw new HTTPException(404, { message: "the task's directory does not exist on its worker" });
    return c.json(files);
  });
  app.get("/api/tasks/:id/files/*", async (c) => {
    const { target, dir } = taskLocation(c);
    const stream = await reach(executor.readFile(target, dir, relativePath(c, "/files/")));
    if (!stream) throw new HTTPException(404, { message: "no such file" });
    return download(stream);
  });
  app.get("/api/tasks/:id/archive", async (c) => {
    const { target, dir } = taskLocation(c);
    const stream = await reach(executor.archive(target, dir));
    if (!stream) throw new HTTPException(404, { message: "the task's directory does not exist on its worker" });
    return download(stream, "application/gzip");
  });

  // ---- cluster state for the dashboard

  const machineView = (m: Machine) => machineViews(store).find((v) => v.name === m.name)!;
  app.get("/api/machines", (c) => c.json(machineViews(store)));
  app.get("/api/cluster/summary", (c) => c.json(clusterSummary(store)));
  const historyQuery = z.object({ hours: z.coerce.number().positive().max(24 * 7).default(24) });
  /** The cluster's use every few minutes over the last `hours` (default 24, at most a week). */
  app.get("/api/cluster/history", (c) => {
    const { hours } = query(c, historyQuery);
    return c.json(store.usageHistory(Date.now() - hours * 3_600_000));
  });
  /** The same of each machine, or of the one named. */
  app.get("/api/machines/history", (c) => {
    const { hours, machine: name } = query(c, historyQuery.extend({ machine: z.string().min(1).optional() }));
    const one = name === undefined ? undefined : store.getMachine(name);
    if (name !== undefined && !one) throw new HTTPException(404, { message: "no such machine" });
    return c.json(store.machineHistory(Date.now() - hours * 3_600_000, one?.id));
  });
  app.get("/api/params", (c) => c.json(store.getParams()));

  /**
   * Declared against observed memory, for each job, program and declared
   * memory; `mismatch` marks the large differences. `scheduledMb` is what the
   * scheduler books right now, by its own rule, for such a task whose
   * arguments have not been measured (one whose have is booked by its own
   * peak); it is null for a group with no queued, pending or running task.
   */
  app.get("/api/memory", (c) => {
    // What the scheduler knows of the listed groups, also those that only wait:
    // their learnt memory counts though nothing of theirs runs now.
    const groups = store.memoryGroups(limit(c, 200));
    const input = usageInput(store, Date.now(), store.memoryHistory({ groups: groups.filter((g) => g.liveTasks > 0) }));
    const memory = learntMemory(input);
    return c.json(
      groups.map((g) => {
        const ratio = g.observedPeakMb / g.declaredMb;
        return {
          ...g,
          scheduledMb: g.liveTasks > 0 ? memory.estimateMb(g, g.declaredMb) : null,
          // A peak of 0 means the tasks were too short to be sampled, not that they used nothing.
          mismatch: ratio > 1.2 ? "over" : ratio < 0.25 && g.observedPeakMb > 0 ? "under" : null,
        };
      }),
    );
  });

  // ---- sessions with the policy agent

  /** Only a session's user and admins may write in it or end it. */
  const ownSession = (c: Context<Env>): Session => {
    const user = c.get("user");
    const session = store.getSession(id(c));
    if (!session) throw new HTTPException(404, { message: "no such session" });
    if (userKey(session.user) !== userKey(user.login) && !user.isAdmin) throw new HTTPException(403, { message: "not your session" });
    return session;
  };
  /** Where a session is on the website. */
  const sessionPage = (s: Pick<Session, "id" | "jobId">) => `${config.publicUrl}/${s.jobId === null ? `agent/sessions/${s.id}` : `jobs/${s.jobId}`}`;

  /** A standalone one, which the caller's first message opens. */
  app.post("/api/sessions", async (c) => {
    const { text } = parse(textSchema, await json(c));
    const user = c.get("user").login;
    const sessionId = store.transaction(() => {
      const { sessionId } = store.startSession(user, { text, token: c.get("tokenName") });
      policy.emit(store.sessionStarted({ id: sessionId, user }));
      return sessionId;
    });
    return c.json(store.getSession(sessionId), 201);
  });
  /** Newest first; by default all, jobs' too. */
  app.get("/api/sessions", (c) => {
    const filter = query(
      c,
      z.object({
        user: z.string().optional(),
        kind: z.enum(["standalone", "job"]).optional(),
        status: z.enum(SESSION_STATES).optional(),
        awaitingReply: onlyTrue,
      }),
    );
    return c.json(store.listSessions({ ...filter, limit: limit(c, 100) }));
  });
  app.get("/api/sessions/:id", (c) => {
    const session = store.getSession(id(c));
    if (!session) throw new HTTPException(404, { message: "no such session" });
    // The agent's reasoning: what it changed in the runs that were given events about the session, and its summary.
    return c.json({ ...session, ...store.agentAnswer(session.id) });
  });
  /** A message in an answered standalone session opens it again. */
  app.post("/api/sessions/:id/messages", async (c) => {
    const { text } = parse(textSchema, await json(c));
    const message = store.transaction(() => {
      const session = ownSession(c);
      if (session.jobId !== null) {
        const { state } = store.getJobSummary(session.jobId)!;
        if (!UNFINISHED_STATES.includes(state)) {
          throw new HTTPException(409, { message: `job ${session.jobId} is finished (${state}): nothing can be changed about it any more. For anything else, start a session: POST /api/sessions` });
        }
      } else if (session.status === "ended" || session.status === "withdrawn") {
        throw new HTTPException(409, { message: `the session is over (${session.status}): start a new one` });
      }
      const token = c.get("tokenName");
      if (token !== null && store.tokenMessages(session.id) >= TOKEN_MESSAGES) {
        throw new HTTPException(409, {
          message: `${TOKEN_MESSAGES} messages here were sent with personal API tokens since the last one from a login session (the agent's messages do not count): write on the website, then they are taken again: ${sessionPage(session)}`,
        });
      }
      const message = store.addMessage(session.id, { author: c.get("user").login, token, text });
      policy.emit({ type: "message_posted", messageId: message.id, user: session.user, sessionId: session.id, ...(session.jobId !== null && { jobId: session.jobId }) });
      store.reopenSession(session.id);
      return message;
    });
    return c.json(message, 201);
  });
  /**
   * Messages of all sessions, oldest first. With `wait`, if there are none
   * yet, the answer comes as soon as there is one, or is an empty list after
   * that many seconds.
   */
  app.get("/api/messages", async (c) => {
    const { wait, ...filter } = query(c, messageQuery);
    const find = () => store.listMessages({ ...filter, limit: limit(c, 100) });
    // Not by the date, which may be set meanwhile.
    const until = performance.now() + wait * 1000;
    const gone = wait > 0 ? AbortSignal.any([c.req.raw.signal, ctx.closing]) : ctx.closing;
    let messages = find();
    while (messages.length === 0 && performance.now() < until && !gone.aborted) {
      await sleep(Math.min(LOOK_MS, until - performance.now()), undefined, { signal: gone }).catch(() => {});
      if (!gone.aborted) messages = find();
    }
    // Else the open connection would hold up the shutdown.
    if (ctx.closing.aborted) c.header("connection", "close");
    return c.json(messages);
  });
  /** Ends a lasting standalone session, or takes an open one back. */
  app.post("/api/sessions/:id/withdraw", (c) => {
    const user = c.get("user");
    const session = ownSession(c);
    store.transaction(() => {
      if (session.jobId !== null) throw new HTTPException(409, { message: `the session is job ${session.jobId}'s: cancel the job instead` });
      if (!store.endSession(session.id, "withdrawn", `withdrawn by ${user.login}`)) {
        throw new HTTPException(409, { message: `the session is ${session.status}: only an open or a lasting one can be withdrawn` });
      }
      // An open session that the agent has not acted on leaves nothing to undo.
      if (session.status === "lasting" || store.mayHaveActedOn(session.id)) policy.emit({ type: "session_ended", sessionId: session.id, user: session.user });
    });
    return c.json(store.getSession(session.id));
  });
  /** What the admins say about the whole cluster; everybody may read it. */
  app.get("/api/note", (c) => c.json({ note: store.getGlobalNote() }));
  /** The times at which the agent will be woken, the next one first. */
  app.get("/api/agent/wakeups", (c) => c.json(store.pendingWakeups()));
  app.get("/api/agent/status", (c) => c.json(policy.status));
  /** Newest first, without what each run was given and its steps. `X-Total-Count` says how many match. */
  app.get("/api/agent/runs", (c) => {
    const filter = query(c, runQuery);
    c.header("X-Total-Count", String(store.countAgentRuns(filter)));
    return c.json(store.listAgentRuns({ ...filter, limit: limit(c, 50) }));
  });
  /** Everything on record about one run. */
  app.get("/api/agent/runs/:id", (c) => {
    const run = store.getAgentRun(id(c));
    if (!run) throw new HTTPException(404, { message: "no such run" });
    return c.json(run);
  });

  // ---- admin

  /** The global note, which the policy agent is given in every run. */
  app.put("/api/admin/note", async (c) => {
    const { note, expected } = parse(noteSchema(8000), await json(c));
    store.transaction(() => {
      const before = store.getGlobalNote();
      if (expected !== before) {
        throw new HTTPException(409, { message: "the global note was changed meanwhile, by someone else or the policy agent: look at it again." });
      }
      if (note === before) return;
      store.setGlobalNote(note);
      auditChanges(store, c.get("user").login, "globalNote", { note: before }, { note });
      policy.emit({ type: "global_note_changed" });
    });
    return c.json({ note: store.getGlobalNote() });
  });

  app.put("/api/admin/params", async (c) => {
    const changes = parse(paramsSchema, await json(c));
    // Read, changed and logged in one step: nothing else can come in between.
    const params = store.transaction(() => {
      const before = store.getParams();
      const after = store.setParams(changes);
      auditChanges(store, c.get("user").login, "scheduler", { ...before }, { ...after });
      return after;
    });
    dispatcher.schedule();
    return c.json(params);
  });

  // ---- admin: settings, applied without a restart, and the log of their changes

  const adminSettings = (c: Context<Env>): AdminSettings => ({
    ...settings.view(),
    chatgpt: { accounts: chatgpt.views(), signIn: chatgpt.signInUnderWay(c.get("user").login) },
  });
  app.get("/api/admin/settings", (c) => c.json(adminSettings(c)));

  /** What went wrong is for the admin to read. */
  const signingIn = async <T>(step: () => T | Promise<T>): Promise<T> => {
    try {
      return await step();
    } catch (e) {
      if (e instanceof SignInError) throw new HTTPException(400, { message: e.message });
      throw e;
    }
  };
  const logSignIn = (c: Context<Env>, ...change: Parameters<Along>) => {
    const [before, after] = change.map(({ state, email }) => (state === "none" ? "(not signed in)" : `signed in${email ? ` as ${email}` : ""}`));
    store.addAudit(c.get("user").login, "chatgpt", before!, after!);
  };

  /** The policy agent's models, which it tries in the order of the list. */
  const modelId = (c: Context) => Number(c.req.param("id"));
  const changed = (c: Context<Env>, status: 200 | 201 = 200) => {
    policy.settingsChanged();
    return c.json(adminSettings(c), status);
  };
  const noModel = () => new HTTPException(404, { message: "there is no such model any more: look at the list again" });
  /** Adds one at the end, but none on a ChatGPT subscription: that comes with a sign-in, and goes with a sign-out. */
  app.post("/api/admin/settings/agentModels", async (c) => {
    const fields = parse(z.record(z.string(), z.unknown()), await json(c));
    if (fields.provider === "chatgpt") throw new HTTPException(400, { message: "a ChatGPT subscription is added by signing in to ChatGPT" });
    settings.addModel(fields, c.get("user").login);
    return changed(c, 201);
  });
  /** Puts them in the order of `ids`. */
  app.put("/api/admin/settings/agentModels", async (c) => {
    const { ids } = parse(z.strictObject({ ids: z.array(z.number()) }), await json(c));
    if (!settings.orderModels(ids, c.get("user").login)) throw new HTTPException(409, { message: "models were added or removed meanwhile: look at the list again" });
    return changed(c);
  });
  /** The models on the subscription of this ChatGPT account. */
  const paidBy = (account: string) => settings.agentModels().filter((m) => m.provider === "chatgpt" && m.account === account);
  /** Replaces all fields of one. Without `apiKey` it keeps its key, as long as the provider and base URL stay. */
  app.put("/api/admin/settings/agentModels/:id", async (c) => {
    const fields = parse(z.record(z.string(), z.unknown()), await json(c));
    const before = settings.agentModels().find((m) => m.id === modelId(c));
    const account = before?.provider === "chatgpt" ? before.account : undefined;
    const stays = fields.provider === "chatgpt" ? account !== undefined && (fields.account ?? account) === account : account === undefined;
    if (before && !stays) {
      throw new HTTPException(400, { message: "a model cannot change to a ChatGPT subscription, from it or to another one: add another model, and remove this one" });
    }
    if (!settings.changeModel(modelId(c), fields, c.get("user").login)) throw noModel();
    return changed(c);
  });
  /**
   * Removes one. The sign-in to a ChatGPT account goes with the last model on
   * its subscription, as an API key goes with its model: `revoked` then says
   * whether OpenAI ended the session as well.
   */
  app.delete("/api/admin/settings/agentModels/:id", async (c) => {
    const model = settings.agentModels().find((m) => m.id === modelId(c));
    if (!model) throw noModel();
    const remove = () => settings.removeModel(model.id, c.get("user").login);
    if (model.provider !== "chatgpt" || paidBy(model.account).length > 1) {
      remove();
      return changed(c);
    }
    const revoked = await signingIn(() => {
      const ended = chatgpt.signOut(model.account, (before, after) => {
        remove();
        logSignIn(c, before, after);
      });
      // Not only once OpenAI has answered.
      policy.settingsChanged();
      return ended;
    });
    return c.json({ ...adminSettings(c), revoked });
  });
  /** One minimal call to the model with the saved settings. */
  app.post("/api/admin/settings/agentModels/:id/test", async (c) => {
    const saved = settings.agentModels().find((m) => m.id === modelId(c));
    if (!saved) throw noModel();
    const model = ctx.agentModel(saved, true);
    // Taken before the call: the keys may be replaced while it is under way.
    const redact = ctx.currentRedactor();
    const account = saved.provider === "chatgpt" ? chatgpt.account(saved.account) : null;
    const rest = account?.rest ?? null;
    const result = await testModel(model, redact);
    // What waits is then tried with the subscription again at once.
    if (result.ok && account?.endRest(rest)) policy.settingsChanged();
    return c.json(result);
  });

  /** Changes the given fields of one section (`ssh`, `monitor` or `agent`); null unsets a field. */
  app.put("/api/admin/settings/:section", async (c) => {
    const section = c.req.param("section");
    if (!isSection(section)) throw new HTTPException(404, { message: "no such settings section" });
    settings.update(section, parse(z.record(z.string(), z.unknown()), await json(c)), c.get("user").login);
    if (section === "agent") policy.settingsChanged();
    if (section === "monitor") monitor.rearm();
    return c.json(adminSettings(c));
  });

  // ---- admin: signing in to ChatGPT, whose subscriptions can pay for the policy agent

  /** Begins a sign-in: returns the page of OpenAI's to open. `account`: the ID of one that slaim knows; without it, the admin chooses there. */
  app.post("/api/admin/chatgpt/sign-in", async (c) => {
    const { account } = parse(z.strictObject({ account: z.string().nullable().default(null) }), await json(c));
    return c.json({ url: await signingIn(() => chatgpt.startSignIn(c.get("user").login, account)) });
  });
  /** Ends it with the address that OpenAI sent the browser to. To sign in to an account is to add a model on its subscription, unless there is one. */
  app.post("/api/admin/chatgpt/callback", async (c) => {
    const { address } = parse(z.strictObject({ address: z.string().max(10_000) }), await json(c));
    await signingIn(() => chatgpt.finishSignIn(c.get("user").login, address, (before, after) => {
      if (!paidBy(after.id).length) settings.addModel({ provider: "chatgpt", account: after.id }, c.get("user").login);
      logSignIn(c, before, after);
    }));
    return changed(c);
  });
  app.get("/api/admin/audit", (c) => c.json(store.listAudit(limit(c, 200))));

  app.get("/api/admin/users", (c) => c.json(store.listUsers()));
  /**
   * Whoever asks, who must be an admin still: another admin may have changed
   * that while the request's body was read. As nobody demotes or removes
   * themselves, there always is an admin.
   */
  const actingAdmin = (c: Context<Env>): User => {
    const me = store.getUser(c.get("user").login);
    if (!me?.isAdmin) throw new HTTPException(403, { message: "admins only" });
    return me;
  };
  app.put("/api/admin/users/:login", async (c) => {
    const login = c.req.param("login");
    if (!GITHUB_LOGIN.test(login)) throw new HTTPException(400, { message: "not a GitHub username" });
    const body = parse(z.strictObject({ isAdmin: z.boolean().optional() }), await json(c));
    const me = actingAdmin(c);
    const existing = store.getUser(login);
    if (existing?.login === me.login && body.isAdmin === false) {
      throw new HTTPException(409, { message: "you cannot give up your own admin role; another admin can take it from you" });
    }
    // Without a role, an existing user keeps theirs: adding a user again changes nothing.
    store.upsertUser(existing?.login ?? login, body.isAdmin ?? existing?.isAdmin ?? false);
    return c.json(store.getUser(login));
  });
  app.delete("/api/admin/users/:login", (c) => {
    const user = store.getUser(c.req.param("login"));
    if (!user) throw new HTTPException(404, { message: "no such user" });
    if (user.login === actingAdmin(c).login) throw new HTTPException(409, { message: "you cannot remove yourself; another admin can" });
    store.deleteUser(user.login);
    return c.json({ ok: true });
  });

  /**
   * What an admin needs to add a machine. With `command` it asks to join;
   * `accountCommand` leaves its registration to the admin. `sshUser` and
   * `workDir` are the defaults a new machine gets.
   */
  app.get("/api/admin/join", (c) => {
    const { user, workDir } = settings.get("ssh");
    const command = `curl -fsSL ${config.publicUrl}/join.sh | sudo sh`;
    return c.json({ publicKey: ctx.headPublicKey, sshUser: user, workDir, command, accountCommand: `${command} -s -- --account-only` });
  });

  const joinRequest = (c: Context) => {
    const r = joinRequests.get(c.req.param("code") ?? "");
    if (!r) throw new HTTPException(404, { message: "this link is unknown or has expired" });
    return r;
  };
  const addressOf = ({ host, port }: Pick<Machine, "host" | "port">) => `${host.toLowerCase()}:${port ?? 22}`;
  /** Where approving a request leads as things are now: to a new machine, to the one of this name and address, or nowhere because of a conflict. */
  const placeOf = (r: JoinRequest) => {
    const named = store.getMachine(r.name);
    // By hand, several machines can be registered at one address.
    const other = store.listMachines().find((m) => m.name !== r.name && addressOf(m) === addressOf(r));
    let conflict: string | null = null;
    if (named && addressOf(named) !== addressOf(r)) {
      conflict = `Another machine named ${r.name} is registered, at ${addressOf(named)}. Remove that one first, or run the join command with another name: sudo sh -s -- --name NAME`;
    } else if (other) {
      conflict = `The machine at ${addressOf(r)} is registered already, as ${other.name}. To let it join as ${r.name}, remove ${other.name} first.`;
    }
    const machine = named ?? newMachine({ name: r.name, host: r.host, port: r.port, labels: [] });
    return { registered: named?.id, target: targetOf(machine), conflict, machine };
  };
  const joinView = (r: JoinRequest): JoinRequestView => {
    const { registered, conflict } = placeOf(r);
    return { name: r.name, address: addressOf(r), fingerprint: hostKeyFingerprint(r.hostKey), state: r.state, outcome: r.outcome, reason: r.reason, registered: registered !== undefined, conflict };
  };
  /** Only a request that nobody has answered yet can be answered. */
  const unanswered = (c: Context) => {
    const r = joinRequest(c);
    if (r.state !== "waiting") throw new HTTPException(409, { message: "this request has been answered already" });
    return r;
  };

  app.get("/api/admin/join-requests/:code", (c) => c.json(joinView(joinRequest(c))));
  app.post("/api/admin/join-requests/:code/refuse", (c) => {
    const r = unanswered(c);
    r.state = "refused";
    r.outcome = "An admin refused to add this machine.";
    return c.json(joinView(r));
  });
  /**
   * Probes the machine, accepting only the host key it reported. If slaim can
   * use it, that key is trusted from then on and the machine is registered
   * and ready; one that is registered already keeps its labels, limits and
   * note. If not, nothing changes and the request has failed.
   */
  app.post("/api/admin/join-requests/:code/approve", async (c) => {
    const r = unanswered(c);
    const { machine: m, ...place } = placeOf(r);
    if (place.conflict) throw new HTTPException(409, { message: place.conflict });
    r.state = "checking";
    try {
      const seen = await monitor.look(place.target, r.hostKey);
      if (seen.failure !== null) {
        r.state = "failed";
        r.outcome = "slaim cannot use this machine, so nothing was changed.";
        r.reason = seen.failure;
        return c.json(joinView(r));
      }
      const { machine: _, ...now } = placeOf(r);
      if (!isDeepStrictEqual(now, place)) {
        throw new HTTPException(409, { message: `what is registered as ${r.name} or at ${addressOf(r)} was changed meanwhile: look at the request again` });
      }
      store.transaction(() => {
        const key = hostKeyFingerprint(r.hostKey);
        const user = c.get("user").login;
        if (place.registered === undefined) {
          store.addMachine(m);
          store.addAudit(user, `machines.${r.name}`, "(not registered)", `${addressOf(r)}, host key ${key}`);
        } else {
          store.addAudit(user, `machines.${r.name}.hostKey`, "(replaced)", key);
        }
        store.updateMachine(r.name, seen.found);
        executor.trustHostKey(r, r.hostKey); // last: if it fails, nothing is registered, and the other way round
      });
      // What was sent to it before, and failed, no longer counts.
      if (place.registered !== undefined) monitor.forget({ id: place.registered });
      r.state = "joined";
      r.outcome = `This machine is registered as ${r.name}, and slaim can use it.`;
    } finally {
      if (r.state === "checking") r.state = "waiting";
    }
    machinesChanged();
    return c.json(joinView(r));
  });

  const machine = (c: Context) => {
    const m = store.getMachine(c.req.param("name") ?? "");
    if (!m) throw new HTTPException(404, { message: "no such machine" });
    return m;
  };
  const probe = async (m: Machine) => {
    const probed = await monitor.probe(m);
    if (!probed) throw new HTTPException(409, { message: `machine ${m.name} was removed or changed while it was being probed` });
    return probed;
  };
  /** Registers a machine and probes it; it is ready if the probe succeeds, else `error` says why not. */
  app.post("/api/admin/machines", async (c) => {
    const m = parse(machineSchema, await json(c));
    if (store.getMachine(m.name)) throw new HTTPException(409, { message: `machine ${m.name} exists` });
    store.addMachine(newMachine(m));
    const probed = await probe(store.getMachine(m.name)!);
    machinesChanged();
    return c.json(machineView(probed), 201);
  });
  app.post("/api/admin/machines/:name/probe", async (c) => {
    const probed = await probe(machine(c));
    machinesChanged();
    return c.json(machineView(probed));
  });
  /**
   * Draining: the machine starts nothing new from its queue, whose tasks stay
   * there until the policy agent takes them back; running ones finish.
   * `{"draining": false}` undoes it.
   */
  app.post("/api/admin/machines/:name/drain", async (c) => {
    const { draining } = parse(z.object({ draining: z.boolean().default(true) }), await json(c).catch(() => ({})));
    store.updateMachine(machine(c).name, { draining });
    machinesChanged();
    return c.json(machineView(machine(c)));
  });
  /** What the policy agent and everybody should know about the machine, in plain words; may be empty. */
  app.put("/api/admin/machines/:name/note", async (c) => {
    const { note, expected } = parse(noteSchema(4000), await json(c));
    store.transaction(() => {
      const m = machine(c);
      if (expected !== m.note) {
        throw new HTTPException(409, { message: `the note on ${m.name} was changed meanwhile, by someone else or the policy agent: look at it again.` });
      }
      if (note === m.note) return;
      store.updateMachine(m.name, { note });
      auditChanges(store, c.get("user").login, `machines.${m.name}`, { note: m.note }, { note });
      policy.emit({ type: "machine_note_changed", machine: m.name });
    });
    return c.json(machineView(machine(c)));
  });
  /**
   * Changes the account or the work directory slaim uses on a machine. Only
   * while nothing of slaim runs there: a running task could no longer be
   * polled or killed. The machine must then pass a probe with the new
   * values before it takes tasks again. Files of earlier tasks stay where
   * they were written and are no longer served.
   */
  app.post("/api/admin/machines/:name/ssh", async (c) => {
    const changes = parse(z.strictObject({ sshUser: sshUserSchema.optional(), workDir: workDirSchema.optional() }), await json(c));
    // From here to the end of the transaction nothing waits: the machine is read, checked and changed in one step.
    const m = machine(c);
    const busy = store.runningTasks(m.name).length + dispatcher.startingOn(m.name) + store.pendingKills(m.name).length;
    if (busy > 0) {
      throw new HTTPException(409, {
        message: `${m.name} still has ${busy} tasks running or waiting to be killed. Drain it and wait until it is idle, then change its SSH settings.`,
      });
    }
    const before = { sshUser: m.sshUser, workDir: m.workDir };
    const after = { ...before, ...changes };
    if (after.sshUser === before.sshUser && after.workDir === before.workDir) return c.json(machineView(m));
    store.transaction(() => {
      store.updateMachine(m.name, { ...after, status: "unprobed", error: null });
      auditChanges(store, c.get("user").login, `machines.${m.name}`, before, after);
    });
    monitor.forget(m);
    // If the machine is changed again meanwhile, this probe's result is dropped and the later one's counts.
    await monitor.probe(machine(c));
    dispatcher.schedule();
    return c.json(machineView(machine(c)));
  });
  /**
   * Removes a drained machine; the tasks in its queue go back to the global
   * queue. Not while slaim still has to kill cancelled or lost tasks there,
   * which needs the machine to answer once more; `?force=true` gives those
   * up, for a machine that is gone for good.
   */
  app.delete("/api/admin/machines/:name", (c) => {
    const m = machine(c);
    if (m.status === "ready" && !m.draining) throw new HTTPException(409, { message: "drain the machine first" });
    const running = store.runningTasks(m.name).length;
    if (running > 0) throw new HTTPException(409, { message: `${running} tasks are still running on the machine` });
    const unfinished = store.pendingKills(m.name).length + dispatcher.startingOn(m.name);
    if (unfinished > 0 && c.req.query("force") !== "true") {
      throw new HTTPException(409, {
        message: `${unfinished} cancelled or lost tasks may still be running on the machine; slaim kills them when it next reaches it. Wait, or remove with ?force=true if the machine is gone for good.`,
      });
    }
    store.transaction(() => {
      // Its pending tasks are back in the global queue, for the agent to place anew.
      emitRequeued((e) => policy.emit(e), store.deleteMachine(m.name));
      policy.emit({ type: "machine_changed", machine: m.name, status: "removed" });
    });
    return c.json({ ok: true });
  });

  app.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  // ---- the website: static files, and index.html for client-side routes

  if (ctx.webDir) {
    app.use("*", serveStatic({ root: ctx.webDir }));
    app.get("*", serveStatic({ root: ctx.webDir, path: "index.html" }));
  }
  return app;
}
