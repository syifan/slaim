import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { taskSource } from "../examples/task-source.ts";
import { hashToken } from "../src/auth.ts";
import { isOwnNetwork, Outside } from "../src/outside.ts";
import { offeredJobSchema, offeredRunSchema, Sources } from "../src/sources.ts";
import { dir, job, newJob, startOn, tempDir, testCluster, type TestCluster } from "./helpers.ts";
import { call, say, scripted } from "./model.ts";

const TOKEN = "pool-token-123456";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");
const PROGRAM = "echo hello > result.json\n";
const program = sha256(PROGRAM);
/** A piece of work, as a source describes it. */
const work = (over: object = {}) => ({
  command: "sh work.sh 1", resources: { cores: 1, memoryMb: 1000 }, inputs: { "work.sh": "work.sh" }, results: ["result.json"], ...over,
});

/** What to undo after a test. */
const endings: (() => unknown)[] = [];
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(async () => {
  for (const end of endings.splice(0).reverse()) await end();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** An HTTP server of a test; returns its address. */
async function serve(handle: (req: IncomingMessage, res: ServerResponse) => unknown): Promise<string> {
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  endings.push(() => (server.closeAllConnections(), new Promise((closed) => server.close(closed))));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** What kind of call it is, by the address: "jobs", "runs", "claim", "renew", "report" or "artifacts/<hash>"; and for which job or run. */
function callOf(url: string): { call: string; job?: string; id?: string } {
  const [what, name, call] = url.slice(1).split(/[/?]/).map(decodeURIComponent);
  if (what === "jobs" && name !== undefined) return { call: call!, job: name };
  return what === "runs" ? { call: call!, id: name! } : { call: url.slice(1) };
}
/** Answers, as `instead`, the calls for jobs and for work: there is one job, and a claim gives these runs of it. */
const gives = (job: object, ...runs: object[]) => (call: string, res: ServerResponse): boolean =>
  (call === "jobs" && !!res.end(JSON.stringify({ jobs: [{ id: "sim", state: "open", waiting: 1000, ...job }] }))) || (call === "claim" && !!res.end(JSON.stringify({ runs })));

/** The example service. `calls` is what it was asked, with the job or run from the address in the body; `instead` may answer in its place, by returning true. */
async function startSource(
  jobs: Record<string, object> = { sim: { name: "Simulations", intent: "Not urgent.", files: { "work.sh": program } } },
  artifacts: Record<string, string> = { [program]: PROGRAM },
) {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const service = taskSource(TOKEN, ":memory:", jobs, artifacts);
  const calls: { method: string | undefined; call: string; url: string; body: any; authorization: string | undefined }[] = [];
  const pool = {
    ...service,
    calls,
    instead: undefined as undefined | ((call: string, res: ServerResponse, body: any) => boolean | void),
    url: "",
    /** The bodies of the calls of one kind so far. */
    asked: (call: string) => calls.filter((c) => c.call === call).map((c) => c.body),
    /** Every request for a file so far. */
    askedForFiles: () => calls.filter((c) => c.call.startsWith("artifacts")),
    tasks: () => service.db.prepare("SELECT state, result FROM task ORDER BY id").all() as { state: string; result: string | null }[],
    runs: () => service.db.prepare("SELECT id, task, state, error, url FROM run ORDER BY rowid").all() as { id: string; task: number; state: string; error: string | null; url: string | null }[],
  };
  pool.url = await serve(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    const { call, ...about } = callOf(req.url!);
    const body = { ...about, ...(text && JSON.parse(text)) };
    calls.push({ method: req.method, call, url: req.url!, body, authorization: req.headers.authorization });
    if (pool.instead?.(call, res, body)) return;
    service.server.emit("request", Object.assign(Readable.from([Buffer.from(text)]), { url: req.url, method: req.method, headers: req.headers }), res);
  });
  return pool;
}

/** A head whose policy agent is on, though it does nothing. */
function head(options: Parameters<typeof testCluster>[0] = {}): TestCluster {
  const c = testCluster(options);
  vi.spyOn(c.slaim.policy, "status", "get").mockReturnValue({ enabled: true, failing: null });
  endings.push(() => stop(c));
  return c;
}
const stopped = new WeakSet<TestCluster>();
const stop = async (c: TestCluster) => {
  if (!stopped.has(c)) await c.slaim.stop();
  stopped.add(c);
};
/** Does all that is due with the sources. */
const look = async (c: TestCluster) => {
  c.slaim.sources.look();
  await c.slaim.sources.settled();
};
const add = async (c: TestCluster, url: string, user = "alice", name = "Pool") => {
  const added = await c.api(user, "POST", "/api/sources", { name, url, token: TOKEN });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  return added.body as { id: number };
};
const views = async (c: TestCluster, user = "alice") => (await c.api(user, "GET", "/api/sources")).body;
const jobs = async (c: TestCluster) => (await c.api("alice", "GET", "/api/jobs")).body;
const task = async (c: TestCluster, id: number) => (await c.api("alice", "GET", `/api/tasks/${id}`)).body;

/** A head with a machine and a source whose first run waits as task 1 of job 1. */
async function started(over: object = {}) {
  const pool = await startSource();
  pool.add("sim", work(over));
  const c = head();
  await c.addMachine("m1");
  const { id } = await add(c, pool.url);
  await look(c);
  return { pool, c, id };
}

describe("a run's life", () => {
  it("comes as a task of the user's, with its files, and goes back with its result", async () => {
    const pool = await startSource();
    const c = head();
    await c.addMachine("m1");
    const { status, body } = await c.api("alice", "POST", "/api/sources", { name: "Pool", url: `${pool.url}/`, token: TOKEN });
    expect(status).toBe(201);
    expect(body).toMatchObject({ name: "Pool", url: pool.url, tokenHint: "****3456", paused: false, contactAt: Date.now(), errors: {}, runs: { waiting: 0, running: 0, ended: 0 } });
    expect(pool.calls).toEqual([{ method: "GET", call: "jobs", url: "/jobs", body: {}, authorization: `Bearer ${TOKEN}` }]);

    const emit = vi.spyOn(c.slaim.policy, "emit");
    pool.add("sim", work({ env: { SEED: "7" }, estimateMinutes: 5 }));
    await look(c);
    expect(pool.asked("claim")).toEqual([{ job: "sim", max: 100, leaseSeconds: 2700 }]);
    expect(pool.askedForFiles()).toEqual([{ method: "GET", call: `artifacts/${program}`, url: `/artifacts/${program}`, body: {}, authorization: `Bearer ${TOKEN}` }]);
    expect(await jobs(c)).toMatchObject([{ id: 1, user: "alice", name: "Simulations", intent: "Not urgent.", source: "Pool", acceptsTasks: true, taskCounts: { queued: 1 } }]);
    expect(await task(c, 1)).toMatchObject({ command: "sh work.sh 1", env: { SEED: "7" }, cores: 1, memoryMb: 1000, estimateMinutes: 5, inputs: { "work.sh": "work.sh" } });
    expect(emit.mock.calls).toEqual([[expect.objectContaining({ type: "job_submitted", jobId: 1, intent: "Not urgent." })]]);
    expect((await views(c))[0].runs).toEqual({ waiting: 1, running: 0, ended: 0 });
    expect(readdirSync(join(c.dataDir, "staging"))).toEqual([]);

    c.enqueue(1, "m1");
    await c.tick();
    expect(c.executor.workers.get("m1")!.tasks.get(dir("1-0"))!.files.get("work.sh")!.toString()).toBe(PROGRAM);
    later(5 * MINUTE);
    await look(c);
    const [run] = pool.runs();
    expect(pool.asked("renew")).toEqual([{ job: "sim", leaseSeconds: 2700, waiting: 0, running: 1 }]);

    const { startedAt } = await task(c, 1);
    c.executor.finish(dir("1-0"), 0, 321, { "result.json": '{"primes":25}', "other.txt": "not asked for", stderr: "only a warning" });
    await c.tick();
    const { finishedAt } = await task(c, 1);
    await look(c);
    expect(pool.asked("report")).toEqual([{
      id: run!.id, outcome: "succeeded", exitCode: 0, error: null, startedAt, finishedAt, peakMemoryMb: 321, machine: "m1",
      url: "http://head.test/jobs/1?task=1", files: { "result.json": Buffer.from('{"primes":25}').toString("base64") }, missing: {},
    }]);
    expect(pool.tasks()).toEqual([{ state: "done", result: '{"result.json":"{\\"primes\\":25}"}' }]);
    expect((await views(c))[0]).toMatchObject({ contactAt: Date.now(), errors: {}, runs: { waiting: 0, running: 0, ended: 0 } });
    later(20 * MINUTE);
    await look(c);
    expect(pool.asked("report")).toHaveLength(1);
    expect(pool.asked("renew")).toHaveLength(1);
    expect(pool.asked("runs")).toEqual([]);
  });

  it("joins the job that has its key, whose files are fetched once, until that was left without runs for a day", async () => {
    const pool = await startSource();
    pool.add("sim", work());
    const c = head();
    await c.addMachine("m1");
    await add(c, pool.url);
    await look(c);
    const emit = vi.spyOn(c.slaim.policy, "emit");
    pool.add("sim", work({ command: "sh work.sh 2" }));
    later(MINUTE);
    await look(c);
    expect(pool.askedForFiles()).toHaveLength(1);
    expect(await jobs(c)).toMatchObject([{ id: 1, taskCounts: { queued: 2 } }]);
    expect(emit.mock.calls).toEqual([[{ type: "tasks_queued", jobId: 1, tasks: 1 }]]);

    // As long as one of its runs is not over, it stays open.
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    for (let hour = 0; hour < 25; hour++) {
      later(HOUR / 2);
      await look(c);
      later(HOUR / 2);
      await look(c);
    }
    expect((await jobs(c))[0]).toMatchObject({ state: "running", acceptsTasks: true });
    c.executor.finish(dir("2-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    await look(c);
    later(11 * MINUTE);
    await look(c);
    expect((await jobs(c))[0]).toMatchObject({ state: "succeeded", acceptsTasks: false });

    pool.add("sim", work());
    later(5 * MINUTE);
    await look(c);
    expect(await jobs(c)).toMatchObject([{ id: 2, name: "Simulations", source: "Pool", taskCounts: { queued: 1 } }, { id: 1 }]);
    expect(pool.askedForFiles()).toHaveLength(2);
  });

  it("goes back as failed, with what it wrote; another try is another run", async () => {
    const { pool, c } = await started({ results: ["result.json", "stderr", "sub/log.txt"] });
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 3, 5, { stderr: "going\nno such seed", "sub/log.txt": "" });
    await c.tick();
    await look(c);
    expect(pool.asked("report")).toMatchObject([{
      outcome: "failed", exitCode: 3, error: "no such seed",
      files: { stderr: Buffer.from("going\nno such seed").toString("base64"), "sub/log.txt": "" }, missing: { "result.json": "there is no such file" },
    }]);
    later(MINUTE);
    await look(c);
    expect(pool.runs()).toMatchObject([{ task: 1, state: "failed", error: "no such seed" }, { task: 1, state: "claimed" }]);
    expect(await jobs(c)).toMatchObject([{ id: 1, taskCounts: { failed: 1, queued: 1 } }]);
  });

  it("goes back as failed, though it never started, when it needs a file that its job does not have", async () => {
    const { pool, c } = await started({ inputs: { "work.sh": "work-{os}.sh" } });
    c.enqueue(1, "m1");
    await c.tick();
    await look(c);
    expect(pool.asked("report")).toMatchObject([{
      outcome: "failed", exitCode: null, error: "no input file work-linux.sh was uploaded for the job",
      startedAt: null, finishedAt: Date.now(), peakMemoryMb: null, machine: null, url: "http://head.test/jobs/1?task=1",
      missing: { "result.json": expect.stringContaining("it has not started") },
    }]);
  });

  it("goes back as cancelled, without files, when it is cancelled in slaim", async () => {
    const { pool, c } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.workers.get("m1")!.tasks.get(dir("1-0"))!.files.set("result.json", "half of it");
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await look(c);
    expect(pool.asked("report")).toMatchObject([{ outcome: "cancelled", exitCode: null, machine: "m1" }]);
    expect(pool.asked("report")[0].files).toEqual({});
    expect(pool.asked("report")[0].missing).toEqual({});
    expect(pool.tasks()).toMatchObject([{ state: "cancelled" }]);
    // The cancelled job takes no more: the next run gets a new one, with the files.
    pool.add("sim", work());
    later(MINUTE);
    await look(c);
    expect(await jobs(c)).toMatchObject([{ id: 2, state: "queued" }, { id: 1, state: "cancelled" }]);
    expect((await c.api("alice", "GET", "/api/jobs/2/inputs")).body).toEqual([{ path: "work.sh", size: PROGRAM.length }]);
  });

  it("is reported again when the answer to that got lost, and the source counts it once", async () => {
    const { pool, c } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    pool.instead = (call, res) => {
      if (call === "report") res.end = () => (res.destroy(), res);
    };
    await look(c);
    expect(pool.tasks()).toMatchObject([{ state: "done" }]);
    const [view] = await views(c);
    expect(view).toMatchObject({ errors: { report: expect.any(String) }, runs: { ended: 1 } });
    pool.instead = undefined;
    await look(c);
    expect(pool.asked("report")).toHaveLength(1);
    later(MINUTE);
    await look(c);
    expect(pool.asked("report")).toHaveLength(2);
    expect(pool.asked("report")[1]).toEqual(pool.asked("report")[0]);
    expect(pool.runs()).toMatchObject([{ state: "succeeded" }]);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { ended: 0 } });
  });

  it.each([200, 204, 409, 410])("is over when the source answers the report with %i, whatever else is in the answer", async (status) => {
    const { pool, c } = await started();
    pool.add("sim", work());
    pool.add("sim", work());
    later(MINUTE);
    await look(c);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    let reports = 0;
    pool.instead = (call, res) => {
      if (call !== "report") return false;
      res.writeHead(status);
      if (status === 204) res.end();
      // One has nothing, one is too large, and one never ends.
      else if (++reports === 1) res.end();
      else if (reports === 2) res.end(Buffer.alloc(5 * 1024 * 1024));
      else res.write("still thinking");
      return true;
    };
    await look(c);
    later(HOUR);
    await look(c);
    expect(pool.asked("report")).toHaveLength(3);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { ended: 0 } });
  });

  it.each(["remove", "gone"])("is not reported any more after the source does not want it (%s) while its files are read", async (end) => {
    const { pool, c, id } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    let read!: (file: Readable) => void;
    vi.spyOn(c.executor, "readFile").mockReturnValue(new Promise((done) => (read = done)));
    c.slaim.sources.look();
    if (end === "remove") await c.api("alice", "DELETE", `/api/sources/${id}`);
    else {
      pool.cancel(1);
      later(5 * MINUTE);
      c.slaim.sources.look();
      await vi.waitFor(async () => expect((await views(c))[0].runs.ended).toBe(0));
    }
    read(Readable.from([Buffer.from("1")]));
    await c.slaim.sources.settled();
    expect(pool.asked("report")).toEqual([]);
  });

  it("is not reported once the head stops while its files are read, and no other file is read", async () => {
    const { pool, c } = await started({ results: ["a", "b"] });
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    let read!: (file: null) => void;
    const reads = vi.spyOn(c.executor, "readFile").mockReturnValue(new Promise((done) => (read = done)));
    c.slaim.sources.look();
    const ended = stop(c);
    read(null);
    await ended;
    expect(reads).toHaveBeenCalledTimes(1);
    expect(pool.asked("report")).toEqual([]);
  });

  it("does not end another source's run when the answer to its report comes after its own source was removed", async () => {
    const { pool, c, id } = await started();
    await c.api("alice", "POST", "/api/tasks/1/cancel");
    let answer: ServerResponse | undefined;
    pool.instead = (call, res) => call === "report" && !!(answer = res);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(answer).toBeDefined());
    await c.api("alice", "DELETE", `/api/sources/${id}`);
    const other = await startSource();
    other.add("sim", work());
    await add(c, other.url);
    c.slaim.sources.look();
    await vi.waitFor(async () => expect((await views(c))[0].runs.waiting).toBe(1));
    answer!.end();
    await c.slaim.sources.settled();
    expect((await views(c))[0].runs).toEqual({ waiting: 1, running: 0, ended: 0 });
  });

  it("is not asked about when the connection breaks off its report after the source was removed", async () => {
    const { pool, c, id } = await started();
    await c.api("alice", "POST", "/api/tasks/1/cancel");
    let answer: ServerResponse | undefined;
    pool.instead = (call, res) => call === "report" && !!(answer = res);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(answer).toBeDefined());
    await c.api("alice", "DELETE", `/api/sources/${id}`);
    answer!.destroy();
    await c.slaim.sources.settled();
    expect(pool.calls.at(-1)!.call).toBe("report");
  });

  it("does not keep others from being reported when the source fails at one, whose error stands until it is told", async () => {
    const { pool, c } = await started();
    pool.add("sim", work());
    later(MINUTE);
    await look(c);
    const [first] = pool.runs();
    pool.instead = (call, res, body) => call === "report" && body.id === first!.id && !!res.writeHead(500).end(`no luck with ${TOKEN}`);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await look(c);
    expect(pool.runs()).toMatchObject([{ state: "claimed" }, { state: "cancelled" }]);
    expect((await views(c))[0]).toMatchObject({ errors: { report: `run ${first!.id}: it answered 500: no luck with [API key]` }, runs: { ended: 1 } });
    // The pauses grow: 1, 2, 4 minutes.
    for (let minute = 0; minute < 7; minute++) {
      later(MINUTE);
      await look(c);
    }
    expect(pool.asked("report").filter((r) => r.id === first!.id)).toHaveLength(4);
    pool.instead = undefined;
    await c.api("alice", "POST", "/api/sources/1/check");
    await look(c);
    expect(pool.runs()[0]).toMatchObject({ state: "cancelled" });
    expect((await views(c))[0].errors).toEqual({});
  });

  /** Six runs that are over and not reported yet, in the order in which slaim took them. */
  async function six() {
    const { pool, c } = await started();
    for (let i = 1; i < 6; i++) pool.add("sim", work());
    later(MINUTE);
    await look(c);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    return { pool, c, ids: pool.runs().map((r) => r.id) };
  }

  it("does not keep others from being reported either when the connection breaks at some, time after time", async () => {
    const { pool, c, ids } = await six();
    const broken = ids.slice(0, 4);
    pool.instead = (call, res, body) => call === "report" && broken.includes(body.id) && !!res.destroy();
    await look(c);
    const states = () => pool.runs().map((r) => r.state);
    expect(states()).toEqual([...Array(4).fill("claimed"), "cancelled", "cancelled"]);
    expect((await views(c))[0]).toMatchObject({ errors: { report: expect.stringMatching(/^run .+: ./) }, runs: { ended: 4 } });
    pool.instead = undefined;
    later(MINUTE);
    await look(c);
    expect(states()).toEqual(Array(6).fill("cancelled"));
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { ended: 0 } });
  });

  it.each([
    ["is away", (res: ServerResponse) => res.destroy()],
    ["does not take the token", (res: ServerResponse) => res.writeHead(401).end()],
  ])("waits with all others while the source %s, no longer after one that was reported meanwhile", async (_, answer) => {
    const { pool, c } = await six();
    const away = (_: string, res: ServerResponse) => !!answer(res);
    pool.instead = away;
    await look(c);
    expect(pool.asked("report")).toHaveLength(4);
    later(MINUTE);
    await look(c);
    expect(pool.asked("report")).toHaveLength(8);
    later(MINUTE);
    pool.instead = undefined;
    await look(c);
    expect(pool.asked("report")).toHaveLength(8);
    later(MINUTE);
    await look(c);
    expect(pool.runs().map((r) => r.state)).toEqual(Array(6).fill("cancelled"));

    pool.add("sim", work());
    later(5 * MINUTE);
    await look(c);
    await look(c);
    await c.api("alice", "POST", "/api/tasks/7/cancel");
    pool.instead = away;
    await look(c);
    pool.instead = undefined;
    later(MINUTE);
    await look(c);
    expect(pool.runs().at(-1)).toMatchObject({ state: "cancelled" });
  });

  it("survives a restart of the head: it is renewed at once, and reported", async () => {
    const { pool, c } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    await stop(c);
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    later(30 * MINUTE);
    const again = head({ dataDir: c.dataDir, executor: c.executor });
    await look(again);
    expect(pool.asked("renew")).toMatchObject([{ waiting: 0, running: 1 }]);
    await again.tick();
    await look(again);
    expect(pool.tasks()).toEqual([{ state: "done", result: '{"result.json":"1"}' }]);
    expect(await jobs(again)).toHaveLength(1);
  });

  it.each(["slaim was away", "the service was away", "the service was away, until somebody checked it"])("goes on when its lease was over, as %s: it is renewed before more is asked for", async (why) => {
    const { pool, c } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    pool.add("sim", work());
    let now = c;
    if (why === "slaim was away") {
      await stop(c);
      later(HOUR);
      now = head({ dataDir: c.dataDir, executor: c.executor });
    } else {
      pool.instead = (_, res) => !!res.writeHead(503).end();
      const minutes = async (n: number) => {
        for (let minute = 0; minute < n; minute++) {
          later(MINUTE);
          await look(now);
        }
      };
      await minutes(60);
      pool.instead = undefined;
      if (why === "the service was away") later(5 * MINUTE);
      else await now.api("alice", "POST", "/api/sources/1/check");
    }
    // When the example is asked for work, it gives out again what was not renewed in time.
    const before = pool.calls.length;
    const calls = () => pool.calls.slice(before).map((c) => c.call);
    await look(now);
    // After a start it reads the lists once.
    const first = ["jobs", "renew", ...(why === "slaim was away" ? ["runs"] : [])];
    expect(calls()).toEqual(first);
    await look(now);
    expect(calls()).toEqual([...first, "jobs", "claim"]);
    expect(pool.runs()).toMatchObject([{ task: 1, state: "claimed" }, { task: 2, state: "claimed" }]);
    expect((await views(now))[0]).toMatchObject({ errors: {}, runs: { waiting: 1, running: 1 } });
  });
});

describe("what slaim has, and what the source says that it has", () => {
  type Pool = Awaited<ReturnType<typeof startSource>>;
  const states = (pool: Pool) => pool.runs().map((r) => r.state);
  const taskStates = async (c: TestCluster, count: number) => Promise.all(Array.from({ length: count }, async (_, i) => (await task(c, i + 1)).state));
  /** As `started`, with so many runs in all. */
  async function startedWith(count: number) {
    const s = await started();
    for (let i = 1; i < count; i++) s.pool.add("sim", work());
    later(MINUTE);
    await look(s.c);
    expect((await views(s.c))[0].runs.waiting).toBe(count);
    return s;
  }
  /** Two jobs, with two runs and one, of which the first runs. */
  async function twoJobs() {
    const pool = await startSource({ sim: { name: "Simulations" }, other: { name: "Others" } });
    for (const job of ["sim", "sim", "other"]) pool.add(job, work({ inputs: {} }));
    const c = head();
    await c.addMachine("m1");
    await add(c, pool.url);
    await look(c);
    c.enqueue(1, "m1", 1);
    await c.tick();
    return { pool, c };
  }
  /** The source does what a call asks for, but its answer waits until the returned function is called. */
  function holdAnswer(pool: Pool, held: string): () => (() => void) | undefined {
    let arrive: (() => void) | undefined;
    pool.instead = (call, res) => {
      if (call !== held) return;
      const end = res.end.bind(res);
      res.end = ((text: string) => ((arrive = () => end(text)), res)) as never;
    };
    return () => arrive;
  }

  it("is compared by the number alone, for each job, and nothing else is asked while that is right", async () => {
    const { pool, c } = await twoJobs();
    expect(pool.asked("claim")).toEqual([{ job: "sim", max: 100, leaseSeconds: 2700 }, { job: "other", max: 100, leaseSeconds: 2700 }]);
    expect(await jobs(c)).toMatchObject([{ name: "Others", taskCounts: { queued: 1 } }, { name: "Simulations", taskCounts: { queued: 1, running: 1 } }]);
    for (let i = 0; i < 3; i++) {
      later(5 * MINUTE);
      await look(c);
    }
    const renewed = [{ job: "sim", leaseSeconds: 2700, waiting: 1, running: 1 }, { job: "other", leaseSeconds: 2700, waiting: 1, running: 0 }];
    expect(pool.asked("renew")).toEqual([...renewed, ...renewed, ...renewed]);
    expect(pool.asked("runs")).toEqual([]);
  });

  it("is less by a run that the source has cancelled: that one ends here, and nothing is reported", async () => {
    const { pool, c } = await startedWith(4);
    c.enqueue(1, "m1", 2);
    await c.tick();
    const emit = vi.spyOn(c.slaim.policy, "emit");
    pool.cancel(1);
    pool.cancel(3);
    later(5 * MINUTE);
    await look(c);
    await c.tick();
    expect(await taskStates(c, 4)).toEqual(["cancelled", "running", "cancelled", "queued"]);
    expect(c.executor.workers.get("m1")!.killed).toEqual([dir("1-0")]);
    expect(emit.mock.calls.map(([e]) => e)).toEqual(["m1", null].map((machine) => ({ type: "tasks_finished", jobId: 1, machine, succeeded: 0, failed: 0, cancelled: 1 })));
    later(HOUR);
    await look(c);
    expect(pool.asked("report")).toEqual([]);
    expect(pool.asked("runs")).toEqual([{ job: "sim" }]);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 1, running: 1, ended: 0 } });
  });

  it.each(["asks for work", "renews"])("ends with the job that the source has cancelled, as soon as slaim %s, and nothing is reported; another job goes on", async (when) => {
    const { pool, c } = await twoJobs();
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    // So this run's end cannot be told yet.
    c.executor.workers.get("m1")!.reachable = false;
    await look(c);
    if (when === "renews") await c.api("alice", "PUT", "/api/sources/1", { paused: true });
    expect((await views(c))[0].runs).toEqual({ waiting: 2, running: 0, ended: 1 });
    pool.cancelJob("sim");
    later(when === "renews" ? 5 * MINUTE : MINUTE);
    await look(c);
    expect(pool.asked("renew").map((r) => r.job)).toEqual(when === "renews" ? ["other"] : []);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 1, running: 0, ended: 0 } });
    expect(await taskStates(c, 3)).toEqual(["succeeded", "cancelled", "queued"]);
    c.executor.workers.get("m1")!.reachable = true;
    later(HOUR);
    await look(c);
    expect(pool.asked("report")).toEqual([]);
    expect(pool.asked("runs")).toEqual([]);
  });

  it("goes on with a job that the source names no more", async () => {
    const { pool, c } = await started();
    pool.instead = (call, res) => call === "jobs" && !!res.end('{"jobs":[]}');
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("renew")).toMatchObject([{ job: "sim", waiting: 1 }]);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 1 } });
  });

  it.each(["had nothing of the job before", "has another run of the job"])("is more by the runs of a claim whose answer got lost: slaim, which %s, reports them as lost, and the work comes again", async (which) => {
    const { pool, c } = await started();
    if (which !== "has another run of the job") {
      await c.api("alice", "POST", "/api/tasks/1/cancel");
      await look(c);
    }
    const before = pool.asked("report").length;
    pool.add("sim", work({ command: "sh work.sh 2" }));
    pool.instead = (call, res) => {
      if (call === "claim") res.end = () => (res.destroy(), res);
    };
    later(MINUTE);
    await look(c);
    const lost = pool.runs()[1]!;
    expect(lost).toMatchObject({ task: 2, state: "claimed" });
    expect((await views(c))[0].errors).toEqual({ claim: expect.stringMatching(/^job sim: ./) });

    // The source must have taken that before anything else is claimed.
    pool.instead = (call, res) => call === "report" && !!res.writeHead(500).end("not now");
    await look(c);
    expect((await views(c))[0].errors).toEqual({ claim: expect.any(String), renew: "job sim: it answered 500: not now" });
    pool.instead = undefined;
    await look(c);
    expect(pool.asked("claim")).toHaveLength(2);
    later(MINUTE);
    await look(c);
    expect(pool.asked("report").slice(before)).toEqual([{ id: lost.id, outcome: "lost" }, { id: lost.id, outcome: "lost" }]);
    expect(pool.runs()[1]).toMatchObject({ state: "lost" });

    await look(c);
    expect(pool.runs()[2]).toMatchObject({ task: 2, state: "claimed" });
    expect(await task(c, 2)).toMatchObject({ state: "queued", command: "sh work.sh 2" });
    expect((await views(c))[0].errors).toEqual({});
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("runs")).toHaveLength(2);
  });

  it("is more by the runs whose files were still to come when the head stopped: they are reported as lost", async () => {
    const pool = await startSource({ sim: {}, files: { files: { "work.sh": program } } });
    pool.add("sim", work({ inputs: {} }));
    const c = head();
    await add(c, pool.url);
    await look(c);
    pool.add("files", work());
    pool.add("sim", work({ inputs: {} }));
    // The job has one run that is stored, and one that is not.
    let fetching = false;
    pool.instead = (call) => call.startsWith("artifacts") && (fetching = true);
    later(MINUTE);
    c.slaim.sources.look();
    await vi.waitFor(async () => expect([fetching, (await views(c))[0].runs.waiting]).toEqual([true, 3]));
    pool.db.exec("UPDATE task SET job = 'sim' WHERE job = 'files'");
    await stop(c);
    pool.instead = undefined;
    const again = head({ dataDir: c.dataDir, executor: c.executor });
    await look(again);
    const lost = pool.runs().find((r) => r.task === 2)!;
    expect(pool.asked("report")).toEqual([{ id: lost.id, outcome: "lost" }]);
    expect(lost.state).toBe("lost");
    expect((await views(again))[0]).toMatchObject({ errors: {}, runs: { waiting: 2 } });
  });

  it("is read once after a start, as equal numbers do not show that one run was cancelled and another one never came", async () => {
    const { pool, c } = await started();
    await stop(c);
    pool.add("sim", work());
    pool.cancel(1);
    pool.db.exec("UPDATE task SET state = 'running' WHERE id = 2");
    pool.db.exec("INSERT INTO run (id, task, state) VALUES ('never came', 2, 'claimed')");
    const again = head({ dataDir: c.dataDir, executor: c.executor });
    await look(again);
    expect(await taskStates(again, 1)).toEqual(["cancelled"]);
    expect(pool.asked("report")).toEqual([{ id: "never came", outcome: "lost" }]);
    await look(again);
    expect((await views(again))[0]).toMatchObject({ errors: {}, runs: { waiting: 1 } });
    later(5 * MINUTE);
    await look(again);
    expect(pool.asked("runs")).toHaveLength(1);
  });

  it("is compared beside the renewals, which go on however long that takes, and nothing is claimed before it is over", async () => {
    const { pool, c } = await twoJobs();
    pool.cancel(2);
    const listed = holdAnswer(pool, "runs");
    later(5 * MINUTE);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(listed()).toBeDefined());
    pool.add("other", work({ inputs: {} }));
    const claims = pool.asked("claim").length;
    for (let i = 2; i <= 4; i++) {
      later(5 * MINUTE);
      const due = Date.now();
      c.slaim.sources.look();
      await vi.waitFor(async () => expect((await views(c))[0].contactAt).toBeGreaterThanOrEqual(due));
      expect(pool.asked("renew").map((r) => r.job)).toEqual(Array(i).fill(["sim", "other"]).flat());
    }
    // Also when no renewal is due.
    later(MINUTE);
    c.slaim.sources.look();
    expect([...(c.slaim.sources as unknown as { underWay: Map<string, unknown> }).underWay.keys()]).toEqual(["1/compare"]);
    expect([pool.asked("claim").length, pool.asked("runs").length]).toEqual([claims, 1]);
    pool.instead = undefined;
    listed()!();
    await c.slaim.sources.settled();
    expect(await taskStates(c, 3)).toEqual(["running", "cancelled", "queued"]);
    later(5 * MINUTE);
    await look(c);
    await look(c);
    expect(pool.asked("claim").length).toBeGreaterThan(claims);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 2, running: 1 } });
  });

  it.each(["removed", "given another token"])("is compared no more once the source was %s: that says nothing of what it has now", async (what) => {
    const { pool, c, id } = await started();
    pool.db.prepare("INSERT INTO run (id, task, state) VALUES ('never came', ?, 'claimed')").run(pool.add("sim", work()));
    pool.db.exec("UPDATE run SET id = 'another' WHERE id <> 'never came'");
    const listed = holdAnswer(pool, "runs");
    later(5 * MINUTE);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(listed()).toBeDefined());
    if (what === "removed") await c.api("alice", "DELETE", `/api/sources/${id}`);
    else c.slaim.store.updateSource({ ...c.slaim.store.getSource(id)!, token: "another-token-1" });
    listed()!();
    await c.slaim.sources.settled();
    expect(pool.asked("report")).toEqual([]);
    if (what !== "removed") expect((await views(c))[0].runs.waiting).toBe(1);
  });

  it("is renewed also if the source cannot say which jobs there are", async () => {
    const { pool, c } = await started();
    pool.instead = (call, res) => call === "jobs" && !!res.writeHead(500).end("too many");
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("renew")).toHaveLength(1);
    expect((await views(c))[0]).toMatchObject({ errors: { renew: "it answered 500: too many" }, runs: { waiting: 1 } });
    // Nor does that hide that the source has cancelled one.
    pool.cancel(1);
    later(5 * MINUTE);
    await look(c);
    expect((await views(c))[0]).toMatchObject({ errors: { renew: "it answered 500: too many" }, runs: { waiting: 0 } });
  });

  it("is more by a run that the source still names after slaim told its end: it is lost, or it would be renewed for ever", async () => {
    const { pool, c } = await startedWith(2);
    pool.instead = (call, res) => call === "report" && !!res.end();
    await c.api("alice", "POST", "/api/tasks/1/cancel");
    await look(c);
    pool.instead = undefined;
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("report")).toMatchObject([{ outcome: "cancelled" }, { id: pool.runs()[0]!.id, outcome: "lost" }]);
    expect(states(pool)).toEqual(["lost", "claimed"]);
  });

  it("may differ by what the source is being told, whether it knows of that yet or not: no list is read, and nothing ends", async () => {
    const { pool, c } = await startedWith(4);
    for (const id of [1, 2]) await c.api("alice", "POST", `/api/tasks/${id}/cancel`);
    const answers: (() => void)[] = [];
    pool.instead = (call, res) => {
      if (call !== "report") return;
      // The source has taken the one that comes first. The other it has not looked at.
      if (answers.push(() => res.end()) === 2) return true;
      const end = res.end.bind(res);
      answers[0] = () => void end();
      res.end = (() => res) as never;
    };
    c.slaim.sources.look();
    await vi.waitFor(() => expect([answers.length, states(pool).sort()]).toEqual([2, ["cancelled", "claimed", "claimed", "claimed"]]));
    later(5 * MINUTE);
    const due = Date.now();
    c.slaim.sources.look();
    await vi.waitFor(async () => expect((await views(c))[0].contactAt).toBeGreaterThanOrEqual(due));
    expect(pool.asked("renew")).toEqual([{ job: "sim", leaseSeconds: 2700, waiting: 2, running: 2 }]);
    answers.forEach((answer) => answer());
    await c.slaim.sources.settled();
    expect(pool.asked("runs")).toEqual([]);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 2, running: 0, ended: 0 } });
    // The source has one more than slaim now, as it was not told of the second one. That is for the next renewal.
    pool.instead = undefined;
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("report").slice(2)).toEqual([{ id: pool.runs().find((r) => r.state === "lost")!.id, outcome: "lost" }]);
    expect((await views(c))[0].runs.waiting).toBe(2);
  });

  it("may be less by a refused run of which the source has not been told yet", async () => {
    const { pool, c } = await started();
    pool.add("sim", work({ command: "" }));
    later(MINUTE);
    pool.instead = (call, res) => call === "report" && !!res.writeHead(500).end();
    await look(c);
    await look(c);
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("renew")).toMatchObject([{ waiting: 1, running: 0 }]);
    expect(pool.asked("runs")).toEqual([]);
    expect(pool.asked("report").map((r) => r.outcome)).not.toContain("lost");
    expect((await views(c))[0].runs).toEqual({ waiting: 1, running: 0, ended: 1 });
  });

  it("is not compared while a claim is under way, nor is anything claimed during a renewal", async () => {
    const { pool, c } = await started();
    pool.add("sim", work());
    // The source has given the run, but slaim does not know of it before a renewal is due.
    const claimed = holdAnswer(pool, "claim");
    later(MINUTE);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(claimed()).toBeDefined());
    later(5 * MINUTE);
    c.slaim.sources.look();
    expect((await views(c))[0].runs.waiting).toBe(1);
    expect(pool.asked("renew")).toEqual([]);
    claimed()!();
    await c.slaim.sources.settled();

    pool.add("sim", work());
    const renewed = holdAnswer(pool, "renew");
    c.slaim.sources.look();
    await vi.waitFor(() => expect(renewed()).toBeDefined());
    later(MINUTE);
    c.slaim.sources.look();
    expect((await views(c))[0].runs.waiting).toBe(2);
    expect(pool.asked("claim")).toHaveLength(2);
    renewed()!();
    await c.slaim.sources.settled();
    expect(pool.asked("renew")).toMatchObject([{ waiting: 2, running: 0 }]);
    await look(c);
    expect(pool.asked("runs")).toEqual([]);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 3 } });
  });

  it("is named on as many pages as it takes, and slaim does nothing before it has them all", async () => {
    const { pool, c, id } = await started();
    const ids = Array.from({ length: 2500 }, (_, i) => `run ${String(i).padStart(4, "0")}`);
    c.slaim.store.addSourceRuns(id, 1, ids.map((runId) => ({ runId, results: [], task: newJob(1).tasks[0]! })));
    pool.db.exec("BEGIN");
    for (const run of ids) pool.db.prepare("INSERT INTO run (id, task, state) VALUES (?, ?, 'claimed')").run(run, pool.add("sim", work()));
    pool.db.exec("UPDATE task SET state = 'running'; COMMIT");
    // The first of them, and the last.
    pool.cancel(2);
    pool.cancel(2501);
    pool.instead = (_, res) => pool.calls.at(-1)!.url.includes("1999") && !!res.writeHead(500).end();
    later(5 * MINUTE);
    await look(c);
    expect((await views(c))[0]).toMatchObject({ errors: { renew: "job sim: it answered 500" }, runs: { waiting: 2501 } });
    pool.instead = undefined;
    later(MINUTE);
    await look(c);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 2499 } });
    expect(await Promise.all([1, 2, 3, 2500, 2501].map(async (n) => (await task(c, n)).state))).toEqual(["queued", "cancelled", "queued", "queued", "cancelled"]);
    const pages = ["/jobs/sim/runs", "/jobs/sim/runs?after=run%200999", "/jobs/sim/runs?after=run%201999"];
    expect(pool.calls.filter((c) => c.call === "runs").map((c) => c.url)).toEqual([...pages, ...pages]);
    expect(pool.asked("report")).toEqual([]);
  });

  it("is not believed of a list without an end", async () => {
    const { pool, c } = await started();
    pool.cancel(1);
    pool.instead = (call, res) => call === "runs" && !!res.end('{"runs":[{"id":"x"}],"next":"x"}');
    later(5 * MINUTE);
    await look(c);
    expect((await views(c))[0]).toMatchObject({ errors: { renew: "job sim: the list of its runs does not come to an end" }, runs: { waiting: 1 } });
    expect(pool.asked("report")).toEqual([]);
  });

  it("goes by names with anything in them, which stand in the address as one encoded part each", async () => {
    const job = "2027/night ü?&#%2F+";
    const ids = ["a/b", "../claim", "q?after=1#x", "100%25 é"];
    const pool = await startSource({ [job]: {} });
    for (const _ of ids) pool.add(job, work({ inputs: {} }));
    // The example names its runs itself. Here they get other names before slaim hears of them.
    pool.instead = (call, res) => {
      if (call !== "claim") return;
      const end = res.end.bind(res);
      res.end = ((text: string) => {
        const { runs } = JSON.parse(text);
        runs.forEach((run: { id: string }, i: number) => {
          pool.db.prepare("UPDATE run SET id = ? WHERE id = ?").run(ids[i]!, run.id);
          run.id = ids[i]!;
        });
        return end(JSON.stringify({ runs }));
      }) as never;
    };
    const c = head();
    await add(c, pool.url);
    await look(c);
    pool.instead = undefined;
    const path = `/jobs/${encodeURIComponent(job)}`;
    expect(pool.calls.at(-1)!.url).toBe(`${path}/claim`);
    expect((await views(c))[0].runs.waiting).toBe(4);
    for (const id of [2, 3, 4]) await c.api("alice", "POST", `/api/tasks/${id}/cancel`);
    await look(c);
    expect(pool.calls.slice(-3).map((c) => c.url).sort()).toEqual(ids.slice(1).map((id) => `/runs/${encodeURIComponent(id)}/report`).sort());
    expect(states(pool)).toEqual(["claimed", "cancelled", "cancelled", "cancelled"]);
    pool.cancel(1);
    later(5 * MINUTE);
    await look(c);
    expect(pool.calls.slice(-2).map((c) => c.url)).toEqual([`${path}/renew`, `${path}/runs`]);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 0, running: 0, ended: 0 } });
  });

  it("is kept for the other jobs when one cannot be renewed, whatever the status: none says that a run is over", async () => {
    const { pool, c } = await twoJobs();
    pool.instead = (call, res, body) => call === "renew" && body.job === "sim" && !!res.writeHead(404).end("no luck");
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("renew").map((r) => r.job)).toEqual(["sim", "other"]);
    expect((await views(c))[0]).toMatchObject({ errors: { renew: "job sim: it answered 404: no luck" }, runs: { waiting: 2, running: 1 } });
    pool.instead = undefined;
    later(MINUTE);
    await look(c);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 2, running: 1 } });
  });

  it("goes on after the upgrade from the API of four calls, by the same names", async () => {
    const pool = await startSource();
    const c = head();
    await c.addMachine("m1");
    // What an earlier version left in the database, which is the same now.
    const { store } = c.slaim;
    const id = store.addSource({ name: "Pool", user: "alice", url: pool.url, token: TOKEN });
    const jobId = store.createJob(newJob(0, { acceptsTasks: true }));
    store.addSourceJob(id, "sim", jobId);
    store.addSourceFiles(jobId, { "work.sh": program });
    const names = ["ends", "waits", "cancelled", "refused"];
    store.addSourceRuns(id, jobId, names.slice(0, 3).map((runId) => ({ runId, results: ["result.json"], task: newJob(1).tasks[0]! })));
    store.addRefusedRun(id, "refused", "it is not as it should be");
    for (const name of names) pool.db.prepare("INSERT INTO run (id, task, state) VALUES (?, ?, 'claimed')").run(name, pool.add("sim", work()));
    pool.db.exec("UPDATE task SET state = 'running'");
    startOn(store, store.getTask(1)!, "m1");
    store.finishTask(1, 0);
    c.executor.workers.get("m1")!.reachable = false;
    pool.cancel(3);

    await look(c);
    expect(pool.calls.map((c) => c.url)).toEqual(expect.arrayContaining(["/jobs", "/jobs/sim/renew", "/runs/refused/report"]));
    later(5 * MINUTE);
    await look(c);
    expect(await taskStates(c, 3)).toEqual(["succeeded", "queued", "cancelled"]);
    c.executor.workers.get("m1")!.reachable = true;
    later(HOUR);
    await look(c);
    expect(pool.runs()).toMatchObject([{ id: "ends", state: "succeeded" }, { id: "waits", state: "claimed" }, { id: "cancelled", state: "cancelled" }, { id: "refused", state: "refused" }]);
    expect(pool.asked("report").map((r) => r.outcome).sort()).toEqual(["refused", "succeeded"]);
  });
});

describe("a service that still speaks the API of four calls", () => {
  it.each([404, 405])("is told from others, in plain words (%i), and the runs that slaim has of it go on", async (status) => {
    const { pool, c } = await started();
    pool.instead = (call, res) => !["/claim", "/renew", "/report"].includes(`/${call}`) && !!res.writeHead(status).end('{"error":"no such call"}');
    const error = "it does not know the call GET /jobs. Either the service still speaks the old API, which Slaim had before version 0.2, and must be changed to the new one, "
      + `or the address is wrong: it answered ${status}: {"error":"no such call"}`;
    const added = await c.api("alice", "POST", "/api/sources", { name: "Pool", url: pool.url, token: TOKEN });
    expect([added.status, added.body.error]).toEqual([400, `the service at ${pool.url} does not work as a task source: ${error}`]);
    later(5 * MINUTE);
    await look(c);
    expect((await views(c))[0]).toMatchObject({ errors: { renew: error }, runs: { waiting: 1 } });
    pool.instead = undefined;
    later(MINUTE);
    await look(c);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { waiting: 1 } });
  });
});

describe("the files of a report", () => {
  it("wait for a machine that cannot be reached, for an hour, while the run is renewed", async () => {
    const { pool, c } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    const m1 = c.executor.workers.get("m1")!;
    m1.reachable = false;
    for (let minute = 0; minute < 55; minute++) {
      await look(c);
      later(MINUTE);
    }
    expect(pool.asked("report")).toEqual([]);
    expect(pool.asked("renew").length).toBeGreaterThanOrEqual(3);
    expect((await views(c))[0]).toMatchObject({ errors: {}, runs: { ended: 1 } });
    later(20 * MINUTE);
    await look(c);
    expect(pool.asked("report")).toMatchObject([{ outcome: "succeeded", files: {}, missing: { "result.json": "the machine m1 could not be reached" } }]);
    // To the example, a task without its results is not done.
    expect(pool.tasks()).toEqual([{ state: "open", result: null }]);
    expect(pool.runs()).toMatchObject([{ state: "succeeded", error: "result.json: the machine m1 could not be reached" }]);
  });

  it.each([0, 2 * HOUR])("come once the machine is back, though the run ended %d ms before", async (ms) => {
    const { pool, c } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    later(ms);
    c.executor.workers.get("m1")!.reachable = false;
    await look(c);
    c.executor.workers.get("m1")!.reachable = true;
    later(MINUTE);
    await look(c);
    expect(pool.tasks()).toMatchObject([{ state: "done", result: '{"result.json":"1"}' }]);
  });

  it("are 4 MB at most, all together, and those that do not fit are named", async () => {
    const { pool, c } = await started({ results: ["a", "b", "c"] });
    c.enqueue(1, "m1");
    await c.tick();
    const mb = 1024 * 1024;
    c.executor.finish(dir("1-0"), 0, 100, { a: "x".repeat(3 * mb), b: "x".repeat(mb + 1), c: "x".repeat(mb) });
    await c.tick();
    await look(c);
    const [report] = pool.asked("report");
    expect(Object.keys(report.files)).toEqual(["a", "c"]);
    expect(report.missing).toEqual({ b: "too large: the files in a report have 4 MB at most, all together" });
    expect(JSON.stringify(report).length).toBeLessThan(6 * mb);
  });

  it("are named as missing when their machine was removed", async () => {
    const { pool, c } = await started();
    c.enqueue(1, "m1");
    await c.tick();
    c.executor.finish(dir("1-0"), 0, 100, { "result.json": "1" });
    await c.tick();
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(200);
    await look(c);
    expect(pool.asked("report")[0].missing).toEqual({ "result.json": "the task has no files: it has not started, or its machine was removed" });
  });
});

describe("collecting reports across partitions", () => {
  async function setup() {
    const pool = await startSource();
    const c = head();
    const { store, policy } = c.slaim;
    for (const name of ["a", "b", "other"]) await c.addMachine(name);
    const id = store.addSource({ name: "Pool", user: "alice", url: pool.url, token: TOKEN });
    store.updateSource({ id, token: TOKEN, paused: true, name: "Pool" });
    const jobId = store.createJob(newJob(0, { acceptsTasks: true }));
    store.addSourceJob(id, "sim", jobId);
    const denied = new Set<string>();
    const revoked = new Set<string>();
    pool.instead = (call, res) => {
      const runs = store.openSourceRuns(id).filter((r) => !revoked.has(r.runId)).map((r) => ({ id: r.runId }));
      res.end(JSON.stringify({ jobs: { jobs: [] }, renew: { taken: runs.length }, runs: { runs, next: null } }[call]));
      return true;
    };
    const sources = new Sources({
      store, policy, executor: c.executor, dataDir: c.dataDir, publicUrl: "https://head.test", anywhere: true, killsWaiting: () => {},
      target: ({ name }) => {
        if (denied.has(name)) throw new Error("transfer verification failed");
        const cluster = name === "other" ? "second" : "first";
        return {
          host: "login", user: "ada", port: null, workDir: "slaim",
          slurm: { partition: name, setup: null, account: null, sbatchArgs: null },
          transfer: { cluster, owner: "alice", host: cluster, port: null, limit: 1 },
        };
      },
    });
    endings.push(() => sources.stop());
    let count = 0;
    const finish = (machine: string, results = ["result.json"]) => {
      const runId = String(++count);
      store.addSourceRuns(id, jobId, [{ runId, results, task: newJob(1).tasks[0]! }]);
      startOn(store, store.getTask(count)!, machine);
      store.finishTask(count, 0);
    };
    const read = vi.spyOn(c.executor, "readResults").mockImplementation(async (_, files) => files.map((f) => Buffer.from(f.runDir)));
    const flush = async () => { sources.look(); await sources.settled(); };
    return { pool, sources, store, finish, flush, read, denied, revoked };
  }

  it("maps 100 results to their attempts in two commands, flushes one immediately and acknowledges each once", async () => {
    const { pool, finish, flush, read } = await setup();
    for (let i = 0; i < 100; i++) finish(i % 2 ? "a" : "b");
    await flush();
    expect(read.mock.calls.map(([, files]) => files.length)).toEqual([64, 36]);
    finish("a");
    await flush();
    await flush();
    expect(read.mock.calls.at(-1)![1]).toHaveLength(1);
    const reports = pool.asked("report");
    expect(new Set(reports.map((r) => r.id)).size).toBe(101);
    expect(reports).toHaveLength(101);
    for (const r of reports) expect(Buffer.from(r.files["result.json"], "base64").toString()).toEqual(dir(`${r.id}-0`));
  });

  it("reports completed neighbors of an interrupted attempt and retries only that run", async () => {
    const { pool, finish, flush, read } = await setup();
    finish("a", ["a", "b", "c"]);
    finish("b");
    finish("a");
    read.mockResolvedValueOnce([Buffer.from("ok"), "missing", "large", "retry"]);
    await flush();
    expect(pool.asked("report").map((r) => r.id).sort()).toEqual(["1", "3"]);
    expect(pool.asked("report").find((r) => r.id === "1")).toMatchObject({
      files: { a: "b2s=" }, missing: { b: "there is no such file", c: expect.stringContaining("too large") },
    });
    later(MINUTE);
    await flush();
    expect(read.mock.calls.at(-1)![1]).toEqual([{ runDir: dir("2-0"), name: "result.json" }]);
    expect(pool.asked("report").map((r) => r.id).sort()).toEqual(["1", "2", "3"]);
  });

  it("waits an hour from the first read that failed, however long the results have waited", async () => {
    const { pool, finish, flush, read } = await setup();
    for (let i = 0; i < 100; i++) finish("a");
    later(2 * HOUR);
    for (let i = 0; i < 4; i++) read.mockRejectedValueOnce(new Error("connection lost"));
    await flush();
    later(50 * MINUTE);
    await flush();
    expect(read).toHaveBeenCalledTimes(4);
    expect(pool.asked("report")).toEqual([]);
    later(5 * MINUTE);
    await flush();
    const reports = pool.asked("report");
    expect(reports).toHaveLength(100);
    for (const r of reports) expect(r).toMatchObject({ files: { "result.json": expect.any(String) }, missing: {} });
  });

  it("gives the hour anew after a read that succeeded, but no longer than that", async () => {
    const { pool, finish, flush, read } = await setup();
    finish("a");
    read.mockRejectedValueOnce(new Error("connection lost"));
    await flush();
    later(MINUTE);
    const answer = pool.instead!;
    const failing: typeof answer = (call, res, body) => call === "report" ? (res.writeHead(500).end(), true) : answer(call, res, body);
    pool.instead = failing;
    await flush();
    expect(pool.asked("report")).toMatchObject([{ missing: {} }]);
    pool.instead = answer;
    read.mockRejectedValue(new Error("connection lost"));
    later(2 * HOUR);
    await flush();
    expect(pool.asked("report")).toHaveLength(1);
    // Nor does it begin once more if the source fails at the report without them.
    const without = { files: {}, missing: { "result.json": "the machine a could not be reached" } };
    pool.instead = failing;
    later(HOUR);
    await flush();
    pool.instead = answer;
    later(15 * MINUTE);
    await flush();
    expect(pool.asked("report").slice(1)).toMatchObject([without, without]);
  });

  it("keeps renewing while a batch hangs, lets a later healthy endpoint pass and drops revoked or reassigned results", async () => {
    const { pool, sources, finish, read, revoked, store } = await setup();
    let resolve!: (files: Buffer[]) => void;
    read.mockReturnValueOnce(new Promise((done) => (resolve = done)));
    for (let i = 0; i < 6; i++) finish("a");
    sources.look();
    await vi.waitFor(() => expect(pool.asked("renew")).toHaveLength(1));
    // Its answer is there too, or the next look would begin none.
    const renewal = (sources as unknown as { underWay: Map<string, unknown> }).underWay;
    await vi.waitFor(() => expect([...renewal.keys()].some((key) => key.endsWith("/renew"))).toBe(false));
    finish("other");
    revoked.add("1");
    later(5 * MINUTE);
    sources.look();
    await vi.waitFor(() => expect(pool.asked("report")).toMatchObject([{ id: "7" }]));
    await vi.waitFor(() => expect(store.isOpenSourceRun(1)).toBe(false));
    expect(pool.asked("renew")).toHaveLength(2);
    const get = store.getTask.bind(store);
    vi.spyOn(store, "getTask").mockImplementation((id) => id === 2 ? { ...get(2)!, attempt: 1 } : get(id));
    resolve(Array(6).fill(Buffer.from("old")));
    await sources.settled();
    expect(pool.asked("report").map((r) => r.id).sort()).toEqual(["3", "4", "5", "6", "7"]);
  });

  it("isolates failed transfer authorization before collection and checks it again before reporting", async () => {
    const { pool, finish, flush, read, denied } = await setup();
    denied.add("b");
    finish("b");
    finish("a");
    finish("other");
    read.mockImplementationOnce(async () => { denied.add("a"); return [Buffer.from("discard")]; });
    await flush();
    await flush();
    expect(pool.asked("report")).toMatchObject([{ id: "3" }]);
    expect(read).toHaveBeenCalledTimes(2);
    denied.delete("a");
    later(MINUTE);
    await flush();
    expect(pool.asked("report")).toMatchObject([{ id: "3" }, { id: "2" }]);
    later(HOUR);
    await flush();
    expect(pool.asked("report").at(-1)).toMatchObject({ id: "1", files: {}, missing: { "result.json": "the machine b could not be reached" } });
  });
});

describe("what slaim does not take", () => {
  /** What the source is told of its first run. */
  const refusalOf = async (jobs: Record<string, object>, offered: object) => refusalFrom(await startSource(jobs), offered);
  const refusalFrom = async (pool: Awaited<ReturnType<typeof startSource>>, offered: object) => {
    pool.add("sim", offered as ReturnType<typeof work>);
    const c = head();
    await add(c, pool.url);
    await look(c);
    later(5000);
    await look(c);
    expect(await jobsOf(c)).toEqual([]);
    expect(readdirSync(c.dataDir).includes("staging") ? readdirSync(join(c.dataDir, "staging")) : []).toEqual([]);
    const [report] = pool.asked("report");
    expect(report).toMatchObject({ id: pool.runs()[0]!.id, outcome: "refused", exitCode: null, machine: null, url: null, files: {}, missing: {} });
    return report.error as string;
  };
  const jobsOf = async (c: TestCluster) => (await jobs(c)).map((j: { id: number }) => j.id);

  it("refuses a run whose file has another checksum, or cannot be had, or is redirected to an address that is none", async () => {
    const other = sha256("something else");
    const needsOther = { sim: { files: { "work.sh": other } } };
    const wrong = await startSource(needsOther, { [other]: PROGRAM });
    expect(await refusalFrom(wrong, work())).toBe(`the file work.sh has the SHA-256 ${program}, not ${other}`);
    expect(wrong.askedForFiles()).toHaveLength(1);
    const without = await startSource(needsOther);
    expect(await refusalFrom(without, work())).toBe("the file work.sh could not be fetched: the answer was 404");
    expect(without.askedForFiles()).toHaveLength(3);
    const astray = await startSource();
    astray.instead = (call, res) => call.startsWith("artifacts") && !!res.writeHead(302, { location: "ftp://example.com/x" }).end();
    expect(await refusalFrom(astray, work())).toBe("the file work.sh could not be fetched: the address must begin with https://");
  });

  it("refuses a job that says where a file is, in place of its checksum alone", async () => {
    const pool = await startSource({ sim: { files: { "work.sh": { url: "https://example.com/work.sh", sha256: program } } } });
    expect(await refusalFrom(pool, work())).toMatch(/^the run's job: .*expected string, received object.*→ at files\["work\.sh"\]$/);
    expect(pool.askedForFiles()).toEqual([]);
  });

  it("refuses a run or a job that is not as it should be, by the rules of the API", async () => {
    const sim = { files: { "work.sh": program } };
    const memoryMb = 1000;
    for (const [over, where] of [
      [{ command: "" }, "command"], [{ env: { "MY-SEED": "1" } }, "env"], [{ env: { SEED: 1 } }, "env.SEED"], [{ estimateMinutes: 0 }, "estimateMinutes"],
      [{ resources: { cores: 1 } }, "resources.memoryMb"], [{ resources: { memoryMb } }, "resources.cores"], [{ resources: { cores: 0, memoryMb } }, "resources.cores"],
      [{ resources: { cores: 1, memoryMb: 0 } }, "resources.memoryMb"], [{ resources: { cores: 1, memoryMb, gpus: 0.5 } }, "resources.gpus"],
      [{ resources: { cores: 1, memoryMb, diskMb: -1 } }, "resources.diskMb"], [{ results: Array(101).fill("a") }, "results"], [{ results: null }, "results"],
    ] as const) expect(await refusalOf({ sim }, work(over)), JSON.stringify(over)).toContain(`→ at ${where}`);
    expect(await refusalOf({ sim }, work({ priority: 3 }))).toContain('Unrecognized key: "priority"');
    // Of many faults the first few are told.
    expect((await refusalOf({ sim }, work({ results: Array(99).fill("/") }))).match(/✖/g)).toHaveLength(5);
    for (const name of ["stdout", "STDERR", ".slaim/x", "a".repeat(256), "a/".repeat(500) + "a", "/a", "a//b"]) {
      expect(await refusalOf({ sim }, work({ inputs: { [name]: "work.sh" } })), name).toContain("not a name for an input file");
    }
    expect(await refusalOf({ sim }, work({ inputs: { A: "work.sh", a: "work.sh" } }))).toBe("the run has the inputs A and a: on macOS they are the same file");
    expect(await refusalOf({ sim }, work({ results: ["../../secret"] }))).toContain("not a plain relative path");
    expect(await refusalOf({ sim: { ...sim, constraints: { os: "windows" } } }, work())).toMatch(/^the run's job: .*constraints\.os/);
    for (const path of ["a".repeat(256), `${"a/".repeat(400)}a`]) {
      expect(await refusalOf({ sim: { files: { [path]: program } } }, work())).toContain("not a plain relative path of at most 255 bytes between slashes and 800 in all");
    }
    // To macOS, they are one file: é as one character, and as an e with an accent.
    expect(await refusalOf({ sim: { files: { "\u00e9/a": program, "e\u0301/a": program } } }, work())).toContain("on macOS they are the same file");
    for (const [about, where] of [
      [{ name: "a".repeat(201) }, "name"], [{ intent: "a".repeat(4001) }, "intent"], [{ files: { a: program.toUpperCase() } }, "files.a"],
    ] as const) expect(await refusalOf({ sim: about }, work()), where).toMatch(new RegExp(`^the run's job: .*→ at ${where}`));
    expect(await refusalOf({ sim: { files: { "../x": program } } }, work())).toContain("not a plain relative path");
    expect(await refusalOf({ sim: { files: { bin: program, "bin/x": program } } }, work())).toBe("the job has the files bin and bin/x: bin cannot be a file and a directory");
    expect(await refusalOf({ sim: { priority: 3 } }, work())).toBe('the run\'s job: ✖ Unrecognized key: "priority"');
  });

  it("takes a run and a job that are at the limits", async () => {
    const id = "あ".repeat(200);
    const pool = await startSource();
    const results = Array.from({ length: 100 }, (_, i) => `${i}.json`);
    const run = {
      id, command: ":", env: { _seed1: "" }, resources: { cores: 0.5, memoryMb: 0.5, gpus: 1, diskMb: 0 }, estimateMinutes: 0.1, results,
      inputs: { [`${"a".repeat(255)}/${"b".repeat(255)}/${"c".repeat(255)}/${"d".repeat(232)}`]: "work.sh" },
    };
    const about = { id: "ü".repeat(200), name: "a".repeat(200), intent: "a".repeat(4000), constraints: { os: "macos", arch: "arm64", labels: ["bigmem"] }, files: { "work.sh": program, [`${"é".repeat(127)}a/${"b".repeat(255)}/${"c".repeat(255)}/${"d".repeat(32)}`]: program } };
    pool.instead = (call, res) => (call === "claim" ? !!res.end(JSON.stringify({ runs: [run], hint: "not a field of an answer" })) : gives(about)(call, res));
    const c = head();
    await add(c, pool.url);
    await look(c);
    expect(await jobs(c)).toMatchObject([{ name: about.name, taskCounts: { queued: 1 } }]);
    expect(pool.askedForFiles()).toHaveLength(2);

    // Nor does anything else of a job need to be said, or more of a run than this. It may name its job, which Slaim knows.
    pool.instead = gives({ id: "bare" }, { id: "2", command: ":", resources: { cores: 1, memoryMb: 1 } }, { id: "3", job: "bare", command: ":", resources: { cores: 1, memoryMb: 1 } });
    later(MINUTE);
    await look(c);
    expect(await jobs(c)).toMatchObject([{ id: 2, name: "", taskCounts: { queued: 2 } }, { id: 1 }]);
    // A source whose jobs have no files is not asked for any.
    expect(pool.askedForFiles()).toHaveLength(2);
  });

  it("takes nothing of an answer that is wrong as a whole", async () => {
    const good = { id: "good", ...work() };
    const sim = { id: "sim", state: "open", waiting: 1 };
    for (const [call, answer, error] of [
      ["jobs", "", "the answer is not JSON"], ["jobs", {}, "→ at jobs"], ["jobs", { jobs: { sim } }, "→ at jobs"], ["jobs", { jobs: Array(500_000).fill({}) }, "expected array to have <=1000 items → at jobs"],
      ["jobs", { jobs: [sim, { ...sim, id: undefined }] }, "→ at jobs[1].id"], ["jobs", { jobs: [{ ...sim, state: "paused" }] }, "→ at jobs[0].state"], ["jobs", { jobs: [{ ...sim, waiting: undefined }] }, "→ at jobs[0].waiting"],
      ["claim", "", "the answer is not JSON"], ["claim", {}, "→ at runs"], ["claim", { runs: Array(101).fill(good) }, "expected array to have <=100 items → at runs"],
      ["claim", { runs: Array(500_000).fill({}) }, "expected array to have <=100 items → at runs"], ["claim", { runs: [good, {}] }, "→ at runs[1].id"],
      // These cannot stand in an address, or not for what they are.
      ...["", "r".repeat(201), ".", "..", "\ud800"].flatMap((id) => [["jobs", { jobs: [{ ...sim, id }] }, "→ at jobs[0].id"], ["claim", { runs: [good, { ...good, id }] }, "→ at runs[1].id"]] as const),
    ] as const) {
      const pool = await startSource();
      const c = head();
      await add(c, pool.url);
      const known = gives({ files: { "work.sh": program } }, good);
      pool.instead = (asked, res) => (asked === call ? !!res.end(answer && JSON.stringify(answer)) : known(asked, res));
      await look(c);
      expect((await views(c))[0].errors.claim, error).toContain(error);
      pool.instead = undefined;
      await look(c);
      // After a claim that went wrong, the source is asked what it gave.
      expect(pool.asked("runs")).toHaveLength(call === "claim" ? 1 : 0);
      expect(await jobs(c)).toEqual([]);
      expect(pool.asked("report")).toEqual([]);
    }
  });

  it("refuses uploads to a job of a source, whose files are what the source said", async () => {
    const { c } = await started();
    const { status, body } = await c.api("alice", "PUT", "/api/jobs/1/inputs/work.sh", "something else");
    expect([status, body.error]).toEqual([409, expect.stringContaining("come from a task source")]);
    expect(readFileSync(join(c.dataDir, "users/alice/jobs/1/inputs/work.sh"), "utf8")).toBe(PROGRAM);
  });

  it("refuses runs that need a changed file, and takes others of the job and of the same answer", async () => {
    const described = { files: { "work.sh": program } as Record<string, string> };
    const pool = await startSource({ sim: described }, { [program]: PROGRAM, [sha256("more")]: "more" });
    pool.add("sim", work());
    const c = head();
    await add(c, pool.url);
    await look(c);
    described.files = { "work.sh": sha256("new") };
    pool.add("sim", work({ command: "" })); // which is wrong by itself, too
    pool.add("sim", work());
    later(MINUTE);
    await look(c);
    later(5000);
    await look(c);
    expect(pool.asked("report")).toMatchObject([
      { outcome: "refused", error: expect.stringContaining("command") }, { outcome: "refused", error: expect.stringContaining("the file work.sh had another SHA-256 before") },
    ]);

    described.files = { "work.sh": program, "more.txt": sha256("more") };
    pool.add("sim", work({ command: "" }));
    pool.add("sim", work({ inputs: { m: "more.txt" } }));
    later(MINUTE);
    await look(c);
    expect(await jobs(c)).toMatchObject([{ id: 1, taskCounts: { queued: 3 } }]);
    expect((await c.api("alice", "GET", "/api/jobs/1/inputs")).body.map((f: { path: string }) => f.path)).toEqual(["more.txt", "work.sh"]);
  });

  it("takes no run twice, and does not ask on and on for those it knows", async () => {
    const run = { id: "same", ...work() };
    const pool = await startSource();
    pool.instead = (call, res, body) => gives({ files: { "work.sh": program } }, ...Array(body.max ?? 0).fill(run))(call, res);
    const c = head();
    await add(c, pool.url);
    await look(c);
    await look(c);
    expect(await jobs(c)).toMatchObject([{ id: 1, taskCounts: { queued: 1 } }]);
    expect((await views(c))[0].errors).toEqual({});
    const asked = pool.asked("claim").length;
    await look(c);
    expect(pool.asked("claim")).toHaveLength(asked);
  });

  it("does not empty a source all of whose runs are wrong", async () => {
    const pool = await startSource();
    for (let i = 0; i < 250; i++) pool.add("sim", work({ command: "" }));
    const c = head();
    await add(c, pool.url);
    for (let i = 0; i < 10; i++) {
      await look(c);
      later(2000);
    }
    expect(pool.runs()).toHaveLength(100);
  });
});

describe("how many runs slaim asks for", () => {
  const cluster = async (runs: Record<string, number>, over: object = { inputs: {} }, files = {}) => {
    const pool = await startSource(Object.fromEntries(Object.keys(runs).map((job) => [job, { files }])));
    for (const [job, n] of Object.entries(runs)) for (let i = 0; i < n; i++) pool.add(job, work(over));
    const c = head();
    await c.addMachine("m1");
    await add(c, pool.url);
    pool.calls.length = 0;
    return { pool, c };
  };
  /** Of which jobs it asked for runs, each time for a hundred. */
  const claims = (pool: { asked(call: string): any[] }) => pool.asked("claim").map((b) => (expect(b.max).toBe(100), b.job));
  /** Of each job how many tasks wait here, the most first: whose files come first is not certain, nor is the order of the jobs then. */
  const queued = (c: TestCluster) => [1, 2, 3, 4].flatMap((id) => c.slaim.store.getJobSummary(id)?.taskCounts.queued ?? []).sort((a, b) => b - a);

  it("is all that wait, of every job, however much waits here and whatever the machines hold", async () => {
    const { pool, c } = await cluster({ sim: 250, other: 100, last: 3 });
    await c.api("bob", "POST", "/api/jobs", job(300));
    await look(c);
    expect(claims(pool)).toEqual(["sim", "sim", "sim", "other", "last"]);
    expect(queued(c)).toEqual([300, 250, 100, 3]);
    await look(c);
    later(MINUTE - 1);
    await look(c);
    expect(pool.asked("jobs")).toHaveLength(1);
    pool.add("last", work({ inputs: {} }));
    later(1);
    await look(c);
    expect(claims(pool).slice(5)).toEqual(["last"]);
    expect(queued(c)).toEqual([300, 250, 100, 4]);
  });

  it("is not without end at a source that makes runs as they are wanted", async () => {
    const { pool, c } = await cluster({ sim: 0 });
    let made = 0;
    pool.instead = (call, res) => {
      if (call === "jobs") return !!res.end(JSON.stringify({ jobs: [{ id: "sim", state: "open", waiting: 150 }] }));
      if (call === "claim") return !!res.end(JSON.stringify({ runs: Array.from({ length: 100 }, () => ({ id: `r${made++}`, ...work({ inputs: {} }) })) }));
      return false;
    };
    await look(c);
    expect(queued(c)).toEqual([200]);
  });

  it("is none while a renewal is due, after which it goes on with the rest", async () => {
    const { pool, c } = await cluster({ sim: 450 });
    pool.instead = (call) => {
      if (call === "claim" && pool.asked("claim").length === 2) later(5 * MINUTE);
      return false;
    };
    await look(c);
    expect(queued(c)).toEqual([200]);
    await look(c);
    expect(pool.asked("renew")).toMatchObject([{ waiting: 200 }]);
    await look(c);
    expect(queued(c)).toEqual([450]);
    expect(pool.calls.map((x) => x.call)).toEqual(["jobs", "claim", "claim", "jobs", "renew", "jobs", "claim", "claim", "claim"]);
  });

  it("is no more of a job whose files are still being fetched, as they may be wrong", async () => {
    const { pool, c } = await cluster({ sim: 250, other: 1 }, {}, { "work.sh": program });
    let go!: () => void;
    const fetched = new Promise<void>((done) => (go = done));
    pool.instead = (call, res) => (call.startsWith("artifacts") ? !!fetched.then(() => res.end(PROGRAM)) : false);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(pool.askedForFiles()).toHaveLength(2));
    expect(claims(pool)).toEqual(["sim", "other"]);
    go();
    await c.slaim.sources.settled();
    expect(queued(c)).toEqual([100, 1]);
    later(10_000);
    await look(c);
    expect(claims(pool)).toEqual(["sim", "other", "sim", "sim"]);
    expect(queued(c)).toEqual([250, 1]);
    expect(pool.askedForFiles()).toHaveLength(2);
  });

  it.each([["paused", { paused: true }], ["given another token", { token: "another-token-1" }]])("is none once the source was %s, also if it is being asked for its jobs", async (_, change) => {
    const { pool, c } = await started();
    pool.add("sim", work());
    const claims = pool.asked("claim").length;
    let answer: (() => void) | undefined;
    pool.instead = (call, res) => {
      if (call !== "jobs") return;
      pool.instead = (call, res) => call === "jobs" && !!res.end('{"jobs":[]}');
      answer = () => res.end(JSON.stringify({ jobs: [{ id: "sim", state: "open", waiting: 1 }] }));
      return true;
    };
    later(MINUTE);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(answer).toBeDefined());
    expect((await c.api("alice", "PUT", "/api/sources/1", change)).status).toBe(200);
    answer!();
    await c.slaim.sources.settled();
    expect(pool.asked("claim")).toHaveLength(claims);
  });

  it("is taken no more if the source was given another token before the answer came: with that the run is not slaim's", async () => {
    const { pool, c } = await started();
    pool.add("sim", work());
    let answer: (() => void) | undefined;
    pool.instead = (call, res) => {
      if (call !== "claim") return;
      const end = res.end.bind(res);
      res.end = ((text: string) => ((answer = () => end(text)), res)) as never;
    };
    later(MINUTE);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(answer).toBeDefined());
    c.slaim.store.updateSource({ ...c.slaim.store.getSource(1)!, token: "another-token-1" });
    answer!();
    await c.slaim.sources.settled();
    expect((await views(c))[0].runs.waiting).toBe(1);
  });

  it("is none while the policy agent is off or fails, or the source is paused; what slaim has goes on", async () => {
    const { pool, c } = await cluster({ sim: 10 });
    const status = vi.spyOn(c.slaim.policy, "status", "get");
    const none = async () => {
      later(HOUR);
      await look(c);
      expect(claims(pool)).toEqual([]);
    };
    status.mockReturnValue({ enabled: false, failing: null });
    await none();
    status.mockReturnValue({ enabled: true, failing: {} as never });
    await none();
    status.mockReturnValue({ enabled: true, failing: null });
    expect((await c.api("alice", "PUT", "/api/sources/1", { paused: true })).body).toMatchObject({ paused: true });
    await none();
    await c.api("alice", "PUT", "/api/sources/1", { paused: false });
    later(10_000);
    await look(c);
    expect(claims(pool)).toEqual(["sim"]);
    await c.api("alice", "PUT", "/api/sources/1", { paused: true });
    await c.api("alice", "POST", "/api/tasks/1/cancel");
    later(HOUR);
    await look(c);
    expect(claims(pool)).toEqual(["sim"]);
    expect(pool.asked("renew").at(-1)).toMatchObject({ waiting: 9 });
    expect(pool.asked("report")).toMatchObject([{ outcome: "cancelled" }]);
  });

  it("is asked less and less often when the source has none, or does not answer", async () => {
    const pool = await startSource();
    const c = head();
    await add(c, pool.url);
    const minutes = async (n: number) => {
      const before = pool.asked("jobs").length;
      for (let i = 0; i < n * 4; i++) {
        await look(c);
        later(MINUTE / 4);
      }
      return pool.asked("jobs").length - before;
    };
    expect(await minutes(7)).toBe(3); // after 0, 1 and 3 minutes
    expect(await minutes(20)).toBe(4);
    pool.instead = (_, res) => !!res.writeHead(503).end("closed\nfor today");
    expect(await minutes(20)).toBe(4);
    const claim = "it answered 503: closed for today";
    expect((await views(c))[0].errors).toEqual({ claim });
    expect((await c.api("alice", "POST", "/api/sources/1/check")).body.errors).toEqual({ claim, renew: claim });
    pool.instead = undefined;
    pool.add("sim", work());
    expect((await c.api("alice", "POST", "/api/sources/1/check")).body.errors).toEqual({ claim });
    await look(c);
    expect(await jobs(c)).toHaveLength(1);
    expect((await views(c))[0].errors).toEqual({});
  });

  it("goes on by itself when the source is well again after somebody checked it in vain", async () => {
    const pool = await startSource();
    const c = head();
    await add(c, pool.url);
    await look(c);
    pool.instead = (_, res) => !!res.writeHead(503).end();
    await c.api("alice", "POST", "/api/sources/1/check");
    pool.instead = undefined;
    pool.add("sim", work());
    later(MINUTE);
    await look(c);
    await look(c);
    expect(await jobs(c)).toHaveLength(1);
    expect((await views(c))[0].errors).toEqual({});
  });
});

describe("a user's sources", () => {
  it("are added only if the service answers as it should", async () => {
    const pool = await startSource();
    const c = head();
    const refused = async (over: object) => {
      const { status, body } = await c.api("alice", "POST", "/api/sources", { name: "Pool", url: pool.url, token: TOKEN, ...over });
      expect(status).toBe(400);
      return body.error as string;
    };
    const bad = `the service at ${pool.url} does not work as a task source: `;
    expect(await refused({ token: "wrong-token-1" })).toBe(`${bad}it answered 401: {"error":"wrong token"}`);
    expect(await refused({ token: "short" })).toContain("a token has at least 8 characters");
    expect(await refused({ url: "pool" })).toBe("url: not a full address");
    expect(await refused({ url: `${pool.url}?a=1` })).toContain("must not have a");
    expect(await refused({ url: pool.url.replace("//", "//me:secret@") })).toBe("url: the address must not have a username or password in it");
    expect(await refused({ url: "http://127.0.0.1:1" })).toContain("ECONNREFUSED");
    pool.instead = (_, res) => !!res.end("<html>hello");
    expect(await refused({})).toBe(`${bad}the answer is not JSON: <html>hello`);
    pool.instead = (_, res) => !!res.end("{}");
    expect(await refused({})).toContain(`${bad}the answer is not as it should be: `);
    pool.instead = (_, res) => !!res.end(Buffer.alloc(5 * 1024 * 1024));
    expect(await refused({})).toBe(`${bad}the answer is larger than 4 MB`);
    expect(await views(c)).toEqual([]);
    expect((await c.api(null, "GET", "/api/sources")).status).toBe(401);
  });

  it("are theirs alone: nobody else sees or changes them, an admin neither", async () => {
    const { pool, c, id } = await started();
    const asked = pool.calls.length;
    for (const user of ["bob", "admin"]) {
      expect(await views(c, user)).toEqual([]);
      expect((await c.api(user, "PUT", `/api/sources/${id}`, { paused: true })).status).toBe(404);
      expect((await c.api(user, "POST", `/api/sources/${id}/check`)).status).toBe(404);
      expect((await c.api(user, "DELETE", `/api/sources/${id}`)).status).toBe(404);
    }
    expect(pool.calls).toHaveLength(asked);
    expect((await views(c))[0]).toMatchObject({ id, paused: false });
  });

  it("can be renamed and given another token, which is tried first; the address stays", async () => {
    const { pool, c, id } = await started();
    const put = (body: object) => c.api("alice", "PUT", `/api/sources/${id}`, body);
    expect((await put({ name: "Night runs" })).body).toMatchObject({ name: "Night runs", tokenHint: "****3456" });
    expect((await jobs(c))[0].source).toBe("Night runs");
    expect((await put({ token: "another-token" })).status).toBe(400);
    expect((await put({ url: "http://127.0.0.1:1" })).status).toBe(400);
    pool.instead = (_, res) => !!res.end('{"jobs":[]}');
    expect((await put({ token: "another-token" })).body).toMatchObject({ name: "Night runs", tokenHint: "****oken" });
    await c.api("alice", "POST", `/api/sources/${id}/check`);
    expect(pool.calls.at(-1)!.authorization).toBe("Bearer another-token");
  });

  it("take their unfinished runs with them when they are removed, or their user is, and are not called again", async () => {
    for (const remove of [["alice", "/api/sources/1"], ["admin", "/api/admin/users/alice"]] as const) {
      const { pool, c } = await started();
      pool.add("sim", work());
      later(MINUTE);
      await look(c);
      c.enqueue(1, "m1", 1);
      await c.tick();
      const asked = pool.calls.length;
      expect((await c.api(remove[0], "DELETE", remove[1])).status).toBe(200);
      await c.tick();
      expect(c.slaim.store.getJobSummary(1)).toMatchObject({ acceptsTasks: false, taskCounts: { cancelled: 2 }, source: null });
      expect(c.executor.workers.get("m1")!.killed).toEqual([dir("1-0")]);
      later(HOUR);
      await look(c);
      expect(pool.calls).toHaveLength(asked);
      expect(c.slaim.store.listSources()).toEqual([]);
    }
  });

  it("do not hold up each other, nor the end of the head", async () => {
    const hanging = await startSource();
    const pool = await startSource();
    pool.add("sim", work());
    const c = head();
    await add(c, hanging.url);
    await add(c, pool.url, "bob");
    hanging.instead = () => true;
    c.slaim.sources.look();
    await vi.waitFor(async () => expect(await jobs(c)).toMatchObject([{ user: "bob" }]));
    const asked = hanging.calls.length;
    c.slaim.sources.look();
    await vi.waitFor(async () => expect((await views(c, "bob"))[0].runs.waiting).toBe(1));
    expect(hanging.calls).toHaveLength(asked);
    await stop(c);
  });

  it("have files fetched only while the head runs and the run is wanted: otherwise nothing is added, and nothing refused", async () => {
    for (const end of ["stop", "gone", "remove"] as const) {
      let hold: ServerResponse | undefined;
      const pool = await startSource();
      pool.instead = (call, res) => call.startsWith("artifacts") && !!(hold = res);
      pool.add("sim", work());
      const c = head();
      await add(c, pool.url);
      c.slaim.sources.look();
      await vi.waitFor(() => expect(hold).toBeDefined());
      expect((await views(c))[0].runs).toEqual({ waiting: 1, running: 0, ended: 0 });
      if (end === "stop") await stop(c);
      else {
        if (end === "remove") await c.api("alice", "DELETE", "/api/sources/1");
        else {
          pool.cancel(1);
          later(5 * MINUTE);
          c.slaim.sources.look();
          await vi.waitFor(async () => expect((await views(c))[0].runs.waiting).toBe(0));
          expect(pool.asked("renew")).toMatchObject([{ waiting: 1, running: 0 }]);
        }
        // With the next piece of the file, however much is still to come.
        hold!.write(PROGRAM);
        await c.slaim.sources.settled();
        expect(await jobs(c)).toEqual([]);
        later(5000);
        await look(c);
      }
      expect(pool.asked("report")).toEqual([]);
      expect(readdirSync(join(c.dataDir, "staging"))).toEqual([]);
    }
  });
});

describe("a source's token", () => {
  it("belongs to one source alone: another one would report its runs as lost", async () => {
    const { pool, c } = await started();
    const error = "there is a task source with this address and token already: each needs a token of its own";
    expect(await c.api("bob", "POST", "/api/sources", { name: "Again", url: `${pool.url}/`, token: TOKEN })).toMatchObject({ status: 409, body: { error } });
    const other = await startSource();
    const { id } = await add(c, other.url, "bob");
    // The same token elsewhere is another one, and a source may be given its own once more.
    for (const [user, source] of [["alice", 1], ["bob", id]]) expect((await c.api(user as string, "PUT", `/api/sources/${source}`, { token: TOKEN })).status).toBe(200);
    pool.instead = (call, res) => call === "jobs" && !!res.end('{"jobs":[]}');
    const second = await c.api("bob", "POST", "/api/sources", { name: "Second", url: pool.url, token: "another-token-1" });
    expect(second.status).toBe(201);
    expect(await c.api("bob", "PUT", `/api/sources/${second.body.id}`, { token: TOKEN })).toMatchObject({ status: 409, body: { error } });
  });

  it("goes to addresses under the base address only, and along no redirect to others", async () => {
    const seen: Record<string, string | undefined> = {};
    const elsewhere = await serve((req, res) => {
      seen[`elsewhere${req.url}`] = req.headers.authorization;
      res.end(req.url!.at(-1));
    });
    /** Where the files are, by their content, which is also the last letter of the address. */
    const places = { a: `${elsewhere}/a`, b: "/other/b", c: "/pool/../poolside/c", d: "../store/d" };
    const files = Object.fromEntries(Object.keys(places).map((content) => [content, sha256(content)]));
    const service = await serve((req, res) => {
      seen[req.url!] = req.headers.authorization;
      const redirected = Object.entries(places).find(([content]) => req.url === `/pool/artifacts/${files[content]}`);
      if (gives({ files }, { id: "1", ...work({ inputs: {} }) })(callOf(req.url!.replace("/pool", "")).call, res)) return;
      if (redirected) res.writeHead(302, { location: redirected[1] }).end();
      else res.end(req.url!.at(-1));
    });
    const c = head();
    await add(c, `${service}/pool`);
    await look(c);
    expect(await jobs(c)).toHaveLength(1);
    const bearer = `Bearer ${TOKEN}`;
    expect(seen).toEqual({
      "/pool/jobs": bearer, "/pool/jobs/sim/claim": bearer, ...Object.fromEntries(Object.values(files).map((hash) => [`/pool/artifacts/${hash}`, bearer])),
      "elsewhere/a": undefined, "/other/b": undefined, "/poolside/c": undefined, "/pool/store/d": bearer,
    });
  });

  it("is not sent after a redirect of a file that comes once the source was removed", async () => {
    let hold: ServerResponse | undefined;
    const asked: string[] = [];
    const service = await serve((req, res) => {
      asked.push(req.url!);
      if (gives({ files: { a: program } }, { id: "1", ...work({ inputs: {} }) })(callOf(req.url!).call, res)) return;
      hold = res;
    });
    const c = head();
    await add(c, service);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(hold).toBeDefined());
    await c.api("alice", "DELETE", "/api/sources/1");
    hold!.writeHead(302, { location: "/b" }).end();
    await c.slaim.sources.settled();
    expect(asked).toEqual(["/jobs", "/jobs", "/jobs/sim/claim", `/artifacts/${program}`]);
  });

  it("is the one of the moment when a file is asked for again, if it was changed since the claim", async () => {
    let hold: ServerResponse | undefined;
    const service = await serve((req, res) => {
      if (gives({ files: { a: program } }, { id: "1", ...work({ inputs: {} }) })(callOf(req.url!).call, res)) return;
      if (req.headers.authorization === "Bearer another-token") res.end(PROGRAM);
      else hold = res;
    });
    const c = head();
    await add(c, service);
    c.slaim.sources.look();
    await vi.waitFor(() => expect(hold).toBeDefined());
    expect((await c.api("alice", "PUT", "/api/sources/1", { token: "another-token" })).status).toBe(200);
    hold!.writeHead(401).end();
    await c.slaim.sources.settled();
    expect(await jobs(c)).toMatchObject([{ taskCounts: { queued: 1 } }]);
  });

  it("changes nothing for the policy agent, which sees nothing of a source but its name: a user could choose a word that it needs", async () => {
    const service = await serve((req, res) => gives({})(req.url === "/jobs" ? "jobs" : "", res) || res.writeHead(500).end("no luck"));
    const model = scripted(call(["query_state", {}], ["query_job", { jobId: 1 }]), say("Looked."));
    const c = head({ model });
    await c.addMachine("m1");
    expect((await c.api("alice", "POST", "/api/sources", { name: "Pool", url: service, token: "memoryMb" })).status).toBe(201);
    await look(c);
    expect((await views(c))[0].errors.claim).toContain("no luck");
    await c.api("bob", "POST", "/api/jobs", job(1));
    await c.slaim.policy.idle();
    expect(model.doGenerateCalls).toHaveLength(2);
    const { prompt } = model.doGenerateCalls[1]!;
    for (const { role, content } of prompt.filter((m) => m.role !== "assistant" && m.role !== "user")) expect(JSON.stringify(content), role).toContain("memoryMb");
    expect(JSON.stringify(prompt)).not.toMatch(/\[API key\]|no luck/);
  });

  it("is not sent after a redirect of a call, and is in nothing that slaim says", async () => {
    let reached = 0;
    const elsewhere = await serve((_, res) => (reached++, res.end('{"jobs":[]}')));
    const moved = await serve((req, res) => res.writeHead(307, { location: `${elsewhere}/${req.headers.authorization}?was=${TOKEN}#${TOKEN}` }).end());
    const c = head();
    const { status, body } = await c.api("alice", "POST", "/api/sources", { name: "Pool", url: moved, token: TOKEN });
    expect(status).toBe(400);
    expect(body.error).toBe(`the service at ${moved} does not work as a task source: it answered 307, a redirect to ${elsewhere}/Bearer [API key], which Slaim does not follow`);
    expect(reached).toBe(0);
    const pool = await startSource();
    await add(c, pool.url);
    expect(JSON.stringify(await views(c))).not.toContain(TOKEN);
  });

  it("is taken out of what a source says before that is cut short: no part of it stays at the cut", async () => {
    const pool = await startSource();
    const c = head();
    const said = async (instead: typeof pool.instead) => {
      pool.instead = instead;
      return (await c.api("alice", "POST", "/api/sources", { name: "Pool", url: pool.url, token: TOKEN })).body.error as string;
    };
    // Each way of saying it, with the token across the place of the cut.
    for (const [text, most] of [
      [await said((_, res) => !!res.writeHead(500).end("x".repeat(290) + TOKEN)), 300],
      [await said((_, res) => !!res.end("x".repeat(290) + TOKEN)), 300],
      [await said((_, res) => !!res.writeHead(307, { location: `/${"x".repeat(960)}${TOKEN}` }).end()), 1000],
    ] as const) {
      expect(text).toContain("x".repeat(290));
      expect(text.length).toBeGreaterThan(most);
      expect(text).not.toContain(TOKEN.slice(0, 4));
    }
  });
});

describe("examples/task-source.ts", () => {
  it("gives a file by its checksum, to those who have the token", async () => {
    const pool = await startSource();
    const get = async (hash: string, token = TOKEN) => {
      const answer = await fetch(`${pool.url}/artifacts/${hash}`, { headers: { authorization: `Bearer ${token}` } });
      return [answer.status, await answer.text()];
    };
    expect(await get(program)).toEqual([200, PROGRAM]);
    expect(await get(program, "another-token")).toEqual([401, '{"error":"wrong token"}']);
    expect(await get(sha256("something else"))).toEqual([404, '{"error":"no such file"}']);
  });
});

describe("docs/task-sources.md", () => {
  const text = readFileSync(new URL("../docs/task-sources.md", import.meta.url), "utf8");

  it("is there for everybody, also without a login", async () => {
    const answer = await head().slaim.app.request("/task-sources.md");
    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe(text);
  });

  it("shows what slaim really sends, and an answer that slaim takes", async () => {
    const [offer, claim, given, renew, renewed, report, ...others] = [...text.matchAll(/^```json\n(.*?)^```/gms)].map((m) => JSON.parse(m[1]!));
    expect(others).toEqual([]);
    const { files } = offer.jobs[0];
    const [, hash] = /^ {4}GET \/slaim\/artifacts\/(\w+) HTTP/m.exec(text)!;
    expect(Object.values(files)).toContain(hash);
    // They are the checksums of no programs. Each file here has a content of its own.
    const programs = Object.keys(files).map((path) => `echo ${path}\n`);
    Object.keys(files).forEach((path, i) => (files[path] = sha256(programs[i]!)));
    const pool = await startSource({}, Object.fromEntries(programs.map((content) => [sha256(content), content])));
    const c = head();
    await c.addMachine("m1");
    pool.instead = (call, res) => !call.startsWith("artifacts") && !!res.end(JSON.stringify({ jobs: offer, claim: given, renew: renewed, report: "" }[call]));
    await add(c, pool.url);
    await look(c);
    expect(pool.asked("claim")).toEqual([{ job: "primes-v1", ...claim }]);
    expect(await jobs(c)).toMatchObject([{ name: "Count primes", intent: "They are short, and none is urgent.", os: "linux", taskCounts: { queued: 1 } }]);

    c.enqueue(1, "m1");
    await c.tick();
    expect(c.executor.workers.get("m1")!.tasks.get(dir("1-0"))!.files.get("primes")!.toString()).toBe("echo bin/primes-linux-x86_64\n");
    later(5 * MINUTE);
    await look(c);
    expect(pool.asked("renew")).toEqual([{ job: "primes-v1", ...renew }]);

    c.executor.finish(dir("1-0"), 0, report.peakMemoryMb, { "result.json": Buffer.from(report.files["result.json"], "base64").toString() });
    await c.tick();
    await look(c);
    expect(pool.asked("report")).toEqual([{ id: given.runs[0].id, ...report, startedAt: expect.any(Number), finishedAt: expect.any(Number), url: "http://head.test/jobs/1?task=1" }]);
    // The addresses too, and nothing that the text does not name.
    for (const { method, url } of pool.calls.filter((c) => c.call !== "jobs" && !c.call.startsWith("artifacts"))) expect(text).toContain(method === "POST" ? `/slaim${url}` : `GET /slaim${url} HTTP`);
    expect(pool.asked("runs")).toEqual([]);
  });
});

describe("the reference in docs/task-sources.md", () => {
  const text = readFileSync(new URL("../docs/task-sources.md", import.meta.url), "utf8");
  /** The fields that the tables of a section name, or the first table after a line. */
  const fields = (after: string) => {
    const [table] = text.slice(text.indexOf(`\n${after}`)).match(/^\| (Field|`).*(\n\|.*)*/m)!;
    return table.split("\n").slice(2).flatMap((row) => [...row.split("|")[1]!.matchAll(/`(\w+)`/g)].map((m) => m[1]!)).sort();
  };

  it("has every field that slaim takes, and every one that it sends", async () => {
    expect(fields("A job:\n")).toEqual(Object.keys(offeredJobSchema.shape).sort());
    expect(fields("A run:\n")).toEqual(Object.keys(offeredRunSchema.shape).sort());
    const pool = await startSource();
    pool.add("sim", work({ command: "" }));
    pool.add("sim", work());
    const c = head();
    await add(c, pool.url);
    await look(c);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    later(15 * MINUTE);
    await look(c);
    pool.add("sim", work());
    later(5 * MINUTE);
    await look(c);
    later(5 * MINUTE);
    await look(c);
    // What the test's helper takes from the address is not in a body.
    const sent = (body: object) => Object.keys(body).filter((key) => key !== "id" && key !== "job").sort();
    expect(new Set(pool.asked("report").map((r) => r.outcome))).toEqual(new Set(["cancelled", "refused"]));
    for (const report of pool.asked("report")) expect(sent(report), report.outcome).toEqual(fields("### report"));
    expect(sent(pool.asked("claim")[0])).toEqual(fields("### claim"));
    expect(sent(pool.asked("renew")[0])).toEqual(fields("### renew"));
  });
});

describe("addresses in the head's own network", () => {
  it("are those that are not public", () => {
    for (const own of [
      "127.0.0.1", "127.9.9.9", "0.0.0.0", "10.1.2.3", "100.64.0.1", "100.127.255.255", "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.168.1.1", "198.18.0.1", "224.0.0.1", "255.255.255.255",
      "::", "::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "64:ff9b::7f00:1", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%en0", "ff02::1", "2001:db8::1", "2002:7f00:1::", "2001:0:1::1",
    ]) expect([own, isOwnNetwork(own)]).toEqual([own, true]);
    for (const open of ["8.8.8.8", "100.63.255.255", "100.128.0.1", "172.15.0.1", "172.32.0.1", "192.167.1.1", "2606:4700::1111", "2001:4860:4860::8888"]) expect([open, isOwnNetwork(open)]).toEqual([open, false]);
  });

  it("are not connected to outside of dev mode, by name or by number, nor over http", async () => {
    let reached = 0;
    const here = await serve((_, res) => (reached++, res.end()));
    const port = new URL(here).port;
    const outside = new Outside(false);
    endings.push(() => outside.close());
    const connects = (host: string) => outside.send(new URL(`http://${host}:${port}/`), { method: "GET", headers: {}, signal: AbortSignal.timeout(5000) });
    for (const host of ["127.0.0.1", "localhost", "[::1]", "[::ffff:127.0.0.1]", "0x7f.1", "2130706433"]) await expect(connects(host)).rejects.toThrow("has no public address");
    expect(reached).toBe(0);
    expect(() => outside.url("http://example.com")).toThrow("must begin with https://");
    expect(outside.url("https://example.com/a").href).toBe("https://example.com/a");
  });

  it("are refused where a redirect leads there", async () => {
    const outside = new Outside(false);
    endings.push(() => outside.close());
    const answer = (statusCode: number, location: string) => ({ statusCode, headers: { location }, body: { dump: async () => {} } }) as never;
    const send = vi.spyOn(outside, "send").mockResolvedValueOnce(answer(302, "http://example.com/x"));
    const get = () => outside.get(new URL("https://example.com/"), () => ({}), AbortSignal.timeout(5000));
    await expect(get()).rejects.toThrow("must begin with https://");
    send.mockReset().mockImplementation(async (url) => answer(302, `${url.href}x`));
    await expect(get()).rejects.toThrow("more than 5 redirects");
    expect(send).toHaveBeenCalledTimes(6);
  });

  it("cannot be added as a source outside of dev mode", async () => {
    const c = head({ config: { auth: { admins: ["admin"], devMode: false } } });
    c.slaim.store.addToken("alice", "test", "api", hashToken("alices"));
    const post = (url: string) => c.api(null, "POST", "/api/sources", { name: "Pool", url, token: TOKEN }, { authorization: "Bearer alices" });
    expect((await post("http://127.0.0.1:1")).body.error).toBe("url: the address must begin with https://");
    expect((await post("https://127.0.0.1:1")).body.error).toContain("127.0.0.1 has no public address");
    expect((await post("https://localhost:1")).body.error).toContain("localhost has no public address");
  });
});
