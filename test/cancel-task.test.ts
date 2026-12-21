import { describe, expect, it, vi } from "vitest";
import { dir, job, testCluster as baseCluster, type TestCluster } from "./helpers.ts";

/** A test cluster that starts all tasks of a new command at once, without the slow start. */
const testCluster = () => {
  const c = baseCluster();
  c.slaim.store.setParams({ slowStartTasks: 1000 });
  return c;
};

const cancel = (c: TestCluster, id: number, user: string | null = "alice", headers?: Record<string, string>) =>
  c.api(user, "POST", `/api/tasks/${id}/cancel`, undefined, headers);
/** Submits a job and, if there is a machine m1, puts its tasks in m1's queue, as the agent would. */
const submit = async (c: TestCluster, n: number, overrides: Record<string, unknown> = {}) => {
  const submitted = await c.api("alice", "POST", "/api/jobs", job(n, overrides));
  expect(submitted.status).toBe(201);
  if (c.slaim.store.getMachine("m1")) c.enqueue(submitted.body.id, "m1");
  await c.slaim.dispatcher.settled();
};
const getJob = async (c: TestCluster) => (await c.api("alice", "GET", "/api/jobs/1")).body;
const getTask = async (c: TestCluster, id: number) => (await c.api("alice", "GET", `/api/tasks/${id}`)).body;

describe("cancelling one task", () => {
  it("stops a running and a queued task of an open job, which goes on and takes more", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 2 });
    const m1 = c.executor.workers.get("m1")!;
    await submit(c, 3, { open: true });
    expect((await getJob(c)).taskCounts).toEqual({ running: 2, pending: 1 });

    // The queued one first, or it would take the place of the other.
    const queued = await cancel(c, 3);
    expect(queued).toMatchObject({ status: 200, body: { id: 3, state: "cancelled", machine: null, startedAt: null } });
    expect(queued.body.finishedAt).toBeGreaterThan(0);
    expect(await cancel(c, 1)).toMatchObject({ status: 200, body: { id: 1, state: "cancelled", machine: "m1", exitCode: null } });
    expect(await getJob(c)).toMatchObject({ state: "running", cancelled: false, acceptsTasks: true, taskCounts: { running: 1, cancelled: 2 } });
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]);
    expect([...m1.tasks.keys()]).toEqual([dir("1-0"), dir("2-0")]);

    c.executor.finish(dir("2-0"), 0, 100, { "out.txt": "result" });
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/2/files/out.txt")).body).toBe("result");
    expect(await getJob(c)).toMatchObject({ state: "idle", taskCounts: { succeeded: 1, cancelled: 2 } });

    expect((await c.api("alice", "POST", "/api/jobs/1/tasks", { batchId: "more", tasks: [{ command: "./sim --seed 9" }] })).status).toBe(201);
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("4-0"), 0);
    await c.tick();
    expect((await c.api("alice", "POST", "/api/jobs/1/close")).body).toMatchObject({ state: "succeeded", taskCounts: { succeeded: 2, cancelled: 2 } });
  });

  it("gives the freed cores to a waiting task at once", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    await submit(c, 2);
    await cancel(c, 1);
    await c.tick();
    expect(await getTask(c, 2)).toMatchObject({ state: "running", machine: "m1" });
  });

  it("changes nothing when repeated, or when the task has finished", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const m1 = c.executor.workers.get("m1")!;
    await submit(c, 3);
    const ticks = vi.spyOn(c.slaim.monitor, "requestTick");
    const first = (await cancel(c, 1)).body;
    expect(ticks).toHaveBeenCalledTimes(1);
    await c.tick();
    ticks.mockClear();
    expect(await cancel(c, 1)).toMatchObject({ status: 200, body: first });
    expect(ticks).not.toHaveBeenCalled(); // nothing to tell the workers
    c.executor.finish(dir("2-0"), 0);
    c.executor.finish(dir("3-0"), 4);
    await c.tick();
    ticks.mockClear();
    for (const id of [2, 3]) {
      const before = await getTask(c, id);
      expect(await cancel(c, id)).toMatchObject({ status: 200, body: before });
    }
    expect(ticks).not.toHaveBeenCalled();
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]);
    expect(await getJob(c)).toMatchObject({ state: "failed", taskCounts: { cancelled: 1, succeeded: 1, failed: 1 } });
  });

  it("ends a job as cancelled when each of its tasks was cancelled, and a held one too", async () => {
    const c = testCluster();
    await submit(c, 2, { hold: true });
    await cancel(c, 1);
    expect((await getJob(c)).state).toBe("held");
    await cancel(c, 2);
    expect(await getJob(c)).toMatchObject({ state: "cancelled", cancelled: false });
    expect((await c.api("alice", "GET", "/api/jobs?state=cancelled")).body).toHaveLength(1);
    expect((await c.api("alice", "GET", "/api/jobs?state=succeeded")).body).toHaveLength(0);
  });

  it("is for the job's owner, in any spelling, and admins", async () => {
    const c = testCluster();
    await submit(c, 3);
    expect((await cancel(c, 1, null)).status).toBe(401);
    expect(await cancel(c, 1, "bob")).toMatchObject({ status: 403, body: { error: "not your job" } });
    expect((await getTask(c, 1)).state).toBe("queued");
    expect((await cancel(c, 99)).status).toBe(404);
    expect((await cancel(c, 1, "admin")).body.state).toBe("cancelled");
    expect((await cancel(c, 2, "ALICE")).body.state).toBe("cancelled");
  });
});

describe("cancelling one task while something else happens", () => {
  it("kills a task cancelled on an unreachable worker when that returns, and does not run it again", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const m1 = c.executor.workers.get("m1")!;
    await submit(c, 1);
    m1.reachable = false;
    await cancel(c, 1);
    for (let i = 0; i < 3; i++) await c.tick();
    expect(c.slaim.store.getMachine("m1")!.status).toBe("unreachable");
    await c.addMachine("m2");
    await c.tick();
    expect(await getTask(c, 1)).toMatchObject({ state: "cancelled", attempt: 0, machine: "m1" });
    expect(c.slaim.store.pendingKills("m1")).toEqual([dir("1-0")]);

    m1.reachable = true;
    await c.tick();
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]);
    expect(c.executor.workers.get("m2")!.tasks.size).toBe(0);
    expect((await getTask(c, 1)).state).toBe("cancelled");
  });

  it("cancels a lost task, back in the global queue: it gets no new attempt, and its old one is still killed", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const m1 = c.executor.workers.get("m1")!;
    await submit(c, 1);
    m1.reachable = false;
    await c.tick();
    await c.tick();
    expect((await getTask(c, 1)).state).toBe("queued");
    await cancel(c, 1);
    m1.reachable = true;
    await c.addMachine("m2");
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]);
    expect(m1.tasks.size + c.executor.workers.get("m2")!.tasks.size).toBe(1);
    expect((await getTask(c, 1)).state).toBe("cancelled");
  });

  it("kills a task cancelled during its start once the start has been answered, and only that one", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const m1 = c.executor.workers.get("m1")!;
    const realStart = c.executor.startTask.bind(c.executor);
    const deliver: (() => void)[] = [];
    c.executor.startTask = async (target, spec) => {
      await new Promise<void>((r) => deliver.push(r));
      return realStart(target, spec); // sent already when the task is cancelled
    };
    expect((await c.api("alice", "POST", "/api/jobs", job(2))).status).toBe(201);
    c.enqueue(1, "m1");
    await cancel(c, 1);
    await c.slaim.monitor.requestTick();
    expect(m1.killed).toEqual([]);
    for (const d of deliver) d();
    await c.slaim.dispatcher.settled();
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]);
    expect(await getJob(c)).toMatchObject({ taskCounts: { cancelled: 1, running: 1 } });
  });

  it("stays cancelled when a poll under way reports that the task had finished", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await submit(c, 1);
    const realPoll = c.executor.poll.bind(c.executor);
    let answer!: () => void;
    c.executor.poll = async (...args) => {
      const result = await realPoll(...args);
      await new Promise<void>((r) => (answer = r));
      return result;
    };
    c.executor.finish(dir("1-0"), 0, 50, { "out.txt": "late" });
    const polled = c.slaim.monitor.requestTick();
    await cancel(c, 1);
    c.executor.poll = realPoll;
    answer();
    await polled;
    await c.tick();
    expect(await getTask(c, 1)).toMatchObject({ state: "cancelled", exitCode: null });
    expect((await c.api("alice", "GET", "/api/tasks/1/files/out.txt")).body).toBe("late"); // its files are kept
  });
});
