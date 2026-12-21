import { describe, expect, it, vi } from "vitest";
import { FakeExecutor } from "../src/executor/fake.ts";
import { anySize, dir, job, newJob, tempDir, testCluster, type TestCluster } from "./helpers.ts";

const states = async (c: ReturnType<typeof testCluster>, jobId: number) =>
  (await c.api("alice", "GET", `/api/jobs/${jobId}/tasks`)).body.map((t: any) => t.state);

describe("task life cycle", () => {
  it("runs a job to completion and gives tasks their environment", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: submitted } = await c.api("alice", "POST", "/api/jobs", {
      ...job(2),
      tasks: [{ command: "./sim --seed 0", env: { FOO: "bar" } }, { command: "./sim --seed 1" }],
    });
    // Nothing starts before the job's tasks are put in a machine's queue.
    await c.tick();
    expect(await states(c, submitted.id)).toEqual(["queued", "queued"]);
    expect(c.enqueue(submitted.id, "m1")).toBe(2);
    await c.slaim.dispatcher.settled();
    expect(await states(c, submitted.id)).toEqual(["running", "running"]);

    const started = c.executor.task(dir("1-0"))!;
    expect(started.spec.command).toBe("./sim --seed 0");
    expect(started.spec.env).toMatchObject({
      FOO: "bar",
      SLAIM_URL: "http://head.test",
      SLAIM_JOB_ID: "1",
      SLAIM_TASK_ID: "1",
      SLAIM_TASK_INDEX: "0",
      SLAIM_OS: "linux",
      SLAIM_ARCH: "x86_64",
    });
    expect(started.spec.env.SLAIM_JOB_TOKEN).toMatch(/^slaim_job_/);

    c.executor.finish(dir("1-0"), 0, 123);
    await c.tick();
    expect((await c.api("alice", "GET", `/api/jobs/${submitted.id}`)).body).toMatchObject({
      state: "running",
      taskCounts: { succeeded: 1, running: 1 },
    });
    c.executor.finish(dir("2-0"), 0, 200);
    await c.tick();
    const done = (await c.api("alice", "GET", `/api/jobs/${submitted.id}`)).body;
    expect(done).toMatchObject({ state: "succeeded", taskCounts: { succeeded: 2 } });
    expect(done.token).toBeUndefined();
    const task = (await c.api("alice", "GET", "/api/tasks/1")).body;
    expect(task).toMatchObject({ state: "succeeded", exitCode: 0, peakMemoryMb: 123, machine: "m1" });
  });

  it("marks a task with a non-zero exit as failed and does not retry it", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(j.id, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 3);
    await c.tick();
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "failed", exitCode: 3, attempt: 0 });
    expect((await c.api("alice", "GET", `/api/jobs/${j.id}`)).body.state).toBe("failed");
    expect((await c.api("alice", "GET", "/api/tasks?state=failed")).body).toHaveLength(1);
    expect(c.executor.workers.get("m1")!.tasks.size).toBe(1);
  });

  it("starts waiting tasks as soon as a task finishes", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 2 });
    c.slaim.store.setParams({ slowStartTasks: 10 });
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(3));
    c.enqueue(j.id, "m1");
    await c.slaim.dispatcher.settled();
    expect(await states(c, j.id)).toEqual(["running", "running", "pending"]);
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    expect(await states(c, j.id)).toEqual(["succeeded", "running", "running"]);
  });

  it("puts the running tasks of an unreachable worker back in the global queue, keeps its queue, and kills the old attempts when it returns", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(j.id, "m1");
    await c.slaim.dispatcher.settled();
    const m1 = c.executor.workers.get("m1")!;
    m1.reachable = false;
    await c.tick(); // one failed poll is not enough
    expect(await states(c, j.id)).toEqual(["running", "pending"]);
    await c.tick();
    expect(await states(c, j.id)).toEqual(["queued", "pending"]);
    expect((await c.api("alice", "GET", "/api/machines")).body[0]).toMatchObject({ status: "unreachable", queue: { tasks: 1, cores: 1 } });

    // Another machine takes the task over as a new attempt.
    await c.addMachine("m2");
    c.enqueue(j.id, "m2");
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", machine: "m2", attempt: 1 });
    expect(c.executor.workers.get("m2")!.tasks.has(dir("1-1"))).toBe(true);

    // m1 comes back: the old attempt, possibly still running there, is killed, and its queue goes on.
    m1.reachable = true;
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]);
    expect((await c.api("alice", "GET", "/api/machines")).body[0].status).toBe("ready");
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]); // only once
    expect((await c.api("alice", "GET", "/api/tasks/2")).body).toMatchObject({ state: "running", machine: "m1" });
  });

  it("puts a task whose process vanished without an exit code back in the global queue", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.workers.get("m1")!.tasks.clear(); // e.g. the worker rebooted
    await c.slaim.monitor.requestTick();
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "queued", attempt: 1, machine: null });
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", attempt: 1 });
    expect(c.executor.task(dir("1-1"))).toBeDefined();
  });

  it("puts a task whose start fails back in the global queue and stops using the machine until a probe succeeds", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const m1 = c.executor.workers.get("m1")!;
    const realStart = c.executor.startTask.bind(c.executor);
    let starts = 0;
    let broken = true;
    c.executor.startTask = async (target, spec) => {
      starts++;
      if (broken) throw new Error("disk full");
      return realStart(target, spec);
    };
    const machine = async () => (await c.api("alice", "GET", "/api/machines")).body[0];

    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "queued", attempt: 1, machine: null });
    expect(await machine()).toMatchObject({ status: "error", error: "starting task 1 failed: disk full" });

    // Put in the queue again, it waits; the first tick probes the machine (it answers), so the start is tried once more and fails again.
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect(starts).toBe(1);
    await c.tick();
    expect(starts).toBe(2);
    expect((await machine()).status).toBe("error");
    // From then on the machine is left alone: no start per tick.
    c.enqueue(1, "m1");
    for (let i = 0; i < 5; i++) await c.tick();
    expect(starts).toBe(2);
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "pending", attempt: 2, machine: "m1" });
    expect(m1.killed).toEqual([dir("1-0"), dir("1-1")]); // whatever a half-done start left behind

    // The admin fixes the machine and probes it: it is used again.
    broken = false;
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/probe")).body).toMatchObject({ status: "ready", error: null });
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", machine: "m1", attempt: 2 });
  });

  it("probes a machine in the error state again after a while, and keeps watching its tasks meanwhile", async () => {
    // Only the date is faked, and it stands still unless set: the reprobe window does not depend on how fast the test runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2027-03-01T06:00:00Z"));
      const c = testCluster({ monitor: { reprobeMinutes: 1 } });
      await c.addMachine("m1");
      await c.api("alice", "POST", "/api/jobs", job(1));
      c.enqueue(1, "m1");
      await c.slaim.dispatcher.settled();
      c.slaim.store.updateMachine("m1", { status: "error", error: "starting task 9 failed: boom" });
      await c.tick(); // probes at once and succeeds
      expect((await c.api("alice", "GET", "/api/machines")).body[0].status).toBe("ready");

      c.executor.workers.get("m1")!.probe.missingTools = ["tar"]; // the probe will fail now
      c.slaim.store.updateMachine("m1", { status: "error", error: "starting task 9 failed: boom" });
      c.executor.finish(dir("1-0"), 0);
      vi.setSystemTime(new Date("2027-03-01T06:00:59Z"));
      await c.tick(); // too soon for another probe, but the running task is still polled
      expect((await c.api("alice", "GET", "/api/tasks/1")).body.state).toBe("succeeded");
      expect((await c.api("alice", "GET", "/api/machines")).body[0]).toMatchObject({ status: "error", error: "starting task 9 failed: boom" });
      vi.setSystemTime(new Date("2027-03-01T06:01:01Z"));
      await c.tick(); // probed again: still broken, with the probe's message
      expect((await c.api("alice", "GET", "/api/machines")).body[0]).toMatchObject({ status: "error", error: "missing tools on the machine: tar" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a job: waiting tasks never start, running ones are killed", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(3));
    c.enqueue(j.id, "m1", 2);
    await c.slaim.dispatcher.settled();
    expect((await c.api("bob", "POST", `/api/jobs/${j.id}/cancel`)).status).toBe(403);
    const cancelled = await c.api("alice", "POST", `/api/jobs/${j.id}/cancel`);
    expect(cancelled.body).toMatchObject({ state: "cancelled", taskCounts: { cancelled: 3 } });
    expect((await c.api("alice", "GET", "/api/machines")).body[0].queue).toBeNull();
    await c.tick();
    expect(c.executor.workers.get("m1")!.killed).toEqual([dir("1-0")]);
    expect(c.executor.workers.get("m1")!.tasks.size).toBe(1);
    // The machine is free again for others.
    await c.api("bob", "POST", "/api/jobs", job(1));
    c.enqueue(2, "m1");
    await c.slaim.dispatcher.settled();
    expect((await c.api("bob", "GET", "/api/tasks/4")).body.state).toBe("running");
  });

  it("keeps a held job in the global queue until its owner starts it", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1, { hold: true }));
    await c.tick();
    expect(j.state).toBe("held");
    expect(await states(c, j.id)).toEqual(["queued"]);
    expect((await c.api("alice", "POST", `/api/jobs/${j.id}/start`)).body.state).toBe("queued");
    c.enqueue(j.id, "m1");
    expect((await c.api("alice", "GET", `/api/jobs/${j.id}`)).body.state).toBe("running");
  });
});

describe("races", () => {
  it("ignores a start that fails after the task was lost and started on another worker", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const realStart = c.executor.startTask.bind(c.executor);
    let failLateStart!: (e: Error) => void;
    c.executor.startTask = (target, spec) =>
      target.host === "m1" ? new Promise<boolean>((_, reject) => (failLateStart = reject)) : realStart(target, spec);

    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1"); // the start on m1 hangs
    expect(c.slaim.dispatcher.isStarting(dir("1-0"))).toBe(true);
    c.executor.workers.get("m1")!.reachable = false;
    await c.slaim.monitor.requestTick();
    await c.slaim.monitor.requestTick(); // m1 is unreachable now, the task lost
    await c.addMachine("m2");
    c.enqueue(1, "m2");
    const onM2 = { state: "running", machine: "m2", attempt: 1 };
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject(onM2);

    failLateStart(new Error("connection timed out"));
    await c.slaim.dispatcher.settled();
    // The second attempt is untouched, m2 is not blamed, and the first attempt will be cleaned up on m1.
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject(onM2);
    expect(c.slaim.dispatcher.isStarting(dir("1-0"))).toBe(false);
    expect(c.slaim.dispatcher.isStarting(dir("1-1"))).toBe(false);
    const machines = (await c.api("alice", "GET", "/api/machines")).body;
    expect(machines.map((m: any) => [m.name, m.status])).toEqual([["m1", "unreachable"], ["m2", "ready"]]);
    expect(c.slaim.store.pendingKills("m1")).toEqual([dir("1-0")]);
    expect(c.executor.task(dir("1-1"))).toBeDefined();
    c.executor.finish(dir("1-1"), 0);
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "succeeded", attempt: 1 });
  });

  it("keeps the kill of a job cancelled during a start until the start has been answered", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const m1 = c.executor.workers.get("m1")!;
    const realStart = c.executor.startTask.bind(c.executor);
    let deliver!: () => void;
    c.executor.startTask = async (target, spec) => {
      await new Promise<void>((r) => (deliver = r));
      return realStart(target, spec);
    };
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(j.id, "m1"); // the start is on its way
    await c.api("alice", "POST", `/api/jobs/${j.id}/cancel`);
    await c.slaim.monitor.requestTick();
    await c.slaim.monitor.requestTick();
    // The polls did not send the kill: there was nothing to kill yet. It is still pending.
    expect(m1.killed).toEqual([]);
    expect(c.slaim.store.pendingKills("m1")).toEqual([dir("1-0")]);

    deliver(); // now the task really starts on the worker
    await c.slaim.dispatcher.settled();
    expect(m1.tasks.get(dir("1-0"))!.status.state).toBe("running");
    await c.tick();
    expect(m1.killed).toEqual([dir("1-0")]);
    expect(m1.tasks.get(dir("1-0"))!.status.state).toBe("gone");
    expect(c.slaim.store.pendingKills("m1")).toEqual([]);
  });

  it("sends no start for a task that was cancelled while the start waited for a connection", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const realStart = c.executor.startTask.bind(c.executor);
    let connect!: () => void;
    c.executor.startTask = async (...args) => {
      await new Promise<void>((r) => (connect = r)); // all sessions to the worker are busy
      return realStart(...args);
    };
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(j.id, "m1");
    await c.api("alice", "POST", `/api/jobs/${j.id}/cancel`);
    connect();
    await c.tick();
    // Nothing ran, and that is nobody's fault.
    expect(c.executor.task(dir("1-0"))).toBeUndefined();
    expect(c.slaim.store.getMachine("m1")!.status).toBe("ready");
    expect(c.slaim.store.getTask(1)!).toMatchObject({ state: "cancelled", startedAt: null });
  });

  it("sends no start that waited for a connection while an admin drained the machine; it waits at its place in the queue", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 4 });
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("alice", "POST", "/api/jobs", job(1, { resources: { cores: 2, memoryMb: 1000 } }));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled(); // job 1 runs: 2 cores are free
    const realStart = c.executor.startTask.bind(c.executor);
    const connect: (() => void)[] = [];
    c.executor.startTask = async (...args) => {
      await new Promise<void>((r) => connect.push(r)); // all sessions to the worker are busy
      return realStart(...args);
    };
    await c.api("alice", "POST", "/api/jobs", job(1, { resources: { cores: 3, memoryMb: 1000 } }));
    c.enqueue(2, "m1"); // does not fit now
    await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(3, "m1"); // both fit: they start before job 2's
    expect(connect).toHaveLength(2);
    // While their starts wait, the agent puts job 4 at the end and moves job 2 behind it.
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(4, "m1"); // no room now
    c.slaim.store.reorder({ jobId: 2, machine: "m1", to: "back" });
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    for (const r of connect.splice(0).reverse()) r(); // the later one first
    await c.slaim.dispatcher.settled();
    expect(c.executor.workers.get("m1")!.tasks.size).toBe(1); // job 1's
    // Back at their places, ahead of what was put or moved behind them, as the agent left the queue.
    expect(await states(c, 3)).toEqual(["pending", "pending"]);
    const queue = c.slaim.store.queueOrder("m1", 10).runs.map((r) => [r.jobId, r.firstIndex, r.lastIndex]);
    expect(queue).toEqual([[3, 0, 1], [4, 0, 0], [2, 0, 0]]);
    // No two tasks share a place: paging a run at a time shows each once, in that order.
    const paged = [];
    for (let page = c.slaim.store.queueOrder("m1", 1); ; page = c.slaim.store.queueOrder("m1", 1, page.next!)) {
      paged.push(...page.runs.map((r) => [r.jobId, r.firstIndex, r.lastIndex]));
      if (page.next === null) break;
    }
    expect(paged).toEqual(queue);
    const places = c.slaim.store.listTasks({ machine: "m1", state: "pending", limit: 10 }).map((t) => t.queuePos);
    expect(new Set(places).size).toBe(4);
    expect(c.slaim.store.getMachine("m1")!.status).toBe("ready"); // nobody's fault

    c.executor.startTask = realStart;
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    await c.api("admin", "POST", "/api/admin/machines/m1/drain", { draining: false });
    await c.slaim.dispatcher.settled();
    // In the queue's order, as they fit: job 3's two and job 4's, then job 2's 3 cores wait.
    expect([await states(c, 3), await states(c, 4), await states(c, 2)]).toEqual([["running", "running"], ["running"], ["pending"]]);
  });

  it("sends no further start to a machine that a failed start has put in error", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const realStart = c.executor.startTask.bind(c.executor);
    const connect: (() => void)[] = [];
    let sent = 0;
    c.executor.startTask = async (target, spec, stillWanted) => {
      const first = connect.length === 0;
      await new Promise<void>((r) => connect.push(r));
      if (first) throw new Error("disk full");
      const went = await realStart(target, spec, stillWanted);
      if (went) sent++;
      return went;
    };
    await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(1, "m1");
    expect(connect).toHaveLength(2);
    connect[0]!();
    await vi.waitFor(() => expect(c.slaim.store.getMachine("m1")!.status).toBe("error"));
    connect[1]!();
    await c.slaim.dispatcher.settled();
    expect(sent).toBe(0);
    expect(c.slaim.store.getTask(1)).toMatchObject({ state: "queued", machine: null }); // the failed start: for the agent to place anew
    expect(c.slaim.store.getTask(2)).toMatchObject({ state: "pending", machine: "m1" }); // never sent: it waits in the queue
  });

  it("dates a measurement by when it was asked for, so a start answered meanwhile still counts", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const realPoll = c.executor.poll.bind(c.executor);
    let answer!: () => void;
    c.executor.poll = async (...args) => {
      const result = await realPoll(...args);
      await new Promise<void>((r) => (answer = r));
      return result;
    };
    const ticked = c.slaim.monitor.requestTick(); // the worker is measured, the answer is on its way
    await new Promise((r) => setTimeout(r, 5));
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled(); // the task started after the measurement was taken
    answer();
    await ticked;
    const task = c.slaim.store.getTask(1)!;
    expect(c.slaim.store.getMachine("m1")!.measuredAt).toBeLessThan(task.startedAt!);
  });

  it("tracks every outstanding start, also of an earlier attempt of the same task", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const realStart = c.executor.startTask.bind(c.executor);
    const finish: Record<string, () => void> = {};
    c.executor.startTask = async (target, spec) => {
      await new Promise<void>((r) => (finish[spec.runDir] = r));
      return realStart(target, spec);
    };
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1"); // attempt 0 starts on m1 and hangs
    c.slaim.store.loseTask({ id: 1, attempt: 0 }, { kill: true }); // lost meanwhile
    await c.addMachine("m2");
    c.enqueue(1, "m2"); // attempt 1 starts on m2 and hangs too
    expect(c.slaim.dispatcher.isStarting(dir("1-0"))).toBe(true);
    expect(c.slaim.dispatcher.isStarting(dir("1-1"))).toBe(true);
    expect([c.slaim.dispatcher.startingOn("m1"), c.slaim.dispatcher.startingOn("m2")]).toEqual([1, 1]);

    // m1 cannot be removed while the old start may still land there.
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    c.slaim.store.clearKills("m1", [dir("1-0")]);
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(409);

    // Shutdown waits for both.
    let settled = false;
    const all = c.slaim.dispatcher.settled().then(() => (settled = true));
    finish[dir("1-1")]!();
    await new Promise((r) => setTimeout(r, 10));
    expect(settled).toBe(false);
    expect(c.slaim.dispatcher.isStarting(dir("1-0"))).toBe(true);
    finish[dir("1-0")]!();
    await all;
    expect(c.slaim.store.pendingKills("m1")).toEqual([dir("1-0")]); // the stray first attempt is cleaned up
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", machine: "m2", attempt: 1 });
  });

  it("marks a machine unreachable and puts its tasks back in the global queue in one step, and repairs a half-done state", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    const m1 = c.executor.workers.get("m1")!;
    m1.reachable = false;
    await c.tick();

    // Losing the second task fails: nothing of the step may remain.
    const addKill = c.slaim.store.addKill.bind(c.slaim.store);
    c.slaim.store.addKill = (machine, attempt) => {
      if (attempt === dir("2-0")) throw new Error("disk full");
      addKill(machine, attempt);
    };
    await c.tick().catch(() => {});
    expect(c.slaim.store.getMachine("m1")!.status).toBe("ready");
    expect(c.slaim.store.listTasks({ jobId: 1, limit: 10 }).map((t) => t.state)).toEqual(["running", "running"]);
    c.slaim.store.addKill = addKill;
    await c.tick();
    expect(c.slaim.store.getMachine("m1")!.status).toBe("unreachable");
    expect(c.slaim.store.listTasks({ jobId: 1, limit: 10 }).map((t) => t.state)).toEqual(["queued", "queued"]);

    // A database left by an older head that crashed between the two writes:
    // unreachable, but a task still marked running there. The next failed poll puts it back.
    c.enqueue(1, "m1", 1);
    c.slaim.store.startTask(1);
    expect(c.slaim.store.getTask(1)!.state).toBe("running");
    await c.tick();
    expect(c.slaim.store.getTask(1)).toMatchObject({ state: "queued", machine: null, attempt: 2 });
  });

  it("drops late probe and poll results of a machine that was removed and registered anew", async () => {
    const c = testCluster({ monitor: { unreachableAfterPolls: 1 } });
    await c.addMachine("m1"); // 8 cores, host "m1"
    c.executor.addWorker("elsewhere", { cores: 4 });
    const old = c.executor.workers.get("m1")!;
    const replace = async () => {
      expect((await c.api("admin", "POST", "/api/admin/machines/m1/drain")).status).toBe(200);
      expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(200);
      const added = await c.api("admin", "POST", "/api/admin/machines", { name: "m1", host: "elsewhere" });
      expect(added.body).toMatchObject({ status: "ready", cores: 4, host: "elsewhere" });
    };
    /** Makes the next call of `method` to the old host wait until released. */
    const delayNext = (method: "poll" | "probe") => {
      const real = c.executor[method].bind(c.executor) as (...args: any[]) => Promise<any>;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      (c.executor as any)[method] = async (...args: any[]) => {
        (c.executor as any)[method] = real;
        await gate;
        return real(...args);
      };
      return release;
    };

    // A poll of the old machine answers after the replacement: its numbers are not the new machine's.
    old.load1 = 7.7;
    let release = delayNext("poll");
    const tick = c.slaim.monitor.requestTick();
    await replace();
    release();
    await tick;
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ host: "elsewhere", load1: 0, cores: 4, status: "ready" });

    // The same for a poll that fails late: the new machine is not blamed.
    await replace();
    release = delayNext("poll");
    const failing = c.slaim.monitor.requestTick();
    c.executor.workers.get("elsewhere")!.reachable = false;
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await c.api("admin", "DELETE", "/api/admin/machines/m1");
    c.executor.workers.get("elsewhere")!.reachable = true;
    await c.api("admin", "POST", "/api/admin/machines", { name: "m1", host: "m1" });
    c.executor.workers.get("elsewhere")!.reachable = false;
    release();
    await failing;
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ host: "m1", status: "ready", error: null });
    c.executor.workers.get("elsewhere")!.reachable = true;

    // A probe by hand that answers after the replacement is reported as such and changes nothing.
    release = delayNext("probe");
    const probe = c.api("admin", "POST", "/api/admin/machines/m1/probe");
    await new Promise((r) => setTimeout(r, 5));
    await replace();
    release();
    const late = await probe;
    expect(late.status).toBe(409);
    expect(late.body.error).toContain("removed or changed while it was being probed");
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ host: "elsewhere", cores: 4, status: "ready" });
  });

  it("never polls a worker twice at once, however many ticks are requested", async () => {
    const c = testCluster({ monitor: { unreachableAfterPolls: 3 } });
    await c.addMachine("m1");
    const { body: a } = await c.api("alice", "POST", "/api/jobs", job(1));
    const { body: b } = await c.api("bob", "POST", "/api/jobs", { ...job(1), tasks: [{ command: "./other" }] });
    c.enqueue(a.id, "m1");
    c.enqueue(b.id, "m1");
    await c.slaim.dispatcher.settled();

    const realPoll = c.executor.poll.bind(c.executor);
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let active = 0;
    let most = 0;
    let polls = 0;
    c.executor.poll = async (...args) => {
      polls++;
      most = Math.max(most, ++active);
      await gate;
      active--;
      return realPoll(...args);
    };

    const first = c.slaim.monitor.requestTick(); // waits at the gate
    await c.api("alice", "POST", `/api/jobs/${a.id}/cancel`); // both cancellations ask for a tick
    await c.api("bob", "POST", `/api/jobs/${b.id}/cancel`);
    const later = [c.slaim.monitor.requestTick(), c.slaim.monitor.requestTick()];
    open();
    await Promise.all([first, ...later]); // all requests during a poll share one follow-up
    expect({ polls, most }).toEqual({ polls: 2, most: 1 });
    expect(c.executor.workers.get("m1")!.killed.sort()).toEqual([dir("1-0"), dir("2-0", 2, "bob")]);

    // Failed polls are counted once per tick, not once per request.
    c.executor.workers.get("m1")!.reachable = false;
    await Promise.all([1, 2, 3, 4].map(() => c.slaim.monitor.requestTick()));
    expect(polls).toBe(4);
    expect((await c.api("alice", "GET", "/api/machines")).body[0].status).toBe("ready"); // 2 failures < 3
    await c.slaim.monitor.requestTick();
    expect((await c.api("alice", "GET", "/api/machines")).body[0].status).toBe("unreachable");
    await c.slaim.monitor.stop();
    await c.slaim.monitor.requestTick(); // after stop: nothing
    expect(polls).toBe(5);
  });

  it("goes on polling and scheduling while one worker hangs", async () => {
    const c = testCluster({ monitor: { pollIntervalSeconds: 0.05 } });
    await c.addMachine("hangs", { cores: 1 });
    await c.addMachine("works", { cores: 1 });
    const realPoll = c.executor.poll.bind(c.executor);
    let giveUp!: () => void;
    const hanging = new Promise<void>((_, reject) => (giveUp = () => reject(new Error("timed out"))));
    const polls: Record<string, number> = { hangs: 0, works: 0 };
    c.executor.poll = async (target, ...rest) => {
      polls[target.host]!++;
      if (target.host === "hangs") await hanging;
      return realPoll(target, ...rest);
    };
    await c.api("alice", "POST", "/api/jobs", job(3));
    c.enqueue(1, "hangs", 1);
    c.enqueue(1, "works");
    await c.slaim.dispatcher.settled();
    const task = (id: number) => c.slaim.store.getTask(id)!;
    expect([1, 2, 3].map((id) => [task(id).state, task(id).machine])).toEqual([["running", "hangs"], ["running", "works"], ["pending", "works"]]);

    c.slaim.monitor.start();
    c.executor.finish(dir("2-0"), 0);
    await vi.waitFor(() => expect(task(3)).toMatchObject({ state: "running", machine: "works" }), 5000);
    expect(task(2).state).toBe("succeeded");
    expect(polls.hangs).toBe(1); // never a second one at once
    expect(polls.works).toBeGreaterThan(5);
    expect(c.slaim.store.getMachine("hangs")!.status).toBe("ready"); // no answer yet is no failure yet

    giveUp(); // it fails from now on
    await vi.waitFor(() => expect(c.slaim.store.getMachine("hangs")!.status).toBe("unreachable"), 5000);
    expect(task(1)).toMatchObject({ state: "queued", attempt: 1 });
    await c.slaim.stop();
  });

  /** Holds the polls of each worker until it is released. */
  const holdPolls = (c: TestCluster, ...hosts: string[]) => {
    const real = c.executor.poll.bind(c.executor);
    const open = new Map<string, () => void>();
    const gates = new Map(hosts.map((h) => [h, new Promise<void>((resolve) => open.set(h, resolve))]));
    c.executor.poll = async (target, ...rest) => {
      await gates.get(target.host);
      return real(target, ...rest);
    };
    return (host: string) => open.get(host)!();
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("does not schedule before a worker has answered, and then does not wait for the others", async () => {
    const c = testCluster();
    for (const name of ["m1", "m2"]) await c.addMachine(name);
    const release = holdPolls(c, "m1", "m2");
    const schedule = vi.spyOn(c.slaim.dispatcher, "schedule");
    let ticked = false;
    const tick = c.slaim.monitor.requestTick().then(() => (ticked = true));
    await sleep(1300);
    expect(schedule).not.toHaveBeenCalled();
    release("m1");
    await vi.waitFor(() => expect(schedule).toHaveBeenCalledTimes(1), 3000);
    expect(ticked).toBe(false);
    release("m2");
    await tick;
    expect(schedule).toHaveBeenCalledTimes(2);
  });

  it("leaves time between slow scheduling passes, also when the last answer comes right after one", async () => {
    const c = testCluster();
    for (const name of ["m1", "m2"]) await c.addMachine(name);
    const release = holdPolls(c, "m2");
    const passes: { began: number; ended: number }[] = [];
    vi.spyOn(c.slaim.dispatcher, "schedule").mockImplementation(() => {
      const began = performance.now();
      while (performance.now() < began + 100);
      passes.push({ began, ended: performance.now() });
      release("m2"); // answers as soon as the first pass is over
    });
    await c.slaim.monitor.requestTick();
    expect(passes).toHaveLength(2);
    expect(passes[1]!.began - passes[0]!.ended).toBeGreaterThan(890); // nine times as long, less the timer's rounding
  });

  it("runs what depends on the time also without any machine, and nothing after it has stopped", async () => {
    const c = testCluster();
    const schedule = vi.spyOn(c.slaim.dispatcher, "schedule");
    await c.slaim.monitor.requestTick();
    expect(schedule).toHaveBeenCalledTimes(1);
    const pending = c.slaim.monitor.requestTick();
    await c.slaim.monitor.stop();
    await pending; // it does not wait for a pass that will not come
    await sleep(50);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  it("serves the answers of many workers with one scheduling pass", async () => {
    const c = testCluster();
    for (const name of ["m1", "m2", "m3"]) await c.addMachine(name);
    const schedule = vi.spyOn(c.slaim.dispatcher, "schedule");
    await c.slaim.monitor.requestTick();
    expect(schedule).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 1200)); // none is left over
    expect(schedule).toHaveBeenCalledTimes(1);
  });
});

describe("memory learning end to end", () => {
  it("slow-starts an unknown command, then opens up with the observed peak", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 16, memoryMb: 16000 });
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(10));
    c.enqueue(j.id, "m1");
    await c.slaim.dispatcher.settled();
    const count = async (state: string) => (await states(c, j.id)).filter((s: string) => s === state).length;
    expect(await count("running")).toBe(2);

    // The first task peaks at 4000 MB against 1000 declared: 4800 MB are booked per task from now on.
    c.executor.finish(dir("1-0"), 0, 4000);
    await c.tick();
    expect(await count("running")).toBe(3); // 3 × 4800 ≤ 16000
    // The machine view shows both what was declared and what the scheduler books.
    const [m1] = (await c.api("alice", "GET", "/api/machines")).body;
    expect(m1).toMatchObject({ runningTasks: 3, usedMemoryMb: 3000, scheduledMemoryMb: 14400, capacity: { cores: 16, memoryMb: 16000, gpus: 0 } });

    const memory = (await c.api("alice", "GET", "/api/memory")).body;
    expect(memory).toEqual([
      { jobId: j.id, user: "alice", fingerprint: "./sim --seed _", declaredMb: 1000, observedPeakMb: 4000, tasks: 1, liveTasks: 9, scheduledMb: 4800, mismatch: "over" },
    ]);
    // "Scheduled" is the scheduler's own figure: a higher peak seen later raises it for the tasks still to run...
    c.executor.finish(dir("2-0"), 0, 6000);
    await c.tick();
    expect((await c.api("alice", "GET", "/api/memory")).body[0]).toMatchObject({ observedPeakMb: 6000, scheduledMb: 7200 });
    // ...and once no task of the group is left to run, there is nothing scheduled.
    await c.api("alice", "POST", `/api/jobs/${j.id}/cancel`);
    expect((await c.api("alice", "GET", "/api/memory")).body[0]).toMatchObject({ liveTasks: 0, scheduledMb: null, mismatch: "over" });
  });

  it("shows the learned peak for a group that waits with nothing running, as the scheduler books it", async () => {
    const c = testCluster();
    // Room for a 1000 MB task, but not for the 4800 MB the scheduler books once it saw a 4000 MB peak.
    await c.addMachine("m1", { cores: 1, memoryMb: 4000 });
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(2));
    c.enqueue(j.id, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 0, 4000);
    await c.tick();
    expect(await states(c, j.id)).toEqual(["succeeded", "pending"]);
    expect((await c.api("alice", "GET", "/api/memory")).body).toMatchObject([{ observedPeakMb: 4000, liveTasks: 1, scheduledMb: 4800 }]);
  });

  it("does not call a command over-declared when its tasks were too short to be measured", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 0, 0);
    await c.tick();
    expect((await c.api("alice", "GET", "/api/memory")).body).toMatchObject([{ observedPeakMb: 0, mismatch: null }]);
    // A peak that was measured and is small is flagged.
    await c.api("alice", "POST", "/api/jobs", job(1, { tasks: [{ command: "./small" }] }));
    c.enqueue(2, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("2-0", 2), 0, 100);
    await c.tick();
    expect((await c.api("alice", "GET", "/api/memory")).body.map((g: any) => g.mismatch).sort()).toEqual([null, "under"]);
  });

  it("books by arguments: a command's own peak once it has finished, also in a later job; its environment counts", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 16, memoryMb: 64000 });
    const submit = async (tasks: unknown[]) => {
      const { body } = await c.api("alice", "POST", "/api/jobs", { resources: { cores: 1 }, tasks });
      c.enqueue(body.id, "m1");
      await c.slaim.dispatcher.settled();
      return body.id as number;
    };
    const large = { command: "./sim --size 10000", resources: { memoryMb: 8000 } };
    const small = { command: "./sim --size 100", resources: { memoryMb: 500 } };
    await submit([large, small]);
    c.executor.finish(dir("1-0"), 0, 8000);
    c.executor.finish(dir("2-0"), 0, 1000);
    await c.tick();

    const scheduled = async () => (await c.api("alice", "GET", "/api/machines")).body[0].scheduledMemoryMb;
    const second = await submit([small]);
    expect(await scheduled()).toBe(1200); // its own 1000 MB, not the large one's 8000
    await c.api("alice", "POST", `/api/jobs/${second}/cancel`);
    await c.tick();
    await submit([{ ...small, env: { MODE: "other" } }]);
    expect(await scheduled()).toBe(1200); // not measured: 500 × the worst overrun, 2, × 1.2
    await c.api("alice", "POST", "/api/jobs/3/cancel");
    await c.tick();
    await submit([{ ...small, env: { MODE: "other" }, resources: { memoryMb: 2000 } }, { ...small, resources: { memoryMb: 900 } }]);
    expect(await scheduled()).toBe(4800 + 1200);
    // One row for each declared memory.
    const groups = (await c.api("alice", "GET", "/api/memory")).body.filter((g: any) => g.jobId === 1);
    expect(groups.map((g: any) => [g.declaredMb, g.observedPeakMb]).sort((a: number[], b: number[]) => a[0]! - b[0]!)).toEqual([[500, 1000], [8000, 8000]]);
  });

  it("goes by a command's own peak only if it succeeded and was measured, else by its program's", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 16, memoryMb: 64000 });
    const run = async (size: number, exitCode: number, peakMb: number) => {
      const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1, { tasks: [{ command: `./sim --size ${size}` }] }));
      c.enqueue(j.id, "m1");
      await c.slaim.dispatcher.settled();
      const booked = (await c.api("alice", "GET", "/api/machines")).body[0].scheduledMemoryMb;
      c.executor.finish(dir(`${j.id}-0`, j.id), exitCode, peakMb);
      await c.tick();
      return booked;
    };
    await run(1, 0, 4000); // the program is known to use four times the 1000 MB declared
    expect(await run(2, 1, 20)).toBe(4800); // crashes at once...
    expect(await run(2, 0, 0)).toBe(4800); // ...which says nothing about the next try; too short to be measured...
    expect(await run(2, 0, 1500)).toBe(4800); // ...and neither does that
    expect(await run(2, 0, 1500)).toBe(1800); // now it is known
  });

  it("knows a command from an earlier job", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 0, 500);
    await c.tick();
    const { body: second } = await c.api("bob", "POST", "/api/jobs", job(6));
    c.enqueue(second.id, "m1");
    await c.slaim.dispatcher.settled();
    expect((await states(c, second.id)).filter((s: string) => s === "running")).toHaveLength(6);
  });
});

describe("restart", () => {
  it("reconciles with the workers: running tasks are kept, finished ones recorded, vanished ones put back in the global queue", async () => {
    const dataDir = tempDir();
    const executor = new FakeExecutor();
    const first = testCluster({ dataDir, executor });
    await first.addMachine("m1");
    first.slaim.store.setParams({ slowStartTasks: 10 });
    await first.api("alice", "POST", "/api/jobs", job(4, { hold: true }));
    await first.api("alice", "POST", "/api/jobs/1/start");
    first.enqueue(1, "m1");
    await first.slaim.dispatcher.settled();
    await first.slaim.stop();

    // While the head is down: task 1 keeps running, task 2 succeeds, task 3 fails, task 4 dies with a reboot.
    executor.finish(dir("2-0"), 0, 50);
    executor.finish(dir("3-0"), 1, 60);
    executor.workers.get("m1")!.tasks.delete(dir("4-0"));

    const second = testCluster({ dataDir, executor });
    expect(await states(second, 1)).toEqual(["running", "running", "running", "running"]);
    await second.tick(); // what `start` does first
    const tasks = (await second.api("alice", "GET", "/api/jobs/1/tasks")).body;
    expect(tasks.map((t: any) => [t.state, t.attempt])).toEqual([
      ["running", 0],
      ["succeeded", 0],
      ["failed", 0],
      ["queued", 1],
    ]);
    second.enqueue(1, "m1");
    await second.slaim.dispatcher.settled();
    // Task 1 was not started a second time.
    expect([...executor.workers.get("m1")!.tasks.keys()].sort()).toEqual([dir("1-0"), dir("2-0"), dir("3-0"), dir("4-1")]);
    await second.slaim.stop();
  });
});

describe("machines", () => {
  it("drains and removes a machine; what waits in its queue goes back to the global queue", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(409); // not draining
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/drain")).body.draining).toBe(true);
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(409); // a task is running

    // A draining machine starts nothing from its queue.
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(2, "m1");
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/2")).body).toMatchObject({ state: "pending", machine: "m1" });

    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/2")).body.state).toBe("pending");
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(200);
    expect((await c.api("admin", "GET", "/api/machines")).body).toEqual([]);
    expect((await c.api("alice", "GET", "/api/tasks/2")).body).toMatchObject({ state: "queued", machine: null });
  });

  it("tells the agent of the tasks that a removed machine's queue gives back, also of a job beyond those its state lists", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const events: unknown[] = [];
    c.slaim.policy.emit = (e) => void events.push(e);
    // The oldest of 201 jobs, beyond the 200 newest that the agent's state lists.
    for (let i = 0; i < 201; i++) c.slaim.store.createJob({ ...newJob(3), user: "alice" });
    expect(c.slaim.store.listJobs({ state: "unfinished", limit: 200 }).map((j) => j.id)).not.toContain(1);
    c.slaim.store.enqueue({ machine: "m1", jobId: 1, count: 3, fit: anySize });
    c.slaim.store.enqueue({ machine: "m1", jobId: 201, count: 1, fit: anySize });
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    events.length = 0;
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(200);
    expect(events).toEqual([
      { type: "tasks_queued", jobId: 1, tasks: 3 },
      { type: "tasks_queued", jobId: 201, tasks: 1 },
      { type: "machine_changed", machine: "m1", status: "removed" },
    ]);
  });

  it("measures a machine when probing it, and gives a machine that is busy no tasks", async () => {
    const c = testCluster();
    const busy = c.executor.addWorker("busy", { cores: 8 });
    busy.load1 = 8.4; // somebody uses it outside slaim
    busy.freeMemoryMb = 12_000;
    const added = (await c.api("admin", "POST", "/api/admin/machines", { name: "busy" })).body;
    expect(added).toMatchObject({ status: "ready", load1: 8.4, freeMemoryMb: 12_000 });
    expect(added.measuredAt).toBeGreaterThan(0);
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "busy");
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body.state).toBe("pending");

    // A probe by hand refreshes the measurement.
    busy.load1 = 0.3;
    expect((await c.api("admin", "POST", "/api/admin/machines/busy/probe")).body.load1).toBe(0.3);
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body.state).toBe("running");

    // A machine that was never measured is not used, whatever its state says.
    c.executor.addWorker("fresh");
    c.slaim.store.addMachine({ name: "fresh", host: "fresh", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    c.slaim.store.updateMachine("fresh", { status: "ready", os: "linux", arch: "x86_64", cores: 8, memoryMb: 16000, gpus: 0, freeDiskMb: 1000 });
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(2, "fresh");
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/2")).body).toMatchObject({ state: "pending", machine: "fresh" });
  });

  it("keeps a machine out of use after a failed start until a probe succeeds, across an outage", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const m1 = c.executor.workers.get("m1")!;
    const realStart = c.executor.startTask.bind(c.executor);
    let broken = true;
    c.executor.startTask = async (target, spec) => {
      if (broken) throw new Error("no space left on device");
      return realStart(target, spec);
    };
    const status = async () => (await c.api("alice", "GET", "/api/machines")).body[0].status;
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    expect(await status()).toBe("error");
    c.enqueue(1, "m1"); // the task waits in the machine's queue

    m1.reachable = false; // an outage
    await c.tick();
    await c.tick();
    expect(await status()).toBe("unreachable");

    m1.reachable = true; // it answers polls again, but the probe still fails
    m1.probe.missingTools = ["curl"];
    await c.tick();
    expect((await c.api("alice", "GET", "/api/machines")).body[0]).toMatchObject({ status: "error", error: "missing tools on the machine: curl" });
    broken = false;
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body.state).toBe("pending"); // still not used

    m1.probe.missingTools = [];
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/probe")).body.status).toBe("ready");
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", machine: "m1" });
  });

  it("does not remove a machine that still has tasks to kill, unless forced", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(j.id, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.workers.get("m1")!.reachable = false; // the kill cannot be delivered
    await c.api("alice", "POST", `/api/jobs/${j.id}/cancel`);
    await c.tick();
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");

    const refused = await c.api("admin", "DELETE", "/api/admin/machines/m1");
    expect(refused.status).toBe(409);
    expect(refused.body.error).toContain("1 cancelled or lost tasks may still be running");
    expect(c.slaim.store.pendingKills("m1")).toEqual([dir("1-0")]);

    // Once the machine answers, the kill is delivered and the machine can go.
    c.executor.workers.get("m1")!.reachable = true;
    await c.tick();
    expect(c.executor.workers.get("m1")!.killed).toEqual([dir("1-0")]);
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(200);

    // A machine that is gone for good is removed by force; its pending kills are dropped.
    await c.addMachine("m2");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(2, "m2");
    await c.slaim.dispatcher.settled();
    c.executor.workers.get("m2")!.reachable = false;
    await c.tick();
    await c.tick(); // unreachable: the task is lost, a kill is pending
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m2")).status).toBe(409);
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m2?force=true")).status).toBe(200);
    expect(c.slaim.store.pendingKills("m2")).toEqual([]);
    c.slaim.store.addKill("m2", dir("9-0")); // a late kill for the removed machine is not kept
    expect(c.slaim.store.pendingKills("m2")).toEqual([]);
  });

  it("applies caps and reports a failed probe", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 8 }, { capCores: 3, labels: ["small"] });
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("alice", "POST", "/api/jobs", job(5));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    const [m1] = (await c.api("alice", "GET", "/api/machines")).body;
    expect(m1).toMatchObject({ queue: { tasks: 2, cores: 2 }, runningTasks: 3, usedCores: 3, capCores: 3, cores: 8, labels: ["small"], capacity: { cores: 3, memoryMb: 16384 } });

    const bad = await c.api("admin", "POST", "/api/admin/machines", { name: "ghost" });
    expect(bad.body).toMatchObject({ status: "unprobed", error: "cannot reach ghost" });
    c.executor.addWorker("ghost", { missingTools: ["curl"] });
    const still = await c.api("admin", "POST", "/api/admin/machines/ghost/probe");
    expect(still.body).toMatchObject({ status: "unprobed", error: "missing tools on the machine: curl" });
    c.executor.workers.get("ghost")!.probe.missingTools = [];
    expect((await c.api("admin", "POST", "/api/admin/machines/ghost/probe")).body).toMatchObject({ status: "ready", error: null });
  });

  it("tells the policy engine of a job whose tasks have waited long in a machine's queue, once in each such time", async () => {
    // Only the date is faked, and it stands still unless set: the waits do not depend on how fast the test runs.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const at = (time: string) => vi.setSystemTime(new Date(`2027-03-01T${time}Z`));
      at("06:00:00");
      const c = testCluster({ monitor: { longWaitMinutes: 10 } });
      await c.addMachine("m1");
      await c.api("admin", "POST", "/api/admin/machines/m1/drain");
      const events: string[] = [];
      c.slaim.policy.emit = (e) => void events.push(e.type);
      await c.api("alice", "POST", "/api/jobs", job(1));
      at("06:30:00");
      await c.tick();
      expect(events).not.toContain("job_waiting_long"); // in the global queue it waits for the agent, not for a machine
      c.enqueue(1, "m1"); // the machine is draining: the task waits there
      at("06:39:59");
      await c.tick();
      expect(events).not.toContain("job_waiting_long");
      at("06:40:01");
      await c.tick();
      expect(events.filter((e) => e === "job_waiting_long")).toHaveLength(1);
      at("06:49:59");
      await c.tick();
      expect(events.filter((e) => e === "job_waiting_long")).toHaveLength(1);
      at("06:50:02");
      await c.tick();
      expect(events.filter((e) => e === "job_waiting_long")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
