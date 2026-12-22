import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockLanguageModelV4 } from "ai/test";
import type { NewTask, Store } from "../src/db.ts";
import { minutes, work } from "../src/policy/work.ts";
import { anySize, dir, job, newJob, startOn, testCluster } from "./helpers.ts";
import { call, say, scripted } from "./model.ts";

/** How long tasks can be expected to take, and how much work a machine has by that. */

const MINUTE = 60_000;
// Only the date is faked: it stands still unless a test moves it.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000_000 }));
afterEach(() => void vi.useRealTimers());
const pass = (min: number) => vi.setSystemTime(Date.now() + min * MINUTE);

/** Tasks `<program> <argument>` of 1 core and 100 MB, with what `over` says. */
const task = (command: string, over: Partial<NewTask> = {}): NewTask =>
  ({ command, env: {}, fingerprint: `${command.split(" ")[0]} _`, cores: 1, memoryMb: 100, gpus: 0, diskMb: 0, ...over });
/** Makes a job of the tasks. */
const add = (store: Store, ...tasks: NewTask[]) => store.listTasks({ jobId: store.createJob(newJob(0, { tasks })), limit: 1000 });
/** Makes a job of the tasks and puts them all in a machine's queue. */
const enqueue = (store: Store, machine: string, ...tasks: NewTask[]) => {
  const added = add(store, ...tasks);
  store.enqueue({ machine, jobId: added[0]!.jobId, count: added.length, fit: anySize });
  return added;
};
/** Runs a command on m1 for so many minutes. */
const ran = (store: Store, command: string, min: number, { exitCode = 0, peakMemoryMb = 50 } = {}) => {
  const [t] = add(store, task(command));
  startOn(store, t!, "m1");
  store.confirmTaskStart(t!.id);
  store.recordTaskPeak(t!.id, peakMemoryMb);
  pass(min);
  store.finishTask(t!.id, exitCode);
};
const cluster = async (m1: Record<string, number> = {}) => {
  const c = testCluster();
  await c.addMachine("m1", { cores: 4, memoryMb: 16_000, ...m1 });
  return { c, store: c.slaim.store };
};

describe("how long a task can be expected to take", () => {
  /** In minutes, for one task that is in a machine's queue. */
  const expected = (store: Store, t: NewTask) => {
    const [added] = enqueue(store, "m1", t);
    const ms = store.expectedDurations().get(added!.id)!;
    return ms === null ? null : ms / MINUTE;
  };

  it("is what its owner said, else what the exact command took last, else what the program took in the middle, else unknown", async () => {
    const { store } = await cluster();
    expect(expected(store, task("./sim 1"))).toBeNull();
    ran(store, "./sim 1", 10);
    ran(store, "./sim 1", 12);
    ran(store, "./sim 2", 30);
    ran(store, "./sim 3", 50);
    expect(expected(store, task("./sim 1", { estimateMinutes: 2.5 }))).toBe(2.5);
    expect(expected(store, task("./sim 1"))).toBe(12);
    expect(expected(store, task("./sim 9"))).toBe(21); // between 12 and 30
    expect(expected(store, task("./sim 9", { estimateMinutes: 500 }))).toBe(500);
    expect(expected(store, task("./other 1"))).toBeNull();
    ran(store, "./sim 4", 40);
    expect(expected(store, task("./sim 9"))).toBe(30);
  });

  it("is not learnt from what failed or was cancelled, and goes by the program's last 20", async () => {
    const { store } = await cluster();
    ran(store, "./sim 1", 1, { exitCode: 1 });
    const [t] = add(store, task("./sim 2"));
    startOn(store, t!, "m1");
    store.cancelJob(t!.jobId);
    expect(expected(store, task("./sim 1"))).toBeNull();
    for (let i = 0; i < 20; i++) ran(store, `./sim old${i}`, 100);
    expect(expected(store, task("./sim 1"))).toBe(100);
    for (let i = 0; i < 11; i++) ran(store, `./sim new${i}`, 5);
    expect(expected(store, task("./sim 1"))).toBe(5);
  });

  it("is learnt from a command's last run also if that was too short for its memory to be measured", async () => {
    const { store } = await cluster();
    ran(store, "./sim 1", 0.05, { peakMemoryMb: 0 });
    ran(store, "./sim 2", 300);
    expect(expected(store, task("./sim 1"))).toBe(0.05);
    // Of one command the newer run counts, not the measured one.
    ran(store, "./sim 3", 60);
    ran(store, "./sim 3", 0.1, { peakMemoryMb: 0 });
    expect(expected(store, task("./sim 3"))).toBe(0.1);
    ran(store, "./sim 3", 45);
    expect(expected(store, task("./sim 3"))).toBe(45);
  });

  it("is told for a job by the tasks that would be enqueued next, else by those that wait on machines or run", async () => {
    const { store } = await cluster();
    const typical = (jobId: number) => store.typicalDuration(jobId);
    const [first] = add(store, task("./a 0", { estimateMinutes: 500 }), ...[1, 2, 3].map((n) => task(`./a ${n}`, { estimateMinutes: n })), task("./a 4"));
    startOn(store, first!, "m1");
    expect(typical(first!.jobId)).toBe(2 * MINUTE); // not of ./a 4, of which nothing is known
    store.enqueue({ machine: "m1", jobId: first!.jobId, count: 4, fit: anySize });
    expect(typical(first!.jobId)).toBe(2.5 * MINUTE);
    const [unknown] = add(store, task("./b 1"));
    expect(typical(unknown!.jobId)).toBeNull();
    store.cancelJob(first!.jobId);
    expect(typical(first!.jobId)).toBeNull();
  });
});

describe("how much work a machine has", () => {
  it("adds up the tasks' minutes by their share of the resource that they need most of", async () => {
    const { c, store } = await cluster({ gpus: 2 });
    await c.addMachine("m2");
    expect(Object.fromEntries(work(store))).toEqual({ m1: { minutes: 0, tasksWithoutEstimate: 0 }, m2: { minutes: 0, tasksWithoutEstimate: 0 } });
    enqueue(store, "m1", ...Array.from({ length: 8 }, (_, i) => task(`./a ${i}`, { estimateMinutes: 10 })));
    expect(work(store).get("m1")).toEqual({ minutes: 20, tasksWithoutEstimate: 0 }); // 80 core-minutes on 4 cores
    enqueue(store, "m1", task("./big 1", { memoryMb: 8000, estimateMinutes: 60 }));
    expect(work(store).get("m1")!.minutes).toBe(35); // cores: 140 / 4; memory: 60 × 8000 / 16000 and a little
    enqueue(store, "m1", task("./big 2", { memoryMb: 16_000, estimateMinutes: 60 }));
    expect(work(store).get("m1")!.minutes).toBe(90.5); // memory: 30 + 60 + 80 × 100 / 16000
    enqueue(store, "m1", task("./gpu 1", { gpus: 2, estimateMinutes: 100 }));
    expect(work(store).get("m1")!.minutes).toBe(100); // both GPUs
    enqueue(store, "m1", task("./gpu 2", { gpus: 2, estimateMinutes: 100 }));
    expect(work(store).get("m1")!.minutes).toBe(200); // one after the other
    expect(work(store).get("m2")).toEqual({ minutes: 0, tasksWithoutEstimate: 0 });
  });

  it("goes by the capacity that slaim may use and the memory that it books", async () => {
    const { c, store } = await cluster();
    await c.addMachine("capped", { cores: 8, memoryMb: 16_000 }, { capCores: 2 });
    enqueue(store, "capped", task("./a 1", { estimateMinutes: 10 }), task("./a 2", { estimateMinutes: 10 }));
    expect(work(store).get("capped")!.minutes).toBe(10);
    // The program used ten times what it declared: more is booked for its tasks.
    ran(store, "./hog 1", 1, { peakMemoryMb: 1000 });
    enqueue(store, "m1", task("./hog 1", { estimateMinutes: 160 }));
    const { memoryMargin } = store.getParams();
    expect(work(store).get("m1")!.minutes).toBe(40); // 1 of 4 cores
    enqueue(store, "m1", task("./hog 1", { memoryMb: 100, estimateMinutes: 1600 }), task("./hog 1", { cores: 0.01, estimateMinutes: 160_000 }));
    expect(work(store).get("m1")!.minutes).toBe(minutes((161_760 * 1000 * memoryMargin * MINUTE) / 16_000));
  });

  it("counts of a running task what is left, and tells how many tasks nothing is known of", async () => {
    const { store } = await cluster();
    const [a, b, unknown] = add(store, task("./a 1", { estimateMinutes: 40 }), task("./a 2", { estimateMinutes: 8 }), task("./b 1"));
    for (const t of [a!, b!, unknown!]) startOn(store, t, "m1");
    enqueue(store, "m1", task("./b 2"));
    pass(5); // not confirmed yet: nothing of it has passed
    expect(work(store).get("m1")).toEqual({ minutes: 12, tasksWithoutEstimate: 2 });
    for (const t of [a!, b!, unknown!]) store.confirmTaskStart(t.id);
    pass(4);
    expect(work(store).get("m1")).toEqual({ minutes: 10, tasksWithoutEstimate: 2 });
    pass(6); // the second takes longer than it should
    expect(work(store).get("m1")).toEqual({ minutes: 7.5, tasksWithoutEstimate: 2 });
    pass(100);
    expect(work(store).get("m1")).toEqual({ minutes: 0, tasksWithoutEstimate: 2 });
  });
});

describe("the policy agent", () => {
  const state = (model: MockLanguageModelV4, n: number) => {
    const prompt = model.doGenerateCalls[n]!.prompt.find((m) => m.role === "user")!.content as { text: string }[];
    return JSON.parse(prompt[0]!.text.split("## Cluster state\n")[1]!);
  };

  it("sees each machine's minutes of work and what a job's tasks take, and what its enqueue makes of it", async () => {
    const model = scripted(
      call(["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 6 }, { machine: "m1", jobId: 2, count: 1 }, { machine: "m2", jobId: 1, count: 2 }], reason: "work for a while" }]),
      call(["enqueue", { entries: [{ machine: "m1", jobId: 7, count: 1 }], reason: "a mistake" }], ["query_job", { jobId: 1 }]),
      say("Supplied."),
    );
    const c = testCluster({ model, agentRetry: { pausesMs: [1e9, 1e9], roundPauseMs: 1e9 } });
    await c.addMachine("m1", { cores: 2 });
    await c.addMachine("m2", { cores: 4 });
    c.slaim.store.createJob(newJob(0, { tasks: Array.from({ length: 10 }, (_, i) => task(`./a ${i}`, { estimateMinutes: 12 })) }));
    await c.api("alice", "POST", "/api/jobs", job(2));
    await c.settle();

    const { machines, activeJobs } = state(model, 0);
    expect(machines.map((m: any) => [m.name, m.minutesOfWork, m.tasksWithoutEstimate])).toEqual([["m1", 0, undefined], ["m2", 0, undefined]]);
    expect(activeJobs.map((j: any) => [j.id, j.minutesPerTask])).toEqual([[2, null], [1, 12]]);
    const outputs = (n: number) => c.slaim.store.getAgentRun(1)!.steps[n]!.toolCalls.map((x) => x.output as any);
    expect(outputs(0)[0].machines).toEqual([{ machine: "m1", minutesOfWork: 36, tasksWithoutEstimate: 1 }, { machine: "m2", minutesOfWork: 6 }]);
    expect(outputs(1)[0]).toEqual({ ok: false, results: [expect.objectContaining({ ok: false })] });
    expect(outputs(1)[1].tasks[0]).toMatchObject({ index: 0, estimateMinutes: 12 });
    expect(c.executor.task(dir("1-0"))).toBeTruthy();
  });
});
