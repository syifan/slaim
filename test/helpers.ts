import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { LanguageModel } from "ai";
import { createSlaim, type Dependencies, type Slaim } from "../src/app.ts";
import { parseConfig, type Config } from "../src/config.ts";
import { admits, Store, type NewJob, type Task } from "../src/db.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import type { ModelSettings } from "../src/settings.ts";

export interface TestCluster {
  slaim: Slaim;
  executor: FakeExecutor;
  config: Config;
  dataDir: string;
  /** Calls the API as `user` (logged in through dev mode) and returns status, parsed body and headers. */
  api(user: string | null, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any; headers: Headers }>;
  /** Registers a fake worker as a ready machine. */
  /**
   * Adds a machine through the API, as if the policy agent had been told of
   * it already: no run is woken for it, so that a scripted model's answers
   * go to the runs a test is about.
   */
  addMachine(name: string, probe?: Parameters<FakeExecutor["addWorker"]>[1], extra?: Record<string, unknown>): Promise<void>;
  /** Polls the workers and schedules, then waits until task starts have been delivered. */
  tick(): Promise<void>;
  /**
   * Waits until the policy agent has nothing to do, the polls and the
   * scheduling pass that its changes asked for have run, and the starts are
   * delivered.
   */
  settle(): Promise<void>;
  /**
   * Puts up to `count` (by default all) queued tasks of a job in a machine's
   * queue, as the policy agent does, and lets the dispatcher start what fits;
   * returns how many. Without the agent nothing else does.
   */
  enqueue(jobId: number, machine: string, count?: number): number;
}

/** Every event starts a run of the agent at once. */
export const NO_GAPS = { soon: 0, routine: 0 };

export const tempDir = () => mkdtempSync(join(tmpdir(), "slaim-test-"));

const most = Number.MAX_SAFE_INTEGER;
/** A machine's size that any task fits: for `Store.enqueue` in tests. */
export const anySize = [{ cores: most, memoryMb: most, gpus: most, diskMb: most }];

/**
 * A job of alice's for `Store.createJob`, which tells the policy agent
 * nothing of it: `n` tasks `./x <i>` of 1 core and 100 MB.
 */
export const newJob = (n: number, over: Partial<NewJob> = {}): NewJob => ({
  user: "alice", name: "", intent: "", os: null, arch: null, labels: [], token: "t", held: false,
  tasks: Array.from({ length: n }, (_, i) => ({ command: `./x ${i}`, env: {}, fingerprint: "./x _", cores: 1, memoryMb: 100, gpus: 0, diskMb: 0 })),
  ...over,
});

/** Puts a queued task in a machine's queue and starts it there, in the database only: what the dispatcher does, without a worker. */
export function startOn(store: Store, task: Pick<Task, "id" | "jobId" | "idx">, machine: string): void {
  store.enqueue({ machine, jobId: task.jobId, count: 1, indices: [task.idx], fit: anySize });
  if (!store.startTask(task.id)) throw new Error(`task ${task.id} could not be started`);
}

/** From here on the agent is given all waiting tasks at once, as if no briefing on them could be written: for tests that are about something else. */
export function withoutBriefings(store: Store): void {
  const give = (which: string) => `INSERT OR REPLACE INTO task_briefings (taskId, attempt, kind, basis) SELECT id, attempt, '', '' FROM tasks WHERE ${which}`;
  (store as unknown as { db: DatabaseSync }).db.exec(`
    ${give("id NOT IN (SELECT taskId FROM task_briefings)")};
    CREATE TEMP TRIGGER given AFTER INSERT ON main.tasks BEGIN ${give("id = NEW.id")}; END;
    CREATE TEMP TRIGGER given_again AFTER UPDATE OF attempt ON main.tasks BEGIN ${give("id = NEW.id")}; END;
  `);
}

/** A head with a fake executor; users `admin` (admin), `alice` and `bob` exist. */
export function testCluster(
  options: {
    dataDir?: string;
    /** A fake model: the agent is on, with this one model in its list. */
    model?: LanguageModel | null;
    /** In place of `model`: makes a model from its settings, as the real head does. The list is empty until one is added. */
    agentModel?: Dependencies["agentModel"];
    /** The pauses after a round of failed attempts, in place of the real ones. */
    agentPausesMs?: Dependencies["agentPausesMs"];
    /** How long events that are not urgent wait after a run; none by default, so that each starts one. `real`: as the real head does. */
    agentGaps?: Dependencies["agentGaps"] | "real";
    /** Whether waiting tasks are to be briefed before the agent is given them, as they really are; else see `withoutBriefings`. */
    briefings?: boolean;
    executor?: FakeExecutor;
    fetch?: typeof fetch;
    config?: Record<string, unknown>;
    /** The monitor's settings, in place of the tests' own (a machine is unreachable after two failed polls). */
    monitor?: Record<string, unknown>;
  } = {},
): TestCluster {
  const config = parseConfig({ publicUrl: "http://head.test", auth: { admins: ["admin"], devMode: true }, ...options.config });
  const dataDir = options.dataDir ?? tempDir();
  const executor = options.executor ?? new FakeExecutor();
  const { model } = options;
  if (model) {
    const store = new Store(join(dataDir, "slaim.db"));
    if (!store.getParam("agentModels")) store.setParam("agentModels", { lastId: 1, models: [{ id: 1, ...FAKE_MODEL }] });
    store.close();
  }
  const slaim = createSlaim(config, {
    dataDir,
    executor,
    // By default the real rule applies: the agent is on once it has a model.
    agentModel: options.agentModel ?? (model ? () => model : undefined),
    agentPausesMs: options.agentPausesMs,
    inputPausesMs: [1, 1],
    agentGaps: options.agentGaps === "real" ? undefined : (options.agentGaps ?? (() => NO_GAPS)),
    headPublicKey: "ssh-ed25519 AAAATEST slaim-head",
    fetch: options.fetch,
  });
  if (options.monitor || slaim.store.getParam("monitor") === undefined) slaim.store.setParam("monitor", options.monitor ?? { unreachableAfterPolls: 2 });
  slaim.store.newRunTag = () => RUN_TAG;
  if (!options.briefings) withoutBriefings(slaim.store);
  slaim.store.upsertUser("alice", false);
  slaim.store.upsertUser("bob", false);

  const tokens = new Map<string, string>();
  const api: TestCluster["api"] = async (user, method, path, body, headers = {}) => {
    if (user && !tokens.has(user)) {
      const res = await slaim.app.request("/api/auth/dev-login", { method: "POST", body: JSON.stringify({ login: user }) });
      tokens.set(user, ((await res.json()) as { token: string }).token);
    }
    const res = await slaim.app.request(path, {
      method,
      headers: { ...(user ? { authorization: `Bearer ${tokens.get(user)}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed, headers: res.headers };
  };

  return {
    slaim,
    executor,
    config,
    dataDir,
    api,
    async addMachine(name, probe, extra = {}) {
      executor.addWorker(name, probe);
      const announce = slaim.monitor.announceMachines;
      slaim.monitor.announceMachines = () => void slaim.store.machineChanges();
      try {
        const res = await api("admin", "POST", "/api/admin/machines", { name, ...extra });
        if (res.status !== 201 || res.body.status !== "ready") throw new Error(`adding ${name} failed: ${JSON.stringify(res.body)}`);
      } finally {
        slaim.monitor.announceMachines = announce;
      }
    },
    async tick() {
      await slaim.monitor.requestTick();
      await slaim.dispatcher.settled();
    },
    async settle() {
      await slaim.policy.idle();
      await slaim.briefer.idle();
      await slaim.monitor.settled();
      await slaim.dispatcher.settled();
    },
    enqueue(jobId, machine, count = 1_000_000) {
      const fit = admits(slaim.store.getMachine(machine)!, slaim.store.getParams());
      const tasks = slaim.store.enqueue({ machine, jobId, count, fit });
      slaim.dispatcher.schedule();
      return tasks;
    },
  };
}

const MODELS = "/api/admin/settings/agentModels";
const FAKE_MODEL: ModelSettings = { provider: "openai", apiKey: "sk-test-0123456789" };

/** Adds a model at the end of the policy agent's list, as an admin does on the website; returns its ID. */
export async function addModel(c: TestCluster, settings: ModelSettings = FAKE_MODEL): Promise<number> {
  const { status, body } = await c.api("admin", "POST", MODELS, settings);
  if (status !== 201) throw new Error(`the model was refused: ${JSON.stringify(body)}`);
  return body.agentModels.at(-1).id;
}

/** Turns the policy agent on by adding a model, or off by removing all it has. */
export async function turnAgent(c: TestCluster, on: boolean): Promise<void> {
  if (on) await addModel(c);
  else for (const { id } of c.slaim.settings.agentModels()) await c.api("admin", "DELETE", `${MODELS}/${id}`);
}

/** The `runTag` of all attempts in a `testCluster`, where a real head makes one for each. It has digits only, as a real one can, and must not pass for a number. */
const RUN_TAG = "1234567812345678";

/** The run directory of a task attempt such as "1-0", by default of alice's job 1. */
export const dir = (attempt: string, jobId = 1, user = "alice") => `users/${user}/jobs/${jobId}/${attempt}-${RUN_TAG}`;

/** A job of `n` tasks, each `./sim --seed <i>`, declaring 1 core and 1000 MB unless overridden. */
export const job = (n: number, overrides: Record<string, unknown> = {}) => ({
  resources: { cores: 1, memoryMb: 1000 },
  tasks: Array.from({ length: n }, (_, i) => ({ command: `./sim --seed ${i}` })),
  ...overrides,
});

/** Sets the global note as the website does: in place of the one there now. */
export async function putGlobalNote(c: TestCluster, note: string, user = "admin") {
  const { note: expected } = (await c.api(user, "GET", "/api/note")).body;
  return c.api(user, "PUT", "/api/admin/note", { note, expected });
}

/** Sets a machine's note as the website does: in place of the one there now. */
export async function putMachineNote(c: TestCluster, machine: string, note: unknown, user = "admin") {
  const machines: { name: string; note: string }[] = (await c.api(user, "GET", "/api/machines")).body;
  const expected = machines.find((m) => m.name === machine)?.note ?? "";
  return c.api(user, "PUT", `/api/admin/machines/${machine}/note`, { note, expected });
}
