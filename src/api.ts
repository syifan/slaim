import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { newSecret, type Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { capacity, runDir, userKey, type Machine, type Store, type Task, type User } from "./db.ts";
import { schedulerInput, targetOf, type Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import { instructions } from "./instructions.ts";
import { joinScript } from "./join.ts";
import type { Monitor } from "./monitor.ts";
import type { PolicyEngine } from "./policy/engine.ts";
import { fingerprint, observedPeaks, runningUsage, scheduledMemoryMb } from "./scheduler.ts";

export interface ApiContext {
  config: Config;
  store: Store;
  auth: Auth;
  executor: Executor;
  dispatcher: Dispatcher;
  monitor: Monitor;
  policy: PolicyEngine;
  headPublicKey: string;
  /** Directory of the built website; nothing is served if absent. */
  webDir?: string;
}

type Env = { Variables: { user: User } };

const jobSchema = z.strictObject({
  name: z.string().max(200).default(""),
  intent: z.string().max(4000).default(""),
  priority: z.number().int().min(-100).max(100).default(0),
  resources: z.strictObject({
    cores: z.number().positive(),
    memoryMb: z.number().positive(),
    gpus: z.number().int().min(0).default(0),
    diskMb: z.number().min(0).default(0),
  }),
  constraints: z
    .strictObject({
      os: z.enum(["linux", "macos"]).optional(),
      arch: z.string().optional(),
      labels: z.array(z.string()).default([]),
    })
    .prefault({}),
  hold: z.boolean().default(false),
  tasks: z
    .array(
      z.strictObject({
        command: z.string().min(1),
        env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({}),
      }),
    )
    .min(1),
});

const machineSchema = z.strictObject({
  name: z.string().regex(/^[\w.-]+$/),
  host: z.string().regex(/^[\w.:-]+$/).optional(),
  port: z.number().int().positive().optional(),
  sshUser: z.string().regex(/^[a-z_][a-z0-9_-]*$/).optional(),
  labels: z.array(z.string().regex(/^[\w.-]+$/)).default([]),
  preference: z.number().int().min(-100).max(100).default(0),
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
async function jobBody(c: Context): Promise<unknown> {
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

const limit = (c: Context, fallback: number) => Math.min(Math.max(Number(c.req.query("limit")) || fallback, 1), 10_000);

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
  const { config, store, auth, executor, dispatcher, monitor, policy } = ctx;
  const app = new Hono<Env>();
  const inputDir = (jobId: number) => join(config.dataDir, "inputs", String(jobId));
  const stagingDir = join(config.dataDir, "uploads");
  const joinCommand = `curl -fsSL ${config.publicUrl}/join.sh | sudo sh`;

  app.onError((e, c) => {
    if (e instanceof HTTPException) return c.json({ error: e.message }, e.status);
    console.error(e);
    return c.json({ error: (e as Error).message }, 500);
  });

  // ---- public

  app.get("/llms.txt", (c) => c.text(instructions(config.publicUrl)));
  app.get("/join.sh", (c) => c.text(joinScript(config.ssh.user, ctx.headPublicKey)));
  app.get("/api/info", (c) =>
    c.json({ devMode: config.auth.devMode, agentEnabled: policy.enabled, retentionDays: config.retentionDays }),
  );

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
    const file = join(inputDir(job.id), relativePath(c, "/inputs/"));
    if (!(await stat(file).catch(() => null))?.isFile()) throw new HTTPException(404, { message: "no such input file" });
    return download(createReadStream(file));
  });

  // ---- everything else under /api needs a user token

  app.use("/api/*", async (c, next) => {
    const token = bearer(c);
    const user = token ? auth.authenticate(token) : undefined;
    if (!user) throw new HTTPException(401, { message: "missing or invalid token" });
    c.set("user", user);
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

  const ownJob = (c: Context<Env>) => {
    const job = store.getJob(id(c));
    if (!job) throw new HTTPException(404, { message: "no such job" });
    const user = c.get("user");
    if (userKey(job.user) !== userKey(user.login) && !user.isAdmin) throw new HTTPException(403, { message: "not your job" });
    return job;
  };

  app.post("/api/jobs", async (c) => {
    const j = parse(jobSchema, await jobBody(c));
    const user = c.get("user").login;
    const jobId = store.createJob({
      user,
      name: j.name,
      intent: j.intent,
      priority: j.priority,
      ...j.resources,
      os: j.constraints.os ?? null,
      arch: j.constraints.arch ?? null,
      labels: j.constraints.labels,
      token: newSecret("job"),
      held: j.hold,
      tasks: j.tasks.map((t) => ({ ...t, fingerprint: fingerprint(t.command) })),
    });
    policy.emit({ type: "job_submitted", jobId, user, intent: j.intent });
    dispatcher.schedule();
    return c.json(store.getJobSummary(jobId), 201);
  });

  app.get("/api/jobs", (c) =>
    c.json(store.listJobs({ user: c.req.query("user"), active: c.req.query("active") === "true", limit: limit(c, 100) })),
  );
  app.get("/api/jobs/:id", (c) => {
    const job = store.getJobSummary(id(c));
    if (!job) throw new HTTPException(404, { message: "no such job" });
    return c.json(job);
  });
  app.get("/api/jobs/:id/tasks", (c) =>
    c.json(
      store.listTasks({
        jobId: id(c),
        state: c.req.query("state") as Task["state"] | undefined,
        limit: limit(c, 1000),
        offset: Number(c.req.query("offset")) || 0,
      }),
    ),
  );
  /** Releases a job that was submitted with `hold`. */
  app.post("/api/jobs/:id/start", (c) => {
    store.releaseJob(ownJob(c).id);
    dispatcher.schedule();
    return c.json(store.getJobSummary(id(c)));
  });
  app.post("/api/jobs/:id/cancel", async (c) => {
    store.cancelJob(ownJob(c).id);
    // Carries out the kills right away rather than at the next periodic
    // tick, and gives the freed resources to other tasks.
    void monitor.requestTick().catch((e) => console.error(e));
    return c.json(store.getJobSummary(id(c)));
  });

  app.put("/api/jobs/:id/inputs/*", async (c) => {
    const job = ownJob(c);
    const file = join(inputDir(job.id), relativePath(c, "/inputs/"));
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
    const root = inputDir(id(c));
    const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(() => []);
    const files = [];
    for (const e of entries) {
      if (!e.isFile()) continue;
      const full = join(e.parentPath, e.name);
      files.push({ path: full.slice(root.length + 1), size: (await stat(full)).size });
    }
    return c.json(files.sort((a, b) => a.path.localeCompare(b.path)));
  });

  app.get("/api/tasks", (c) =>
    c.json(store.listTasks({ state: c.req.query("state") as Task["state"] | undefined, limit: limit(c, 200) })),
  );
  app.get("/api/tasks/:id", (c) => {
    const task = store.getTask(id(c));
    if (!task) throw new HTTPException(404, { message: "no such task" });
    return c.json(task);
  });

  /** Where a task's files are. Outputs stay on the worker; the head only passes them through. */
  const taskLocation = (c: Context) => {
    const task = store.getTask(id(c));
    if (!task) throw new HTTPException(404, { message: "no such task" });
    const machine = task.machine ? store.getMachine(task.machine) : undefined;
    if (!machine) throw new HTTPException(404, { message: "the task has no files: it has not run, or its machine was removed" });
    return { target: targetOf(machine), dir: runDir(task) };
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

  /**
   * Machines with what slaim may use of them (`capacity`) and what their
   * running tasks hold: as declared, and `scheduledMemoryMb` as the
   * scheduler books it after learning the tasks' real memory use.
   */
  const machineViews = () => {
    const input = schedulerInput(store, Date.now());
    const booked = runningUsage(input);
    return store.listMachines().map((m) => {
      const running = input.running.filter((t) => t.machine === m.name);
      const sum = (of: (t: (typeof running)[number]) => number) => running.reduce((n, t) => n + of(t), 0);
      return {
        ...m,
        capacity: capacity(m),
        runningTasks: running.length,
        usedCores: sum((t) => t.declared.cores),
        usedMemoryMb: sum((t) => t.declared.memoryMb),
        scheduledMemoryMb: sum((t) => booked.get(t.id)!.memoryMb),
        usedGpus: sum((t) => t.declared.gpus),
      };
    });
  };
  const machineView = (m: Machine) => machineViews().find((v) => v.name === m.name)!;
  app.get("/api/machines", (c) => c.json(machineViews()));
  app.get("/api/reservations", (c) => c.json(store.activeReservations()));
  app.get("/api/params", (c) => c.json(store.getParams()));

  /**
   * Declared against observed memory per command group; `mismatch` marks
   * the large differences. `scheduledMb` is what the scheduler books for a
   * task of the group right now, by the scheduler's own rule; it is null for
   * a group with no waiting or running task, which the scheduler no longer
   * considers.
   */
  app.get("/api/memory", (c) => {
    const input = schedulerInput(store, Date.now());
    const observed = observedPeaks(input);
    return c.json(
      store.memoryGroups(limit(c, 200)).map((g) => {
        const ratio = g.observedPeakMb / g.declaredMb;
        return {
          ...g,
          scheduledMb: g.liveTasks > 0 ? scheduledMemoryMb(g.declaredMb, observed(g), input.params.memoryMargin) : null,
          // A peak of 0 means the tasks were too short to be sampled, not that they used nothing.
          mismatch: ratio > 1.2 ? "over" : ratio < 0.25 && g.observedPeakMb > 0 ? "under" : null,
        };
      }),
    );
  });

  // ---- natural-language requests and the policy agent

  app.post("/api/requests", async (c) => {
    const { text } = parse(z.object({ text: z.string().min(1).max(4000) }), await json(c));
    const user = c.get("user").login;
    const requestId = store.addRequest(user, text);
    policy.emit({ type: "request_submitted", requestId, user, text });
    return c.json(store.getRequest(requestId), 201);
  });
  app.get("/api/requests", (c) => c.json(store.listRequests({ user: c.req.query("user"), limit: limit(c, 100) })));
  app.get("/api/requests/:id", (c) => {
    const request = store.getRequest(id(c));
    if (!request) throw new HTTPException(404, { message: "no such request" });
    // The agent's reasoning: what it changed in the run that resolved the request, and its summary.
    const run = request.runId === null ? undefined : store.getAgentRun(request.runId);
    return c.json({ ...request, agentSummary: run?.summary ?? null, agentChanges: run ? store.agentLog(run.id) : [] });
  });
  app.get("/api/agent/runs", (c) => c.json(store.listAgentRuns(limit(c, 50))));

  // ---- admin

  app.get("/api/admin/policies", (c) => c.json(store.listPolicies()));
  app.post("/api/admin/policies", async (c) => {
    const { text } = parse(z.object({ text: z.string().min(1).max(4000) }), await json(c));
    const policyId = store.addPolicy(text, c.get("user").login);
    policy.emit({ type: "policy_changed" });
    return c.json({ id: policyId }, 201);
  });
  app.delete("/api/admin/policies/:id", (c) => {
    if (!store.deletePolicy(id(c))) throw new HTTPException(404, { message: "no such policy" });
    policy.emit({ type: "policy_changed" });
    return c.json({ ok: true });
  });

  app.put("/api/admin/params", async (c) => {
    const params = store.setParams(parse(paramsSchema, await json(c)));
    dispatcher.schedule();
    return c.json(params);
  });

  app.get("/api/admin/users", (c) => c.json(store.listUsers()));
  app.put("/api/admin/users/:login", async (c) => {
    const login = c.req.param("login");
    if (!/^[A-Za-z0-9-]+$/.test(login)) throw new HTTPException(400, { message: "not a GitHub username" });
    const body = parse(
      z.strictObject({ isAdmin: z.boolean().optional(), quotaCores: z.number().positive().nullable().optional() }),
      await json(c),
    );
    const existing = store.getUser(login);
    if (existing?.isAdmin && body.isAdmin === false && store.countAdmins() === 1) {
      throw new HTTPException(409, { message: "the last admin cannot be demoted" });
    }
    // Without a role, an existing user keeps theirs: adding a user again changes nothing.
    store.upsertUser(existing?.login ?? login, body.isAdmin ?? existing?.isAdmin ?? false);
    if (body.quotaCores !== undefined) store.setUserQuota(existing?.login ?? login, body.quotaCores);
    dispatcher.schedule();
    return c.json(store.getUser(login));
  });
  app.delete("/api/admin/users/:login", (c) => {
    const user = store.getUser(c.req.param("login"));
    if (!user) throw new HTTPException(404, { message: "no such user" });
    if (user.isAdmin && store.countAdmins() === 1) throw new HTTPException(409, { message: "the last admin cannot be removed" });
    store.deleteUser(user.login);
    return c.json({ ok: true });
  });

  app.get("/api/admin/join", (c) => c.json({ publicKey: ctx.headPublicKey, sshUser: config.ssh.user, command: joinCommand }));

  const machine = (c: Context) => {
    const m = store.getMachine(c.req.param("name") ?? "");
    if (!m) throw new HTTPException(404, { message: "no such machine" });
    return m;
  };
  const probe = async (m: Machine) => {
    const probed = await monitor.probe(m);
    if (!probed) throw new HTTPException(409, { message: `machine ${m.name} was removed while it was being probed` });
    return probed;
  };
  /** Registers a machine and probes it; it is ready if the probe succeeds, else `error` says why not. */
  app.post("/api/admin/machines", async (c) => {
    const m = parse(machineSchema, await json(c));
    if (store.getMachine(m.name)) throw new HTTPException(409, { message: `machine ${m.name} exists` });
    store.addMachine({
      name: m.name,
      host: m.host ?? m.name,
      port: m.port ?? null,
      sshUser: m.sshUser ?? config.ssh.user,
      labels: m.labels,
      preference: m.preference,
      capCores: m.capCores ?? null,
      capMemoryMb: m.capMemoryMb ?? null,
      capGpus: m.capGpus ?? null,
    });
    const probed = await probe(store.getMachine(m.name)!);
    dispatcher.schedule();
    return c.json(machineView(probed), 201);
  });
  app.post("/api/admin/machines/:name/probe", async (c) => {
    const probed = await probe(machine(c));
    dispatcher.schedule();
    return c.json(machineView(probed));
  });
  /** Draining: no new tasks are placed; running ones finish. `{"draining": false}` undoes it. */
  app.post("/api/admin/machines/:name/drain", async (c) => {
    const { draining } = parse(z.object({ draining: z.boolean().default(true) }), await json(c).catch(() => ({})));
    store.updateMachine(machine(c).name, { draining });
    dispatcher.schedule();
    return c.json(machineView(machine(c)));
  });
  /** Machines with a higher preference are used first. */
  app.post("/api/admin/machines/:name/preference", async (c) => {
    const { preference } = parse(z.object({ preference: z.number().int().min(-100).max(100) }), await json(c));
    store.updateMachine(machine(c).name, { preference });
    return c.json(machineView(machine(c)));
  });
  /**
   * Removes a drained machine. Not while slaim still has to kill cancelled
   * or requeued tasks there, which needs the machine to answer once more;
   * `?force=true` gives those up, for a machine that is gone for good.
   */
  app.delete("/api/admin/machines/:name", (c) => {
    const m = machine(c);
    if (m.status === "ready" && !m.draining) throw new HTTPException(409, { message: "drain the machine first" });
    const running = store.runningTasks(m.name).length;
    if (running > 0) throw new HTTPException(409, { message: `${running} tasks are still running on the machine` });
    const unfinished = store.pendingKills(m.name).length + dispatcher.startingOn(m.name);
    if (unfinished > 0 && c.req.query("force") !== "true") {
      throw new HTTPException(409, {
        message: `${unfinished} cancelled or requeued tasks may still be running on the machine; slaim kills them when it next reaches it. Wait, or remove with ?force=true if the machine is gone for good.`,
      });
    }
    store.deleteMachine(m.name);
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
