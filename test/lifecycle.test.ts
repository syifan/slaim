import { describe, expect, it } from "vitest";
import { FakeExecutor } from "../src/executor/fake.ts";
import { job, tempDir, testCluster } from "./helpers.ts";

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
    await c.slaim.dispatcher.settled();
    expect(await states(c, submitted.id)).toEqual(["running", "running"]);

    const started = c.executor.task("1-0")!;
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

    c.executor.finish("1-0", 0, 123);
    await c.tick();
    expect((await c.api("alice", "GET", `/api/jobs/${submitted.id}`)).body).toMatchObject({
      state: "running",
      taskCounts: { succeeded: 1, running: 1 },
    });
    c.executor.finish("2-0", 0, 200);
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
    await c.slaim.dispatcher.settled();
    c.executor.finish("1-0", 3);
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
    await c.slaim.dispatcher.settled();
    expect(await states(c, j.id)).toEqual(["running", "running", "pending"]);
    c.executor.finish("1-0", 0);
    await c.tick();
    expect(await states(c, j.id)).toEqual(["succeeded", "running", "running"]);
  });

  it("requeues the tasks of an unreachable worker and kills the old attempts when it returns", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.dispatcher.settled();
    const m1 = c.executor.workers.get("m1")!;
    m1.reachable = false;
    await c.tick(); // one failed poll is not enough
    expect(await states(c, j.id)).toEqual(["running"]);
    await c.tick();
    expect(await states(c, j.id)).toEqual(["lost"]);
    expect((await c.api("alice", "GET", "/api/machines")).body[0].status).toBe("unreachable");

    // Another machine takes the task over as a new attempt.
    await c.addMachine("m2");
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", machine: "m2", attempt: 1 });
    expect(c.executor.workers.get("m2")!.tasks.has("1-1")).toBe(true);

    // m1 comes back: the old attempt, possibly still running there, is killed.
    m1.reachable = true;
    await c.tick();
    expect(m1.killed).toEqual(["1-0"]);
    expect((await c.api("alice", "GET", "/api/machines")).body[0].status).toBe("ready");
    await c.tick();
    expect(m1.killed).toEqual(["1-0"]); // only once
  });

  it("requeues a task whose process vanished without an exit code", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.dispatcher.settled();
    c.executor.workers.get("m1")!.tasks.clear(); // e.g. the worker rebooted
    await c.slaim.monitor.tick();
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", attempt: 1 });
    expect(c.executor.task("1-1")).toBeDefined();
  });

  it("requeues a task whose start fails and stops using the machine until a probe succeeds", async () => {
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
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "lost", attempt: 1, machine: null });
    expect(await machine()).toMatchObject({ status: "error", error: "starting task 1 failed: disk full" });

    // The first tick probes the machine (it answers), so the start is tried once more and fails again.
    await c.tick();
    expect(starts).toBe(2);
    expect((await machine()).status).toBe("error");
    // From then on the machine is left alone: no start per tick.
    for (let i = 0; i < 5; i++) await c.tick();
    expect(starts).toBe(2);
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "lost", attempt: 2 });
    expect(m1.killed).toEqual(["1-0", "1-1"]); // whatever a half-done start left behind

    // The admin fixes the machine and probes it: it is used again.
    broken = false;
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/probe")).body).toMatchObject({ status: "ready", error: null });
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "running", machine: "m1", attempt: 2 });
  });

  it("probes a machine in the error state again after a while, and keeps watching its tasks meanwhile", async () => {
    const c = testCluster({ config: { monitor: { reprobeMinutes: 0.0005 } } }); // 30 ms
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.dispatcher.settled();
    c.slaim.store.updateMachine("m1", { status: "error", error: "starting task 9 failed: boom" });
    await c.tick(); // probes at once and succeeds
    expect((await c.api("alice", "GET", "/api/machines")).body[0].status).toBe("ready");

    c.executor.workers.get("m1")!.probe.missingTools = ["tar"]; // the probe will fail now
    c.slaim.store.updateMachine("m1", { status: "error", error: "starting task 9 failed: boom" });
    c.executor.finish("1-0", 0);
    await c.tick(); // too soon for another probe, but the running task is still polled
    expect((await c.api("alice", "GET", "/api/tasks/1")).body.state).toBe("succeeded");
    expect((await c.api("alice", "GET", "/api/machines")).body[0]).toMatchObject({ status: "error", error: "starting task 9 failed: boom" });
    await new Promise((r) => setTimeout(r, 40));
    await c.tick(); // probed again: still broken, with the probe's message
    expect((await c.api("alice", "GET", "/api/machines")).body[0]).toMatchObject({ status: "error", error: "missing tools on the machine: tar" });
  });

  it("cancels a job: waiting tasks never start, running ones are killed", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 1 });
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(2));
    await c.slaim.dispatcher.settled();
    expect((await c.api("bob", "POST", `/api/jobs/${j.id}/cancel`)).status).toBe(403);
    const cancelled = await c.api("alice", "POST", `/api/jobs/${j.id}/cancel`);
    expect(cancelled.body).toMatchObject({ state: "cancelled", taskCounts: { cancelled: 2 } });
    await c.tick();
    expect(c.executor.workers.get("m1")!.killed).toEqual(["1-0"]);
    expect(c.executor.workers.get("m1")!.tasks.size).toBe(1);
    // The machine is free again for others.
    await c.api("bob", "POST", "/api/jobs", job(1));
    await c.slaim.dispatcher.settled();
    expect((await c.api("bob", "GET", "/api/tasks/3")).body.state).toBe("running");
  });

  it("does not start a held job until it is released", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1, { hold: true }));
    await c.tick();
    expect(j.state).toBe("held");
    expect(await states(c, j.id)).toEqual(["pending"]);
    expect((await c.api("alice", "POST", `/api/jobs/${j.id}/start`)).body.state).toBe("running");
  });
});

describe("memory learning end to end", () => {
  it("slow-starts an unknown command, then opens up with the observed peak", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 16, memoryMb: 16000 });
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(10));
    await c.slaim.dispatcher.settled();
    const count = async (state: string) => (await states(c, j.id)).filter((s: string) => s === state).length;
    expect(await count("running")).toBe(2);

    // The first task peaks at 4000 MB against 1000 declared: 4800 MB are booked per task from now on.
    c.executor.finish("1-0", 0, 4000);
    await c.tick();
    expect(await count("running")).toBe(3); // 3 × 4800 ≤ 16000

    const memory = (await c.api("alice", "GET", "/api/memory")).body;
    expect(memory).toEqual([
      { jobId: j.id, user: "alice", fingerprint: "./sim --seed _", declaredMb: 1000, observedPeakMb: 4000, tasks: 1, scheduledMb: 4800, mismatch: "over" },
    ]);
  });

  it("knows a command from an earlier job", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.dispatcher.settled();
    c.executor.finish("1-0", 0, 500);
    await c.tick();
    const { body: second } = await c.api("bob", "POST", "/api/jobs", job(6));
    await c.slaim.dispatcher.settled();
    expect((await states(c, second.id)).filter((s: string) => s === "running")).toHaveLength(6);
  });
});

describe("restart", () => {
  it("reconciles with the workers: running tasks are kept, finished ones recorded, vanished ones requeued", async () => {
    const dataDir = tempDir();
    const executor = new FakeExecutor();
    const first = testCluster({ dataDir, executor });
    await first.addMachine("m1");
    first.slaim.store.setParams({ slowStartTasks: 10 });
    await first.api("alice", "POST", "/api/jobs", job(4, { hold: true }));
    await first.api("alice", "POST", "/api/jobs/1/start");
    await first.slaim.dispatcher.settled();
    await first.slaim.stop();

    // While the head is down: task 1 keeps running, task 2 succeeds, task 3 fails, task 4 dies with a reboot.
    executor.finish("2-0", 0, 50);
    executor.finish("3-0", 1, 60);
    executor.workers.get("m1")!.tasks.delete("4-0");

    const second = testCluster({ dataDir, executor });
    expect(await states(second, 1)).toEqual(["running", "running", "running", "running"]);
    await second.tick(); // what `start` does first
    const tasks = (await second.api("alice", "GET", "/api/jobs/1/tasks")).body;
    expect(tasks.map((t: any) => [t.state, t.attempt])).toEqual([
      ["running", 0],
      ["succeeded", 0],
      ["failed", 0],
      ["running", 1],
    ]);
    // Task 1 was not started a second time.
    expect([...executor.workers.get("m1")!.tasks.keys()].sort()).toEqual(["1-0", "2-0", "3-0", "4-1"]);
    await second.slaim.stop();
  });
});

describe("machines", () => {
  it("drains and removes a machine", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.dispatcher.settled();
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(409); // not draining
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/drain")).body.draining).toBe(true);
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(409); // a task is running

    // No new task lands on a draining machine.
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/2")).body.state).toBe("pending");

    c.executor.finish("1-0", 0);
    await c.tick();
    expect((await c.api("admin", "DELETE", "/api/admin/machines/m1")).status).toBe(200);
    expect((await c.api("admin", "GET", "/api/machines")).body).toEqual([]);
  });

  it("applies caps and reports a failed probe", async () => {
    const c = testCluster();
    await c.addMachine("m1", { cores: 8 }, { capCores: 3, labels: ["small"] });
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("alice", "POST", "/api/jobs", job(5));
    await c.slaim.dispatcher.settled();
    const [m1] = (await c.api("alice", "GET", "/api/machines")).body;
    expect(m1).toMatchObject({ runningTasks: 3, usedCores: 3, capCores: 3, cores: 8, labels: ["small"] });

    const bad = await c.api("admin", "POST", "/api/admin/machines", { name: "ghost" });
    expect(bad.body).toMatchObject({ status: "unprobed", error: "cannot reach ghost" });
    c.executor.addWorker("ghost", { missingTools: ["curl"] });
    const still = await c.api("admin", "POST", "/api/admin/machines/ghost/probe");
    expect(still.body).toMatchObject({ status: "unprobed", error: "missing tools on the machine: curl" });
    c.executor.workers.get("ghost")!.probe.missingTools = [];
    expect((await c.api("admin", "POST", "/api/admin/machines/ghost/probe")).body).toMatchObject({ status: "ready", error: null });
  });

  it("emits reservation expiry and long waits to the policy engine once", async () => {
    const c = testCluster({ config: { monitor: { longWaitMinutes: 0.0001 } } });
    const events: string[] = [];
    c.slaim.policy.emit = (e) => void events.push(e.type);
    c.slaim.store.addReservation({ machine: "m1", user: "alice", startsAt: 0, endsAt: Date.now() - 1, reason: "test" });
    await c.api("alice", "POST", "/api/jobs", job(1)); // no machine: it waits
    await new Promise((r) => setTimeout(r, 20));
    await c.tick();
    expect(events.filter((e) => e !== "job_submitted").sort()).toEqual(["job_waiting_long", "reservation_expired"]);
    expect((await c.api("alice", "GET", "/api/reservations")).body).toEqual([]);
    events.length = 0;
    await c.tick();
    expect(events).not.toContain("reservation_expired");
  });
});
