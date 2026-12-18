import { describe, expect, it } from "vitest";
import { USAGE_KEEP_MS, USAGE_SAMPLE_MS, lastLine } from "../src/db.ts";
import { dir, job, testCluster as baseCluster } from "./helpers.ts";

/** A test cluster that starts all tasks of a new command at once, without the slow start. */
const testCluster = (options: Parameters<typeof baseCluster>[0] = {}) => {
  const c = baseCluster(options);
  c.slaim.store.setParams({ slowStartTasks: 1000 });
  return c;
};

/** What the website's at-scale pages read: paged lists, summaries and history. */
describe("paged and filtered lists", () => {
  it("pages jobs newest first and says how many match", async () => {
    const c = testCluster();
    for (let i = 0; i < 5; i++) await c.api("alice", "POST", "/api/jobs", job(1, { name: `run ${i}`, intent: i === 2 ? "Sweep the L2 size" : "Baseline" }));
    await c.api("bob", "POST", "/api/jobs", job(1, { name: "bob's", constraints: { labels: ["gpu"] } }));

    const page = await c.api("alice", "GET", "/api/jobs?limit=2&offset=1");
    expect(page.headers.get("x-total-count")).toBe("6");
    expect(page.body.map((j: any) => j.id)).toEqual([5, 4]);

    const ids = async (query: string) => (await c.api("alice", "GET", `/api/jobs?${query}`)).body.map((j: any) => j.id);
    expect(await ids("user=BOB")).toEqual([6]);
    expect(await ids("label=gpu")).toEqual([6]);
    expect(await ids("q=%233")).toEqual([3]);
    expect(await ids("q=l2%20size")).toEqual([3]);
    expect(await ids("q=50%25")).toEqual([]); // % is matched literally
    expect(await ids("state=unfinished")).toEqual([6, 5, 4, 3, 2, 1]);
    expect(await ids("active=true")).toEqual(await ids("state=unfinished"));
    expect((await c.api("alice", "GET", "/api/jobs?state=bogus")).status).toBe(400);
  });

  it("filters jobs by state with the same rules as a job's own state", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 2 });
    await c.api("alice", "POST", "/api/jobs", job(2)); // 1: runs, then one task fails
    await c.api("alice", "POST", "/api/jobs", job(1, { hold: true })); // 2: held
    await c.api("alice", "POST", "/api/jobs", job(1, { resources: { cores: 2, memoryMb: 1000 } })); // 3: waits for two cores
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 1);
    c.executor.finish(dir("2-0"), 0);
    await c.tick(); // job 3 starts on the freed cores
    await c.api("alice", "POST", "/api/jobs", job(1)); // 4: pending

    const states = Object.fromEntries((await c.api("alice", "GET", "/api/jobs")).body.map((j: any) => [j.id, j.state]));
    for (const state of ["running", "held", "pending", "failed", "succeeded"]) {
      const ids = (await c.api("alice", "GET", `/api/jobs?state=${state}`)).body.map((j: any) => j.id);
      expect(ids).toEqual(Object.keys(states).filter((id) => states[id] === state).map(Number).reverse());
    }
    expect(states).toMatchObject({ 1: "failed", 2: "held", 3: "running", 4: "pending" });
    expect((await c.api("alice", "GET", "/api/jobs?state=failures")).body.map((j: any) => j.id)).toEqual([1]);
    expect((await c.api("alice", "GET", "/api/jobs/counts")).body).toEqual({ unfinished: 3, running: 1, pending: 1, held: 1, failures: 1, finished: 1 });
    expect((await c.api("alice", "GET", "/api/jobs/counts?user=bob")).body).toEqual({ unfinished: 0, running: 0, pending: 0, held: 0, failures: 0, finished: 0 });
  });

  it("keeps finished jobs within a number of days", () => {
    const c = testCluster();
    const store = c.slaim.store;
    const id = store.createJob({ ...newJob(), tasks: [{ command: "x", env: {}, fingerprint: "f" }] });
    store.cancelJob(id);
    const now = Date.now();
    expect(store.listJobs({ state: "finished", days: 7, limit: 10 }, now)).toHaveLength(1);
    expect(store.listJobs({ state: "finished", days: 7, limit: 10 }, now + 8 * 86_400_000)).toHaveLength(0);
  });

  it("pages and filters a job's tasks and all tasks", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 3 });
    await c.api("alice", "POST", "/api/jobs", job(5));
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 2, null, { stderr: "loading\nSegmentation fault\n" });
    c.executor.finish(dir("2-0"), 2, null, { stderr: "Segmentation fault\n" });
    c.executor.finish(dir("3-0"), 1, null, { stderr: "out of memory\n" });
    await c.tick();
    await c.tick();

    const failed = await c.api("alice", "GET", "/api/jobs/1/tasks?state=failed&limit=2");
    expect(failed.headers.get("x-total-count")).toBe("3");
    expect(failed.body.map((t: any) => t.idx)).toEqual([0, 1]);
    expect(failed.body[0]).toMatchObject({ stderrTail: "loading\nSegmentation fault\n", errorLine: "Segmentation fault" });

    const group = await c.api("alice", "GET", "/api/jobs/1/tasks?exitCode=2&error=Segmentation%20fault");
    expect(group.body.map((t: any) => t.idx)).toEqual([0, 1]);
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?state=waiting")).body).toHaveLength(0);
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?q=seed%204")).body.map((t: any) => t.idx)).toEqual([4]);
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?q=m1&state=running")).body).toHaveLength(2);
    // Old parameters still work.
    expect((await c.api("alice", "GET", "/api/jobs/1/tasks?limit=1&offset=4")).body.map((t: any) => t.idx)).toEqual([4]);

    const all = await c.api("alice", "GET", "/api/tasks?state=failed&limit=1");
    expect(all.headers.get("x-total-count")).toBe("3");
    expect(all.body.map((t: any) => t.idx)).toEqual([2]); // newest first
    expect((await c.api("alice", "GET", "/api/tasks?sort=recent&limit=5")).body).toHaveLength(5);
  });

  it("takes the last non-empty line of stderr", () => {
    expect(lastLine("a\nb\n\n  \n")).toBe("b");
    expect(lastLine("x\r\nTraceback\r\n")).toBe("Traceback");
    expect(lastLine("")).toBeNull();
    expect(lastLine(null)).toBeNull();
    expect(lastLine("y".repeat(1000))).toHaveLength(300);
  });
});

describe("job summary", () => {
  it("counts, buckets finished tasks, estimates time left and groups failures", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 4 });
    await c.addMachine("m2", { cores: 2 });
    await c.api("alice", "POST", "/api/jobs", job(10));
    await c.slaim.dispatcher.settled();
    const placed = c.slaim.store.listTasks({ jobId: 1, state: "running", limit: 10 });
    expect(placed).toHaveLength(6);
    const exits = [0, 0, 3, 3, 0, 1];
    placed.forEach((t, i) => c.executor.finish(dir(`${t.id}-0`), exits[i]!, null, { stderr: exits[i]! === 3 ? "boom\n" : "" }));
    await c.tick();

    const { status, body } = await c.api("alice", "GET", "/api/jobs/1/summary");
    expect(status).toBe(200);
    expect(body.counts).toMatchObject({ succeeded: 3, failed: 3 });
    expect(body.bucketMs).toBe(600_000);
    const finished = body.finished.reduce((n: number, b: any) => n + b.succeeded + b.failed, 0);
    expect(finished).toBe(6);
    expect(body.etaMs).toBeGreaterThan(0);
    expect(body.failureGroups).toEqual([
      expect.objectContaining({ exitCode: 3, errorLine: "boom", tasks: 2 }),
      expect.objectContaining({ exitCode: 1, errorLine: null, tasks: 1 }),
    ]);
    const machines = [...body.machines.map((m: any) => m.machine)].sort();
    expect(machines).toEqual(["m1", "m2"]);
    expect(body.machines.reduce((n: number, m: any) => n + m.running + m.failed, 0)).toBe(3 + 4);
    expect(body.otherMachines).toEqual({ machines: 0, running: 0, failed: 0 });
    expect((await c.api("alice", "GET", "/api/jobs/99/summary")).status).toBe(404);
  });

  it("has no time left for a finished job and none known when nothing finished lately", () => {
    const c = testCluster();
    const store = c.slaim.store;
    const id = store.createJob({ ...newJob(), tasks: [{ command: "x", env: {}, fingerprint: "f" }] });
    expect(store.jobProgress(id, Date.now() + 10)!.etaMs).toBeNull();
    store.cancelJob(id);
    expect(store.jobProgress(id)!.etaMs).toBe(0);
  });
});

describe("cluster summary and history", () => {
  it("adds up capacity and use, per user, and lists what needs attention", async () => {
    const c = testCluster({ monitor: { unreachableAfterPolls: 1 } });
    await c.addMachine("m1", { cores: 4, memoryMb: 8000, gpus: 1 });
    await c.addMachine("m2", { cores: 4, memoryMb: 8000 });
    await c.api("alice", "POST", "/api/jobs", job(3, { resources: { cores: 2, memoryMb: 1000 } }));
    await c.api("bob", "POST", "/api/jobs", job(2, { resources: { cores: 1, memoryMb: 500, gpus: 1 } }));
    await c.api("bob", "POST", "/api/jobs", job(4, { hold: true }));
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 4, null, { stderr: "bad input\n" });
    await c.tick();

    const { body } = await c.api("alice", "GET", "/api/cluster/summary");
    expect(body.cores).toEqual({ capacity: 8, used: 2 * 2 + 1 });
    expect(body.gpus).toEqual({ capacity: 1, used: 1 });
    expect(body.memoryMb.capacity).toBe(16000);
    expect(body.machines).toEqual({ total: 2, ready: 2, draining: 0, down: 0 });
    // bob's second task waits for the GPU; his held job does not count.
    expect(body.tasks).toEqual({ running: 3, waiting: 1 });
    expect(body.users).toEqual([
      { user: "alice", cores: 4, gpus: 0, running: 2, waiting: 0, jobs: 1 },
      { user: "bob", cores: 1, gpus: 1, running: 1, waiting: 1, jobs: 1 },
    ]);
    expect(body.attention).toEqual([expect.objectContaining({ kind: "failures", jobId: 1, failed: 1, user: "alice" })]);

    c.executor.workers.get("m2")!.reachable = false;
    await c.tick();
    const down = (await c.api("alice", "GET", "/api/cluster/summary")).body;
    expect(down.machines).toMatchObject({ ready: 1, down: 1 });
    expect(down.attention[0]).toMatchObject({ kind: "machines", machines: [{ name: "m2", status: "unreachable" }] });
  });

  it("samples use every few minutes, serves it and forgets old samples", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 4 });
    await c.api("alice", "POST", "/api/jobs", job(6));
    await c.slaim.dispatcher.settled();
    const store = c.slaim.store;
    const t0 = Date.now() - USAGE_KEEP_MS - 2 * USAGE_SAMPLE_MS;
    store.sampleUsage(t0);
    store.sampleUsage(t0 + 1000); // too soon: skipped
    store.sampleUsage(t0 + USAGE_SAMPLE_MS);
    expect(store.usageHistory(0)).toHaveLength(2);

    store.sampleUsage(Date.now());
    const history = store.usageHistory(0);
    expect(history).toHaveLength(1); // the two old ones are gone
    expect(history[0]).toMatchObject({ running: 4, waiting: 2, cores: { alice: 4 } });

    const served = await c.api("alice", "GET", "/api/cluster/history?hours=1");
    expect(served.body).toEqual(history);
    expect((await c.api("alice", "GET", "/api/cluster/history?hours=1000")).status).toBe(400);
  });
});

function newJob() {
  return {
    user: "alice", name: "j", intent: "test", priority: 0, cores: 1, memoryMb: 100, gpus: 0, diskMb: 0,
    os: null, arch: null, labels: [], token: "t", held: false,
  };
}
