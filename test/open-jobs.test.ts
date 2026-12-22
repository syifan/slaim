import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_FILTER_STATES, type Store } from "../src/db.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import { dir, job, tempDir, testCluster as baseCluster, type TestCluster } from "./helpers.ts";

/** A test cluster that starts all tasks of a new command at once, without the slow start. */
const testCluster = (options: Parameters<typeof baseCluster>[0] = {}) => {
  const c = baseCluster(options);
  c.slaim.store.setParams({ slowStartTasks: 1000 });
  return c;
};

const tasks = (...commands: string[]) => commands.map((command) => ({ command }));
/** An open job without tasks, unless `overrides` has some; its defaults are 1 core and 1000 MB. */
const open = async (c: TestCluster, overrides: Record<string, unknown> = {}): Promise<any> => {
  const res = await c.api("alice", "POST", "/api/jobs", { open: true, resources: { cores: 1, memoryMb: 1000 }, ...overrides });
  expect(res.status).toBe(201);
  return res.body;
};
const append = (c: TestCluster, batchId: unknown, list: unknown[], user = "alice", jobId = 1) =>
  c.api(user, "POST", `/api/jobs/${jobId}/tasks`, { batchId, tasks: list });
const close = (c: TestCluster, user = "alice", jobId = 1) => c.api(user, "POST", `/api/jobs/${jobId}/close`);
const get = async (c: TestCluster, jobId = 1) => (await c.api("alice", "GET", `/api/jobs/${jobId}`)).body;
/** Ends the running task `id` of job 1. */
const finish = async (c: TestCluster, id: number, exitCode = 0) => {
  c.executor.finish(dir(`${id}-0`), exitCode, 100);
  await c.tick();
};

describe("open jobs", () => {
  it("takes batches while running and while idle, under one id, and finishes once closed", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    expect(await open(c, { tasks: tasks("./sim 0") })).toMatchObject({ id: 1, state: "queued", acceptsTasks: true });
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();

    const running = await append(c, "b1", tasks("./sim 1"));
    expect(running).toMatchObject({ status: 201, body: { batch: { batchId: "b1", firstIndex: 1, count: 1 }, job: { id: 1, state: "running" } } });
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect((await get(c)).taskCounts).toEqual({ running: 2 });

    await finish(c, 1);
    await finish(c, 2, 1);
    expect(await get(c)).toMatchObject({ state: "idle", acceptsTasks: true, taskCounts: { succeeded: 1, failed: 1 } });

    const idle = await append(c, "b2", tasks("./sim 2", "./sim 3"));
    expect(idle.body).toMatchObject({ batch: { firstIndex: 2, count: 2 }, job: { id: 1, state: "queued", taskCounts: { succeeded: 1, failed: 1, queued: 2 } } });
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect(await close(c)).toMatchObject({ status: 200, body: { state: "running", acceptsTasks: false } });
    await finish(c, 3);
    await finish(c, 4);
    expect(await get(c)).toMatchObject({ state: "failed", taskCounts: { succeeded: 3, failed: 1 } });
    const list = (await c.api("alice", "GET", "/api/jobs/1/tasks?offset=2&limit=2")).body;
    expect(list.map((t: any) => [t.idx, t.command])).toEqual([[2, "./sim 2"], [3, "./sim 3"]]);
  });

  it("continues indices, counts and known batches after a restart of the head", async () => {
    const dataDir = tempDir();
    const executor = new FakeExecutor();
    const first = testCluster({ dataDir, executor });
    await first.addMachine("m1");
    await open(first, { resources: { cores: 1, memoryMb: 700 } });
    await append(first, "b1", tasks("./sim 0", "./sim 1"));
    first.enqueue(1, "m1");
    await first.slaim.dispatcher.settled();
    await finish(first, 1);
    await finish(first, 2);
    await first.slaim.stop();

    const c = testCluster({ dataDir, executor });
    expect(await get(c)).toMatchObject({ state: "idle", acceptsTasks: true, taskCounts: { succeeded: 2 } });
    expect(await append(c, "b1", tasks("./sim 0", "./sim 1"))).toMatchObject({ status: 200, body: { batch: { batchId: "b1", firstIndex: 0, count: 2 } } });
    expect(await append(c, "b2", tasks("./sim 2"))).toMatchObject({ status: 201, body: { batch: { firstIndex: 2, count: 1 } } });
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect(await get(c)).toMatchObject({ state: "running", taskCounts: { succeeded: 2, running: 1 } });
    // The job's defaults were kept too.
    expect((await c.api("alice", "GET", "/api/tasks/3")).body).toMatchObject({ idx: 2, cores: 1, memoryMb: 700 });
    await c.slaim.stop();
  });

  it("adds a batch sent twice only once, also after the job was closed or cancelled", async () => {
    const c = testCluster();
    const sent = [{ command: "./sim 0", env: { A: "1", B: "2" }, resources: { cores: 2 } }, { command: "./sim 1" }];
    await open(c);
    const added = await append(c, "b", sent);
    expect(added.status).toBe(201);
    const replayed = async () => {
      const again = await append(c, "b", sent);
      expect(again).toMatchObject({ status: 200, body: { batch: added.body.batch } });
      expect(c.slaim.store.countTasks({ jobId: 1 })).toBe(2);
      return again.body.job.state;
    };
    expect(await replayed()).toBe("queued");
    // The same tasks, written differently.
    expect((await append(c, "b", [{ resources: { cores: 2 }, env: { B: "2", A: "1" }, command: "./sim 0" }, { command: "./sim 1", env: {} }])).status).toBe(200);
    await close(c);
    expect(await replayed()).toBe("queued");
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    expect(await replayed()).toBe("cancelled");
    // An id counts within its job only.
    await open(c);
    expect((await append(c, "b", sent, "alice", 2)).status).toBe(201);
  });

  it("refuses other tasks under a known batch id", async () => {
    const c = testCluster();
    await open(c);
    await append(c, "b", tasks("./sim 0", "./sim 1"));
    for (const other of [
      tasks("./sim 0"),
      tasks("./sim 1", "./sim 0"),
      [{ command: "./sim 0", env: { A: "1" } }, { command: "./sim 1" }],
      // What the job's defaults would give, but not what was sent.
      [{ command: "./sim 0", resources: { cores: 1 } }, { command: "./sim 1" }],
    ]) {
      const refused = await append(c, "b", other);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toContain("other tasks");
    }
    expect(c.slaim.store.countTasks({ jobId: 1 })).toBe(2);
  });

  it("fills in the job's estimate where a task of a batch gives none, and tells batches with other estimates apart", async () => {
    const c = testCluster();
    expect(await open(c, { estimateMinutes: 30 })).toMatchObject({ defaultEstimateMinutes: 30 });
    const batch = [{ command: "./sim 0" }, { command: "./sim 1", estimateMinutes: 0.5 }];
    expect((await append(c, "b1", batch)).status).toBe(201);
    expect(c.slaim.store.listTasks({ jobId: 1, limit: 10 }).map((t) => t.estimateMinutes)).toEqual([30, 0.5]);
    expect((await append(c, "b1", batch)).status).toBe(200);
    expect((await append(c, "b1", [batch[0], { ...batch[1], estimateMinutes: 5 }])).status).toBe(409);
    expect((await append(c, "b1", [batch[0], { command: "./sim 1" }])).status).toBe(409);
    expect((await append(c, "b2", [{ command: "./sim 2", estimateMinutes: -1 }])).status).toBe(400);
  });

  it("adds a batch in full or not at all", async () => {
    const c = testCluster();
    await open(c, { resources: { cores: 1 } });
    const refused = await append(c, "b", [{ command: "./sim 0", resources: { memoryMb: 10 } }, { command: "./sim 1" }]);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain("tasks[1] has no memoryMb");
    expect(await get(c)).toMatchObject({ state: "idle", taskCounts: {} });
    // The id is still free.
    expect((await append(c, "b", [{ command: "./sim 0", resources: { memoryMb: 10 } }])).status).toBe(201);

    for (const id of [undefined, "", "x".repeat(201), 5]) expect((await append(c, id, tasks("./sim"))).status).toBe(400);
    expect((await append(c, "empty", [])).status).toBe(400);
  });

  it("keeps unusual batch ids apart, and refuses those that could not be stored as they are", async () => {
    const c = testCluster();
    await open(c);
    const ids = ["a", "a\0b", "a\0c", "😀", "😁", "\ufffd"];
    for (const [i, id] of ids.entries()) {
      expect(await append(c, id, tasks("./sim"))).toMatchObject({ status: 201, body: { batch: { batchId: id, firstIndex: i } } });
    }
    for (const [i, id] of ids.entries()) {
      expect(await append(c, id, tasks("./sim"))).toMatchObject({ status: 200, body: { batch: { batchId: id, firstIndex: i } } });
    }
    for (const id of ["\ud800", "\udbff", "x\udc00"]) {
      const refused = await append(c, id, tasks("./sim"));
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain("valid Unicode");
    }
    expect(c.slaim.store.countTasks({ jobId: 1 })).toBe(ids.length);
  });

  it("looks at a batch's id and at the job before it asks for missing resources", async () => {
    const c = testCluster();
    await open(c, { resources: {} });
    const full = [{ command: "./sim 0", resources: { cores: 1, memoryMb: 10 } }];
    const incomplete = tasks("./sim 1");
    await append(c, "known", full);
    expect((await append(c, "known", incomplete)).status).toBe(409);
    expect((await append(c, "new", incomplete)).status).toBe(400);
    expect(c.slaim.store.countTasks({ jobId: 1 })).toBe(1);
    expect((await append(c, "new", full)).body.batch).toEqual({ batchId: "new", firstIndex: 1, count: 1 }); // the id was still free
    await close(c);
    const refused = await append(c, "late", incomplete);
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("takes no more tasks");
    expect((await append(c, "known", full)).status).toBe(200);
  });

  it("accepts a batch racing a close in full, or refuses it in full", async () => {
    const c = testCluster();
    const batch = Array.from({ length: 50 }, (_, i) => ({ command: `./sim ${i}` }));
    const outcomes = new Set<number>();
    for (let jobId = 1; jobId <= 24; jobId++) {
      await open(c);
      const adding = append(c, "b", batch, "alice", jobId);
      // The close comes ever later while the batch is on its way.
      for (let turn = 0; turn < jobId % 12; turn++) await new Promise((r) => setImmediate(r));
      const [added] = await Promise.all([adding, close(c, "alice", jobId)]);
      outcomes.add(added.status);
      expect([201, 409]).toContain(added.status);
      // Accepted tasks still run after the close; a refused batch leaves an empty, finished job.
      expect(await get(c, jobId)).toMatchObject(
        added.status === 201 ? { state: "queued", acceptsTasks: false, taskCounts: { queued: 50 } } : { state: "succeeded", acceptsTasks: false, taskCounts: {} },
      );
    }
    expect(outcomes).toEqual(new Set([201, 409])); // both happened
  });

  it("decides on a batch when its body has arrived, not when the request began", async () => {
    const c = testCluster();
    await open(c);
    const { token } = (await c.api(null, "POST", "/api/auth/dev-login", { login: "alice" })).body;
    let send!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => void (send = controller) });
    const pending = c.slaim.app.request("/api/jobs/1/tasks", { method: "POST", headers: { authorization: `Bearer ${token}` }, body, duplex: "half" } as RequestInit);
    await new Promise((r) => setTimeout(r, 5)); // the request waits for its body
    expect((await close(c)).body.state).toBe("succeeded");
    send.enqueue(new TextEncoder().encode(JSON.stringify({ batchId: "late", tasks: tasks("./sim") })));
    send.close();
    expect((await pending).status).toBe(409);
    expect(await get(c)).toMatchObject({ state: "succeeded", taskCounts: {} });
  });

  it("finishes an idle job at once when it is closed, and closing again changes nothing", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await open(c);
    expect((await close(c)).body.state).toBe("succeeded"); // never had a task
    await c.api("alice", "POST", "/api/jobs", { ...job(1), open: true });
    c.enqueue(2, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0", 2), 1);
    await c.tick();
    expect((await get(c, 2)).state).toBe("idle");
    expect(await close(c, "alice", 2)).toMatchObject({ status: 200, body: { state: "failed" } });
    expect(await close(c, "alice", 2)).toMatchObject({ status: 200, body: { state: "failed" } });
  });

  it("lets only the owner and admins append and close", async () => {
    const c = testCluster();
    await open(c);
    expect((await append(c, "b", tasks("./sim"), "bob")).status).toBe(403);
    expect((await close(c, "bob")).status).toBe(403);
    expect(await get(c)).toMatchObject({ state: "idle", taskCounts: {} });
    expect((await append(c, "b", tasks("./sim"), "admin")).status).toBe(201);
    expect((await close(c, "admin")).body).toMatchObject({ acceptsTasks: false });
    expect((await append(c, "b", tasks("./sim"), "alice", 9)).status).toBe(404);
    expect((await close(c, "alice", 9)).status).toBe(404);
  });

  it("refuses new batches for closed, cancelled and fixed-size jobs", async () => {
    const c = testCluster();
    await open(c);
    await close(c);
    await open(c);
    expect((await c.api("alice", "POST", "/api/jobs/2/cancel")).body).toMatchObject({ state: "cancelled", acceptsTasks: false }); // also an idle job
    await c.api("alice", "POST", "/api/jobs", job(1));
    for (const jobId of [1, 2, 3]) {
      expect((await append(c, "b", tasks("./sim"), "alice", jobId)).status).toBe(409);
    }
    expect(c.slaim.store.countTasks({})).toBe(1);
  });

  it("keeps fixed-size jobs as they were: they need tasks, and closing does them no harm", async () => {
    const c = testCluster();
    for (const body of [{ tasks: [] }, {}, { open: false, tasks: [] }]) {
      const refused = await c.api("alice", "POST", "/api/jobs", { resources: { cores: 1, memoryMb: 1 }, ...body });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain("at least one task");
    }
    const { body: fixed } = await c.api("alice", "POST", "/api/jobs", job(1));
    expect(fixed).toMatchObject({ state: "queued", acceptsTasks: false });
    expect(await close(c)).toMatchObject({ status: 200, body: { state: "queued", taskCounts: { queued: 1 } } });
  });

  it("holds an open job's batches until it is started", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    expect(await open(c, { hold: true })).toMatchObject({ state: "idle", held: true });
    expect((await append(c, "b1", tasks("./sim 0"))).body.job.state).toBe("held");
    await c.tick();
    expect((await close(c)).body.state).toBe("held"); // closing does not start it
    expect((await c.api("alice", "POST", "/api/jobs/1/start")).body.state).toBe("queued");
    c.enqueue(1, "m1");
    expect((await get(c)).state).toBe("running");
  });

  it("takes JSON Lines, as submitting a job does", async () => {
    const c = testCluster();
    const lines = { "content-type": "application/x-ndjson" };
    expect((await c.api("alice", "POST", "/api/jobs", '{"open": true, "resources": {"cores": 1, "memoryMb": 5}}\n', lines)).body.state).toBe("idle");
    const body = '{"batchId": "b"}\n{"command": "./sim 0"}\n{"command": "./sim 1", "resources": {"cores": 2}}\n';
    expect((await c.api("alice", "POST", "/api/jobs/1/tasks", body, lines)).body.batch).toEqual({ batchId: "b", firstIndex: 0, count: 2 });
    expect((await append(c, "b", [{ command: "./sim 0" }, { command: "./sim 1", resources: { cores: 2 } }])).status).toBe(200);
    expect((await get(c)).taskResources).toMatchObject({ min: { cores: 1, memoryMb: 5 }, max: { cores: 2, memoryMb: 5 } });
  });

  it("has no resource range and a summary while it is empty", async () => {
    const c = testCluster();
    expect(await open(c)).toMatchObject({ taskResources: null, taskCounts: {}, coresInUse: 0 });
    expect((await c.api("alice", "GET", "/api/jobs/1/summary")).body).toMatchObject({ counts: {}, etaMs: 0, failureGroups: [] });
    expect((await c.api("alice", "GET", "/api/cluster/summary")).status).toBe(200);
  });
});

/** Jobs of every kind, by acceptance, hold and cancellation, with tasks in every mix of states. */
function everyKindOfJob(store: Store): void {
  const fit = { cores: 1, memoryMb: 1, gpus: 0, diskMb: 0 };
  for (const acceptsTasks of [true, false]) for (const held of [true, false]) for (const cancelled of [true, false]) for (let mix = 0; mix < 64; mix++) {
    const jobId = store.createJob({
      user: "alice", name: "", intent: "", os: null, arch: null, labels: [], token: `t${acceptsTasks}${held}${cancelled}${mix}`, held, acceptsTasks,
      tasks: ["queued", "pending", "running", "succeeded", "failed", "cancelled"].filter((_, bit) => mix & (1 << bit)).map((command) => ({ command, env: {}, fingerprint: command, cores: 1, memoryMb: 1, gpus: 0, diskMb: 0 })),
    });
    for (const t of store.listTasks({ jobId, limit: 6 })) {
      if (t.command === "queued") continue;
      if (t.command === "cancelled") {
        store.cancelTask(t.id);
        continue;
      }
      store.enqueue({ machine: "m1", jobId, count: 1, firstIndex: t.idx, lastIndex: t.idx, fit });
      if (t.command === "pending") continue;
      store.startTask(t.id);
      if (t.command !== "running") store.finishTask(t.id, t.command === "failed" ? 1 : 0);
    }
    if (cancelled) store.cancelJob(jobId);
  }
}

it("the state filters and counts agree with each job's own state, for every kind of job", () => {
  const store = testCluster().slaim.store;
  everyKindOfJob(store);
  const all = store.listJobs({ limit: 1000 });
  expect(all).toHaveLength(512);
  const unfinished = ["idle", "held", "queued", "pending", "running"];
  for (const state of JOB_FILTER_STATES) {
    const expected = all.filter((j) =>
      state === "unfinished" ? unfinished.includes(j.state)
      : state === "finished" ? !unfinished.includes(j.state)
      : state === "failures" ? !!j.taskCounts.failed
      : j.state === state);
    expect(expected.length, state).toBeGreaterThan(0);
    expect(store.listJobs({ state, limit: 1000 }).map((j) => j.id), state).toEqual(expected.map((j) => j.id));
    expect(store.countJobs({ state }), state).toBe(expected.length);
  }
  expect(store.jobCounts({}, 7)).toMatchObject({ idle: store.countJobs({ state: "idle" }), unfinished: store.countJobs({ state: "unfinished" }) });
  // Each task was cancelled, not the job: cancelled, unless it may still get tasks. Without any task: succeeded.
  const one = (counts: object, acceptsTasks: boolean) =>
    all.filter((j) => !j.cancelled && j.acceptsTasks === acceptsTasks && JSON.stringify(j.taskCounts) === JSON.stringify(counts)).map((j) => j.state);
  expect(one({ cancelled: 1 }, false)).toEqual(["cancelled", "cancelled"]);
  expect(one({ cancelled: 1 }, true)).toEqual(["idle", "idle"]);
  expect(one({ cancelled: 1, succeeded: 1 }, false)).toEqual(["succeeded", "succeeded"]);
  expect(one({ cancelled: 1, failed: 1 }, false)).toEqual(["failed", "failed"]);
  expect(one({}, false)).toEqual(["succeeded", "succeeded"]);
  // Idle: open, not cancelled, nothing waiting or running, whether held or with failures.
  const idle = all.filter((j) => j.state === "idle");
  expect(idle).toHaveLength(16);
  expect(idle.every((j) => j.acceptsTasks && !j.taskCounts.queued && !j.taskCounts.pending && !j.taskCounts.running)).toBe(true);
  // Held: only while nothing of it is in a machine's queue or running.
  expect(all.filter((j) => j.state === "held").every((j) => j.held && j.taskCounts.queued && !j.taskCounts.pending && !j.taskCounts.running)).toBe(true);
  expect(all.filter((j) => j.state === "pending").every((j) => j.taskCounts.pending && !j.taskCounts.running)).toBe(true);
});

describe("long waits of open jobs", () => {
  // Only the date is faked: it stands still, but for `pause`.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => void vi.useRealTimers());
  const pause = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const waiting = (c: TestCluster) => c.slaim.store.waitingJobs(10);

  it("does not count the time a job was idle, nor the time it waited in the global queue", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await open(c, { tasks: tasks("./sim 0") });
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    await finish(c, 1);
    await open(c); // and one that never had a task
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    pause(60);
    await append(c, "b", tasks("./sim 1"));
    await append(c, "b", tasks("./sim 1"), "alice", 2);
    pause(60);
    expect(c.slaim.store.takeLongWaitingJobs(50)).toEqual([]);
    const before = Date.now();
    c.enqueue(1, "m1");
    c.enqueue(2, "m1");
    expect(c.slaim.store.takeLongWaitingJobs(50)).toEqual([]);
    pause(60);
    expect(c.slaim.store.takeLongWaitingJobs(50)).toEqual([1, 2]);
    for (const w of waiting(c)) expect(w.since).toBeGreaterThanOrEqual(before);
  });

  it("starts a new wait for tasks added while all others run", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    await open(c, { tasks: tasks("./sim 0") });
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    pause(60);
    await append(c, "b", tasks("./sim 1"));
    c.enqueue(1, "m1");
    expect(c.slaim.store.takeLongWaitingJobs(50)).toEqual([]);
  });

  it("is not put off by tasks added while others wait", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await open(c);
    await append(c, "b0", tasks("./sim 0"));
    c.enqueue(1, "m1");
    const since = c.slaim.store.getJob(1)!.waitingSince;
    for (let i = 1; i <= 4; i++) {
      pause(15);
      await append(c, `b${i}`, tasks(`./sim ${i}`));
      c.enqueue(1, "m1");
    }
    expect(c.slaim.store.takeLongWaitingJobs(50)).toEqual([1]);
    expect(waiting(c)).toMatchObject([{ jobId: 1, since, waiting: 5 }]);
    // Reported, it stays listed when more are added.
    await append(c, "b5", tasks("./sim 5"));
    c.enqueue(1, "m1");
    expect(waiting(c)).toMatchObject([{ jobId: 1, since, waiting: 6 }]);
  });

  it("no longer lists a job that was reported, became idle and waits again", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await open(c, { tasks: tasks("./sim 0") });
    c.enqueue(1, "m1");
    pause(10);
    expect(c.slaim.store.takeLongWaitingJobs(5)).toEqual([1]);
    await c.api("admin", "POST", "/api/admin/machines/m1/drain", { draining: false });
    await c.tick();
    await finish(c, 1);
    expect(waiting(c)).toEqual([]);
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await append(c, "b", tasks("./sim 1"));
    c.enqueue(1, "m1");
    expect(waiting(c)).toEqual([]);
  });
});
