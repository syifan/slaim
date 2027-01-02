/** The records as models may ask about them, the briefings that a small model writes from them, and which tasks the agent is given. */
import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../src/policy/agent.ts";
import { Briefer, renewEstimates, type Batch, type BriefingRunner } from "../src/policy/briefer.ts";
import { Records } from "../src/policy/records.ts";
import { INTERRUPTED, TURNED_OFF } from "../src/policy/run.ts";
import { agentTools, concernedWith, snapshot } from "../src/policy/tools.ts";
import type { Store } from "../src/db.ts";
import { addModel, anySize, newJob, startOn, testCluster, turnAgent, type TestCluster } from "./helpers.ts";
import { call, say, scripted, type Answer } from "./model.ts";

const never = new AbortController().signal;
/** Each task runs `./sim`, its size in a variable. */
const sized = (...sizes: number[]) =>
  newJob(0, { tasks: sizes.map((n) => ({ command: "./sim", fingerprint: "./sim", env: { SIZE: String(n) }, cores: 1, memoryMb: 1000, gpus: 0, diskMb: 0 })) });
const tasksOf = (c: TestCluster, jobId: number) => c.slaim.store.listTasks({ jobId, limit: 100, order: "index" });
/** Of job 1's tasks these ran on m1 and used so much. */
function ran(c: TestCluster, peaks: Record<number, number>, jobId = 1): void {
  const { store } = c.slaim;
  for (const [idx, mb] of Object.entries(peaks)) {
    const task = tasksOf(c, jobId)[Number(idx)]!;
    startOn(store, task, "m1");
    store.confirmTaskStart(task.id);
    store.recordTaskPeak(task.id, mb);
    store.finishTask(task.id, 0);
  }
}
/** A task is stopped for its memory. */
function stopped(c: TestCluster, idx: number, memoryMb: number, jobId = 1): void {
  const task = tasksOf(c, jobId)[idx]!;
  startOn(c.slaim.store, task, "m1");
  c.slaim.store.confirmTaskStart(task.id);
  c.slaim.store.loseTask({ id: task.id, attempt: task.attempt }, "memory_limit", { kill: false, memoryMb });
}
const ESTIMATE = "SELECT idx, 'size ' || (env->>'SIZE') AS kind, 100.5 * (env->>'SIZE') AS memoryMb, 'growth' AS basis FROM pool";
const write = (estimate = ESTIMATE, notes: { kind: string; text: string }[] = []): Answer => call(["write_briefing", { estimate, notes }]);
/** A head whose agent does nothing, and whose small model gives these answers. */
const withBriefer = (...answers: (Answer | Error)[]) => {
  const small = scripted(...answers);
  const own = scripted(...Array.from({ length: 50 }, () => say("Nothing to do.")));
  const asked: [string | undefined, boolean | undefined][] = [];
  const c = testCluster({ briefings: true, agentModel: (settings, use) => (asked.push([settings.model, use?.briefing]), use?.briefing ? small : own) });
  return { c, small, own, asked };
};
/** What happens in the millisecond in which a briefing begins counts as unknown to it: so not in the same. */
const later = () => new Promise((r) => setTimeout(r, 5));
const brief = async (c: TestCluster) => {
  await later();
  c.slaim.briefer.look();
  await c.slaim.briefer.idle();
  await later();
};
const tools = (c: TestCluster) => {
  const { store } = c.slaim;
  const runId = store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" });
  const all = agentTools(store, runId, (x) => x, never, concernedWith(), { emit: () => {}, queuesChanged: () => {}, killsWaiting: () => {} });
  return async (name: keyof typeof all, input: object): Promise<any> => (all[name].execute as any)(input, { toolCallId: "t", messages: [], context: {} });
};
/** What the agent was told of briefings, the last first. */
const briefed = async (c: TestCluster) => {
  await c.slaim.policy.idle();
  return c.slaim.store.listAgentRuns({ limit: 50 }).flatMap((r) => r.events).filter((e) => e.type === "tasks_briefed");
};

describe("the records", () => {
  it("show the waiting tasks, what came back and why, and the attempts that are over", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1, 2, 3, 4));
    store.createJob(sized(9));
    ran(c, { 0: 120 });
    stopped(c, 1, 250);
    const ask = async (sql: string, ...given: [number, number[]][]) => (await new Records(store.path, given.length ? new Map(given) : undefined).query(sql, { signal: never })).rows;
    expect(await ask("SELECT job, idx, attempt, env->>'SIZE' AS size, timesRun, cameBackFor, cameBackFrom, usedThenMb, kind, needsMemoryMb FROM pool ORDER BY job, idx")).toEqual([
      { job: 1, idx: 1, attempt: 1, size: "2", timesRun: 1, cameBackFor: "memory_limit", cameBackFrom: "m1", usedThenMb: 250, kind: null, needsMemoryMb: null },
      ...[[1, 2, "3"], [1, 3, "4"], [2, 0, "9"]].map(([job, idx, size]) => ({ job, idx, attempt: 0, size, timesRun: 0, cameBackFor: null, cameBackFrom: null, usedThenMb: null, kind: null, needsMemoryMb: null })),
    ]);
    // Of those that it is given the ones that wait.
    expect(await ask("SELECT job, idx FROM pool ORDER BY job, idx", [1, [0, 1, 3]], [2, [0, 7]])).toEqual([{ job: 1, idx: 1 }, { job: 1, idx: 3 }, { job: 2, idx: 0 }]);
    expect(await ask("SELECT idx, machine, outcome, peakMemoryMb FROM runs ORDER BY idx", [2, [0]])).toEqual([
      { idx: 0, machine: "m1", outcome: "succeeded", peakMemoryMb: 120 },
      { idx: 1, machine: "m1", outcome: "memory_limit", peakMemoryMb: 250 },
    ]);
  });

  it("answer one question at a time, and go on after one that failed or was stopped", async () => {
    const c = testCluster();
    c.slaim.store.createJob(sized(1));
    const stop = new AbortController();
    const order: string[] = [];
    const [briefing, agent] = [new Records(c.slaim.store.path), new Records(c.slaim.store.path)];
    const ask = (name: string, sql: string, signal = never, records = briefing) =>
      records.query(sql, { signal }).then(() => order.push(name), (e) => order.push(`${name}: ${e === "enough" ? e : "wrong"}`));
    // What another run asks does not wait for it.
    const other = ask("of another run", "SELECT 1", never, agent).then(() => stop.abort("enough"));
    await Promise.all([other, ask("endless", "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n", stop.signal), ask("bad", "no SQL"), ask("good", "SELECT 1")]);
    expect(order).toEqual(["of another run", "endless: enough", "bad: wrong", "good"]);
  });

  it("show also what did not get as far as to run", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1));
    const [task] = tasksOf(c, 1);
    startOn(store, task!, "m1");
    store.loseTask({ id: task!.id, attempt: 0 }, "start_failed", { kill: false });
    startOn(store, tasksOf(c, 1)[0]!, "m1");
    store.failUnstarted({ id: task!.id, attempt: 1 }, "no input file in.txt");
    expect((await new Records(store.path).query("SELECT attempt, outcome, minutes, error FROM runs ORDER BY attempt", { signal: never })).rows).toEqual([
      { attempt: 0, outcome: "start_failed", minutes: null, error: null },
      { attempt: 1, outcome: "input_missing", minutes: null, error: "no input file in.txt" },
    ]);
  });

  it("find no tasks of another job, also by a condition that is no single one", async () => {
    const c = testCluster();
    c.slaim.store.createJob(sized(1, 2));
    c.slaim.store.createJob(sized(1, 2, 3, 4));
    const records = new Records(c.slaim.store.path);
    expect(await records.matching([{ jobId: 1, where: "idx = 1) OR (idx = 3" }, { jobId: 2, where: "idx = 3" }], never)).toEqual([[1], [3]]);
  });

  it("show how long Slurm was asked for, also once the task is back", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1, 2));
    const [task] = tasksOf(c, 1);
    for (const askedMinutes of [60, 180]) {
      store.enqueue({ machine: "m1", jobId: 1, count: 1, indices: [0], fit: anySize });
      store.startTask(task!.id, true);
      store.recordHandOver(task!.id, { askedMinutes, expectedWaitMs: null });
      store.recordSlurmStart(task!.id, Date.now());
      store.loseTask({ id: task!.id, attempt: store.getTask(task!.id)!.attempt }, "time_limit", { kill: false });
    }
    const ask = async (sql: string) => (await new Records(store.path).query(sql, { signal: never })).rows;
    expect(await ask("SELECT cameBackFor, askedThenMinutes FROM pool ORDER BY idx")).toEqual([{ cameBackFor: "time_limit", askedThenMinutes: 180 }, { cameBackFor: null, askedThenMinutes: null }]);
    expect(await ask("SELECT attempt, outcome, askedMinutes FROM runs ORDER BY attempt")).toEqual([60, 180].map((askedMinutes, attempt) => ({ attempt, outcome: "time_limit", askedMinutes })));
  });

  it("show nothing else of the database, whatever is asked, and change nothing", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(newJob(2, { token: "slaim_job_secret" }));
    store.setParam("agentModels", { lastId: 1, models: [{ id: 1, provider: "openai", apiKey: "sk-secret" }] });
    const records = new Records(store.path);
    for (const sql of [
      "SELECT token FROM main.jobs",
      "SELECT value FROM params",
      "SELECT * FROM main.params",
      "SELECT count(*) FROM main.params",
      "SELECT count(*) FROM sqlite_master",
      "SELECT count(*) FROM sqlite_schema",
      "SELECT count(*) FROM SQLITE_SCHEMA",
      "SELECT count(*) FROM main.PARAMS",
      "SELECT hash FROM tokens",
      "SELECT text FROM messages",
      "SELECT (SELECT group_concat(value) FROM params) AS x FROM pool",
      "SELECT sql FROM sqlite_master",
      "SELECT * FROM pragma_table_info('jobs')",
      "PRAGMA writable_schema = ON",
      `ATTACH '${store.path}' AS other`,
      "UPDATE main.tasks SET state = 'cancelled'",
      "DELETE FROM pool",
      "CREATE TEMP VIEW all_params AS SELECT * FROM main.params",
      "SELECT load_extension('x')",
      "COMMIT",
      "no SQL",
    ]) await expect(records.query(sql, { signal: never }), sql).rejects.toThrow(/prohibited|not authorized|no such|cannot modify|syntax error/);
    // Of several statements the first is run.
    expect((await records.query("SELECT 1 AS one; DELETE FROM main.tasks", { signal: never })).rows).toEqual([{ one: 1 }]);
    expect(store.getJobSummary(1)!.taskCounts).toEqual({ queued: 2 });
  });

  it("are shown in part if they are long, and a question that takes too long is stopped", async () => {
    const c = testCluster();
    c.slaim.store.createJob(newJob(0, { tasks: Array.from({ length: 200 }, (_, i) => ({ command: `./x ${"y".repeat(i === 0 ? 50_000 : 10)}`, fingerprint: "./x", env: {}, cores: 1, memoryMb: 1, gpus: 0, diskMb: 0 })) }));
    const records = new Records(c.slaim.store.path);
    const all = await records.query("SELECT idx FROM pool", { signal: never });
    expect([all.rows.length, all.total]).toEqual([60, 200]);
    const long = await records.query("SELECT command FROM pool ORDER BY idx LIMIT 2", { signal: never });
    expect((long.rows[0]!.command as string).length).toBeLessThan(5000);
    expect(long.rows[1]).toEqual({ command: "./x yyyyyyyyyy" });
    const broad = await records.query(`SELECT ${Array.from({ length: 300 }, (_, i) => `command AS c${i}`).join(", ")} FROM pool ORDER BY idx`, { signal: never });
    expect([broad.rows.length, broad.total, JSON.stringify(broad.rows).length < 20_000]).toEqual([1, 200, true]);
    expect((await records.query("SELECT zeroblob(50000000) AS x", { signal: never })).rows).toEqual([{ x: "(50000000 bytes)" }]);
    // Of an estimate only its columns go back to the head, and of those the beginning.
    const all200 = new Records(c.slaim.store.path, new Map([[1, Array.from({ length: 200 }, (_, i) => i)]]));
    const wide = await all200.estimate("SELECT pool.*, command AS kind, 1 AS memoryMb, 'nothing' AS basis FROM pool", never);
    expect([wide.length, wide[0]!.kind.length]).toEqual([200, 100]);
    await expect(all200.estimate("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 1000000) SELECT i AS idx, hex(zeroblob(90)) AS kind, 1 AS memoryMb, hex(zeroblob(90)) AS basis FROM n", never)).rejects.toThrow("the answer is too long");
    // Without end: only killing its process stops it.
    const stop = new AbortController();
    setTimeout(() => stop.abort("enough"), 300);
    await expect(records.query("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n", { signal: stop.signal })).rejects.toBe("enough");
  });

  it("give an estimate for each task that is asked about, or say what is wrong with it", async () => {
    const c = testCluster();
    c.slaim.store.createJob(sized(1, 2, 3));
    c.slaim.store.createJob(sized(1));
    const estimate = (sql: string, indices = [0, 1, 2]) => new Records(c.slaim.store.path, new Map([[1, indices]])).estimate(sql, never);
    expect((await estimate(ESTIMATE, [2])).map((e) => e.kind)).toEqual(["size 3"]);
    expect(await estimate(ESTIMATE)).toEqual([1, 2, 3].map((n, i) => ({ taskId: i + 1, attempt: 0, kind: `size ${n}`, memoryMb: Math.ceil(100.5 * n), basis: "growth" })));
    await expect(estimate("SELECT idx, 'a' AS kind, 1 AS memoryMb FROM pool")).rejects.toThrow("it has no column basis");
    await expect(estimate(`${ESTIMATE} WHERE idx > 0`)).rejects.toThrow("1 waiting tasks have no row, e.g. idx 0");
    await expect(estimate(`${ESTIMATE} UNION ALL ${ESTIMATE} WHERE idx = 1`)).rejects.toThrow("1 rows are for a task that has another one");
    await expect(estimate("SELECT idx, 'a' AS kind, nullif(idx, 1) AS memoryMb, '' AS basis FROM pool")).rejects.toThrow("1 rows have a memoryMb that is neither null nor a number above 0, e.g. idx 0");
  });

  it("are summed up for some waiting tasks of a job, whatever they are", async () => {
    const c = testCluster();
    const { store } = c.slaim;
    store.createJob(sized(1, 2, 3, 4, 5));
    ran(c, { 0: 120 });
    stopped(c, 1, 250);
    const failing = tasksOf(c, 1)[2]!;
    startOn(store, failing, "m2");
    store.confirmTaskStart(failing.id);
    store.finishTask(failing.id, 3, { stderrTail: "x\nno | disk\n" });
    const text = await new Records(store.path, new Map([[1, [1, 3, 4]]])).summary(never);
    expect(text).toContain("3 waiting tasks of job 1, 2 of them never ran. They have one and the same command, and each asks for 1 cores and 0 GPUs.");
    expect(text).toContain("| SIZE | 3 | 1 | 2 (1), 4 (1), 5 (1) |");
    expect(text).toMatch(/\| memory_limit \| m1 \| 1 \| 250 \|/);
    expect(text).toMatch(/\| m1 \| (succeeded 1, memory_limit 1|memory_limit 1, succeeded 1) \|/);
    expect(text).toContain("| no \\| disk | 3 | 1 | m2 |");
    expect(text).toContain("| 1 | 2 | 1 | memory_limit | 250 |");
    expect(text).not.toContain("have named before");
  });
});

describe("a briefing", () => {
  it("is written by the small model from the records, and is stored with each task; the agent is told", async () => {
    const { c, small, asked } = withBriefer(
      call(["query", { sql: "SELECT idx, peakMemoryMb FROM runs" }], ["query", { sql: "SELECT token FROM main.jobs" }]),
      write("SELECT idx FROM pool"),
      write(ESTIMATE, [{ kind: "size 3", text: "Was stopped for memory on m1." }]),
    );
    await addModel(c);
    const { store } = c.slaim;
    store.createJob({ ...sized(1, 2, 3), intent: "the large ones first" });
    ran(c, { 0: 120 });
    stopped(c, 2, 250);
    await brief(c);

    expect(asked).toContainEqual(["gpt-6-luna", true]);
    const first = small.doGenerateCalls[0]!.prompt;
    const text = JSON.stringify(first);
    for (const part of ["2 waiting tasks of job 1, 1 of them never ran", "the large ones first", "| memory_limit | m1 |"]) expect(text, part).toContain(part);
    const results = JSON.stringify(small.doGenerateCalls[1]!.prompt.at(-1));
    expect(results).toContain('"peakMemoryMb":120');
    expect(results).toContain("access to jobs.token is prohibited");
    expect(JSON.stringify(small.doGenerateCalls[2]!.prompt.at(-1))).toContain("nothing was written, as the estimate cannot be used: it has no column kind, memoryMb, basis");

    const [run] = store.listAgentRuns({ limit: 10 }).filter((r) => r.briefs === 1);
    expect(run).toMatchObject({ briefs: 1, attempt: 1, model: "gpt-6-luna", error: null, events: [], changes: [], summary: "A briefing on 2 waiting tasks of 2 kinds, with 1 note." });
    expect(store.getAgentRun(run!.id)!.steps).toHaveLength(3);
    const { at } = store.briefings(1)[0]!;
    expect(at).toBeLessThan(run!.startedAt);
    expect(store.briefings(1)).toEqual([{ id: 1, runId: run!.id, at, estimate: ESTIMATE, notes: [{ kind: "size 3", text: "Was stopped for memory on m1." }], indices: [1, 2] }]);
    const waiting = [
      { kind: "size 2", tasks: 1, cameBack: {}, memoryMb: { lowest: 201, median: 201, highest: 201 }, withoutEstimate: 0 },
      { kind: "size 3", tasks: 1, cameBack: { memory_limit: 1 }, memoryMb: { lowest: 302, median: 302, highest: 302 }, withoutEstimate: 0 },
    ];
    expect(store.waitingByKind(1)).toEqual(waiting);
    expect(await briefed(c)).toEqual([{ type: "tasks_briefed", jobId: 1, tasks: 2 }]);
    expect((await c.api("bob", "GET", "/api/jobs/1/briefing")).body).toEqual({ briefing: { count: 1, runId: run!.id, at, notes: [{ kind: "size 3", text: "Was stopped for memory on m1." }] }, waiting });
    expect((await c.api("bob", "GET", "/api/jobs/9/briefing")).status).toBe(404);
    expect((await c.api("bob", "GET", "/api/agent/runs?job=1")).body.map((r: any) => r.id)).toContain(run!.id);
    expect((await c.api("bob", "GET", "/api/agent/runs?user=alice")).body.map((r: any) => r.id)).toContain(run!.id);
  });

  it("is what the agent goes by: it sees the kinds, and each task is booked its own estimate", async () => {
    const { c } = withBriefer(write(ESTIMATE, [{ kind: "all", text: "Memory grows with SIZE." }]));
    await addModel(c);
    await c.addMachine("m1", { cores: 8, memoryMb: 1_000_000 });
    const { store } = c.slaim;
    store.createJob(sized(1, 20, 20, 3));
    await brief(c);
    store.createJob(sized(7));
    stopped(c, 3, 400);

    const jobs = JSON.parse(JSON.stringify(snapshot(store, (x) => x).activeJobs)) as any[];
    expect(jobs.find((j) => j.id === 1).waiting).toEqual({
      notes: [{ kind: "all", text: "Memory grows with SIZE.", at: expect.any(String) }],
      kinds: [{ kind: "size 20", tasks: 2, needMb: 2010 }, { kind: "size 1", tasks: 1, needMb: 101 }],
      // It came back since: what was written does not hold for it any more.
      notGiven: { notBriefedYet: 1 },
    });
    expect(jobs.find((j) => j.id === 2).waiting).toEqual({ notGiven: { notBriefedYet: 1 } });
    // Nor can they be placed, before several attempts at a briefing have failed.
    const early = await tools(c)("enqueue", { entries: [1, 2].map((jobId) => ({ machine: "m1", jobId, count: 9, where: "timesRun > 0 OR job = 2" })), reason: "a test" });
    expect(early.results.map((r: any) => r.error)).toEqual([1, 2].map((id) => `job ${id} has no queued tasks that you are given and that meet the condition`));
    for (const id of [1, 2]) expect(store.giveUpBriefing(id)).toBe(1);
    expect((JSON.parse(JSON.stringify(snapshot(store, (x) => x).activeJobs)) as any[]).map((j) => j.waiting.notBriefed)).toEqual(
      jobs.map((j) => (j.id === 1 ? { tasks: 1, cameBack: { memory_limit: 1 } } : { tasks: 1 })));

    const enqueue = async (...entries: object[]) => tools(c)("enqueue", { entries: entries.map((e) => ({ machine: "m1", jobId: 1, count: 100, ...e })), reason: "a test" });
    const result = await enqueue({ where: "kind = 'size 20'", count: 1 }, { where: "timesRun > 0", memoryMb: 900 }, {}, { jobId: 2, where: "env->>'SIZE' = '7' -- all" });
    expect(result.results.map((r: any) => r.tasks)).toEqual([1, 1, 2, 1]);
    expect([...tasksOf(c, 1), ...tasksOf(c, 2)].map((t) => t.bookedMemoryMb)).toEqual([101, 2010, 2010, 900, 1000]);
    expect(await enqueue({ where: "no such column" })).toMatchObject({ ok: false, error: expect.stringMatching(/^nothing was put in a queue, as a condition \(where\) cannot be used: /) });
    expect(await tools(c)("query", { sql: "SELECT count(*) AS n FROM pool" })).toEqual({ rows: [{ n: 0 }], total: 1 });
  });

  it("is used in the order of the agent's calls, also when it asks for several things at once", async () => {
    const enqueue = (jobId: number, where: string): [string, object] => ["enqueue", { entries: [{ machine: "m1", jobId, count: 9, where }], reason: "a test" }];
    const model = scripted(call(enqueue(1, "idx = 0"), enqueue(2, "true"), ["reorder", { jobId: 2, to: "front", reason: "a test" }], enqueue(1, "no such"), ["query", { sql: "SELECT idx FROM pool" }]), say("Done."));
    const c = testCluster({ model });
    await c.addMachine("m1");
    const { store } = c.slaim;
    store.updateMachine("m1", { draining: true });
    store.createJob(sized(1, 2));
    store.createJob(sized(3));
    c.slaim.policy.emit({ type: "job_waiting_long", jobId: 1 });
    await c.slaim.policy.idle();
    const calls = store.getAgentRun(1)!.steps[0]!.toolCalls as { tool: string; result?: any }[];
    expect(calls.map((t) => t.tool)).toEqual(["enqueue", "enqueue", "reorder", "enqueue", "query"]);
    expect(JSON.stringify(calls[3])).toContain("nothing was put in a queue, as a condition (where) cannot be used");
    expect(JSON.stringify(calls[4])).toMatch(/"idx":1\}\]/);
    expect(store.queueOrder("m1", 10).runs.map((r) => r.jobId)).toEqual([2, 1]);
  });

  it("does not put a task where its estimate does not fit, and says how many", async () => {
    const { c } = withBriefer(write());
    await addModel(c);
    await c.addMachine("m1", { memoryMb: 4000 });
    c.slaim.store.createJob(sized(1, 90));
    await brief(c);
    const { results } = await tools(c)("enqueue", { entries: [{ machine: "m1", jobId: 1, count: 10 }], reason: "a test" });
    expect(results[0]).toMatchObject({ tasks: 1, tooLarge: 1 });
    expect(tasksOf(c, 1).map((t) => t.state)).toEqual(["pending", "queued"]);
  });

  it("may leave open what a task needs: then what it declares is booked", async () => {
    const { c } = withBriefer(write("SELECT idx, iif(env->>'SIZE' = '1', 'new', 'large') AS kind, iif(idx > 1, 100 * (env->>'SIZE'), NULL) AS memoryMb, 'nothing' AS basis FROM pool"));
    await addModel(c);
    await c.addMachine("m1");
    const { store } = c.slaim;
    store.createJob(sized(1, 20, 30, 40));
    await brief(c);
    expect(store.waitingByKind(1).map((k) => [k.kind, k.memoryMb])).toEqual([["large", { lowest: 3000, median: 3000, highest: 4000 }], ["new", null]]);
    // Of the large ones one is not known either.
    expect((JSON.parse(JSON.stringify(snapshot(store, (x) => x).activeJobs)) as any[])[0].waiting.kinds).toEqual([
      { kind: "large", tasks: 3, needMb: { lowest: 3000, median: 3000, highest: 4000 }, withoutNeedMb: 1 },
      { kind: "new", tasks: 1 },
    ]);
    await tools(c)("enqueue", { entries: [{ machine: "m1", jobId: 1, count: 10 }], reason: "a test" });
    expect(tasksOf(c, 1).map((t) => t.bookedMemoryMb)).toEqual([1000, 1000, 3000, 4000]);
  });

  it("is renewed once a user says something, and not because tasks have ended", async () => {
    const { c, small } = withBriefer(write(ESTIMATE, [{ kind: "all", text: "the first" }]), write(ESTIMATE, [{ kind: "all", text: "the second" }]));
    await addModel(c);
    const { store } = c.slaim;
    store.createJob(sized(1, 2, 3));
    await brief(c);
    await brief(c);
    ran(c, { 0: 120 });
    await brief(c);
    // What the agent says is no news.
    store.addMessage(1, { author: null, text: "They wait." });
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(1);
    store.addMessage(1, { author: "alice", text: "size 3 is not needed" });
    await brief(c);
    expect(JSON.stringify(small.doGenerateCalls[1]!.prompt)).toContain("size 3 is not needed");
    expect(store.briefings(1).map((b) => [b.notes[0]!.text, b.indices])).toEqual([["the second", [1, 2]]]);
    // Nothing that had no briefing got one.
    expect(await briefed(c)).toEqual([{ type: "tasks_briefed", jobId: 1, tasks: 3 }]);
    store.addMessage(1, { author: "alice", text: "nor are the others" });
    store.cancelJob(1);
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(2);
  });

  it("is written anew for tasks that came back meanwhile, and the agent hears when an estimate was open and no longer is", async () => {
    const open = ESTIMATE.replace("100.5 * (env->>'SIZE')", "NULL");
    const { c, small } = withBriefer(call(["query", { sql: "SELECT 1" }]), call(["write_briefing", { estimate: open, notes: [] }], ["write_briefing", { estimate: open, notes: [] }]), write(), write(), write(ESTIMATE.replace("100.5", "50")), write(ESTIMATE.replace("100.5", "50")));
    await addModel(c);
    const { store } = c.slaim;
    store.createJob(sized(1, 2));
    c.slaim.briefer.look();
    await vi.waitFor(() => expect(small.doGenerateCalls.length).toBeGreaterThan(0));
    stopped(c, 1, 250);
    await c.slaim.briefer.idle();
    await later();
    const runs = store.listAgentRuns({ limit: 10 }).filter((r) => r.briefs === 1);
    expect(runs).toHaveLength(2);
    // Of two at once one counts.
    expect(JSON.stringify(store.getAgentRun(runs[1]!.id)!.steps).match(/is written already/g)).toHaveLength(1);
    expect(store.waitingByKind(1).map((k) => k.memoryMb?.median)).toEqual([undefined, 201]);
    // The agent hears of a lower estimate too, but not if nothing is different.
    for (const text of ["a", "b", "c"]) {
      store.addMessage(1, { author: "alice", text });
      await brief(c);
    }
    expect(await briefed(c)).toEqual([2, 1, 1, 1].map((tasks) => ({ type: "tasks_briefed", jobId: 1, tasks })));
  });

  it("goes by what users said: its owner in sessions that count now, and the admins; and is renewed when that changes", async () => {
    const { c, small } = withBriefer(write(), write(), write(), write());
    await addModel(c);
    const { store } = c.slaim;
    const starts = (user: string, text: string) => store.startSession(user, { text, token: null }).sessionId;
    store.resolveSession(starts("alice", "what runs now?"), "done", "Nothing.", 1);
    const lasting = starts("Alice", "version 5 needs a third less");
    store.resolveSession(lasting, "lasting", "The briefings go by it.", 1);
    starts("bob", "mine need more");
    store.setGlobalNote("All simulators need less at night.");
    store.createJob({ ...sized(1), intent: "small ones" });
    const prompt = (n: number) => (small.doGenerateCalls[n]!.prompt[1] as any).content[0].text as string;
    await brief(c);
    for (const part of ["small ones", "version 5 needs a third less", "All simulators need less at night."]) expect(prompt(0), part).toContain(part);
    for (const part of ["what runs now?", "mine need more"]) expect(prompt(0), part).not.toContain(part);

    store.addMessage(lasting, { author: "alice", text: "no, a quarter" });
    await brief(c);
    expect(prompt(1)).toContain("no, a quarter");
    starts("bob", "and more");
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(2);
    store.endSession(lasting, "withdrawn", "by its user");
    const open = starts("alice", "version 6 needs more");
    await brief(c);
    expect(prompt(2)).not.toContain("a third less");
    expect(prompt(2)).toContain("version 6 needs more");
    store.resolveSession(open, "declined", "It is not known yet.", 1);
    await brief(c);
    expect(prompt(3)).not.toContain("version 6 needs more");
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(4);
  });

  it("holds for tasks that came back meanwhile without having run, and not for those that did run", async () => {
    const { store } = testCluster({ briefings: true }).slaim;
    store.createJob(sized(1, 2, 3));
    const ids = store.listTasks({ jobId: 1, limit: 10, order: "index" }).map((t) => t.id);
    const runId = store.startAgentRun({ eventIds: [], briefs: 1, provider: "p", model: "m", instructions: "", prompt: "" });
    const at = Date.now();
    await later();
    store.enqueue({ machine: "m1", jobId: 1, count: 1, indices: [0], fit: anySize });
    store.returnTooLarge([ids[0]!]);
    startOn(store, store.getTask(ids[1]!)!, "m1");
    store.confirmTaskStart(ids[1]!);
    store.loseTask({ id: ids[1]!, attempt: 0 }, "memory_limit", { kill: false, memoryMb: 9 });
    const tasks = ids.map((taskId) => ({ taskId, attempt: store.getTask(taskId)!.attempt, kind: "a", memoryMb: 7, basis: "" }));
    expect(tasks.map((t) => t.attempt)).toEqual([0, 1, 0]);
    expect(store.addBriefing(1, { runId, at, estimate: "", notes: [], tasks })).toBe(2);
    expect(store.waitingByKind(1).map((k) => [k.kind, k.tasks, k.cameBack])).toEqual([["a", 2, { too_large: 1 }], [null, 1, { memory_limit: 1 }]]);
  });

  it("is tried with the next one's small model if one fails, but not with the agent's own, and does not count as its failure", async () => {
    const models: Record<string, ReturnType<typeof scripted>> = { small: scripted(new Error("no such model"), say("Done.")), other: scripted(write()) };
    const c = testCluster({ briefings: true, agentModel: (s, use) => (use?.briefing ? models[s.model!]! : scripted(say("Nothing to do."))) });
    await c.slaim.policy.stop();
    await addModel(c, { provider: "openai", apiKey: "sk-test-0123456789", model: "own", briefingModel: "small" });
    await addModel(c, { provider: "openai", apiKey: "sk-test-0123456789", model: "own", briefingModel: "other" });
    c.slaim.store.createJob(sized(1));
    await brief(c);
    const runs = () => c.slaim.store.listAgentRuns({ limit: 10 }).map((r) => `${r.model} ${r.attempt}: ${r.error}`);
    expect(runs()).toEqual(["other 2: null", "small 1: no such model"]);
    expect(c.slaim.store.agentFailures(INTERRUPTED, TURNED_OFF)).toBeNull();
  });

  it("waits until the job is started if its owner holds it, and is not written while the agent is off", async () => {
    const { c, small } = withBriefer(write());
    c.slaim.store.createJob({ ...sized(1), held: true });
    await brief(c);
    await addModel(c);
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(0);
    await c.api("alice", "POST", "/api/jobs/1/start");
    await turnAgent(c, false);
    await brief(c);
    expect(small.doGenerateCalls).toHaveLength(0);
    await turnAgent(c, true);
    await brief(c);
    expect(c.slaim.store.briefings(1)).toHaveLength(1);
  });

  it("is shown what was written before on tasks of the job, so that the same thing has the same name", async () => {
    const { c, small } = withBriefer(write(), write());
    await addModel(c);
    c.slaim.store.createJob({ ...sized(1, 2, 2), acceptsTasks: true });
    await brief(c);
    c.slaim.store.appendTasks(1, "b", "h", () => sized(2).tasks);
    await brief(c);
    const prompt = (n: number) => (small.doGenerateCalls[n]!.prompt[1] as any).content[0].text as string;
    for (const part of ["have named before", "last briefing"]) expect(prompt(0)).not.toContain(part);
    expect(prompt(1)).toContain("1 waiting task of job 1, 1 of them never ran.");
    expect(prompt(1)).toContain("- size 2 (2)\n- size 1 (1)");
    expect(prompt(1)).toContain(`\`\`\`sql\n${ESTIMATE}\n\`\`\``);
  });

  it("has an end: a run that writes nothing has failed", async () => {
    const { c } = withBriefer(say("They need 2 GB."));
    await addModel(c);
    c.slaim.store.createJob(sized(1));
    await brief(c);
    expect(c.slaim.store.listAgentRuns({ limit: 10 }).filter((r) => r.briefs === 1).map((r) => r.error)).toEqual(["The model ended without having written anything."]);
  });
});

describe("the briefer", () => {
  const head = () => testCluster({ briefings: true }).slaim;
  const nothing = () => {};
  /** A model that takes its time: `calls` are the batches that it was given, by job and how many tasks, and `end` writes the oldest briefing, or fails. */
  const model = (store: Store, name = "") => {
    const calls: string[] = [];
    const open: { batch: Batch; done: (ok: boolean) => void }[] = [];
    const run: BriefingRunner = (batch, signal) => {
      calls.push(`${name}${batch.jobId}:${batch.indices.length}`);
      return new Promise((done) => {
        open.push({ batch, done });
        signal.addEventListener("abort", () => done(false));
      });
    };
    const runId = store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" });
    const end = async (ok: boolean) => {
      const { batch, done } = open.shift()!;
      const which = new Set(batch.indices);
      const tasks = store.listTasks({ jobId: batch.jobId, state: "queued", limit: 1000 }).filter((t) => which.has(t.idx)).map((t) => ({ taskId: t.id, attempt: t.attempt, kind: "a", memoryMb: 1, basis: "" }));
      if (ok) store.addBriefing(batch.jobId, { runId, at: Date.now(), estimate: "", notes: [], tasks });
      done(ok);
      for (let i = 0; i < 10; i++) await Promise.resolve();
    };
    return { run, calls, open, end };
  };

  it("writes at once about whatever waits, at most 100 tasks of one job at a time and eight at a time, and the jobs take turns", async () => {
    const { store } = head();
    const { run, calls, end } = model(store);
    const briefer = new Briefer(store, () => [run], nothing);
    store.createJob(newJob(1));
    briefer.look();
    expect(calls.splice(0)).toEqual(["1:1"]);
    store.createJob(newJob(950));
    store.createJob(newJob(1));
    store.createJob(newJob(130));
    briefer.look();
    expect(calls.splice(0)).toEqual(["2:100", "3:1", "4:100", "2:100", "4:30", "2:100", "2:100"]);
    // What comes while all are busy makes fuller batches.
    store.createJob(newJob(1, { acceptsTasks: true }));
    briefer.look();
    store.appendTasks(5, "b", "h", () => newJob(20).tasks);
    briefer.look();
    expect(calls).toEqual([]);
    await end(true);
    expect(calls.splice(0)).toEqual(["5:21"]);
    for (let i = 0; i < 20 && calls.length < 6; i++) await end(true);
    expect(calls).toEqual(["2:100", "2:100", "2:100", "2:100", "2:100", "2:50"]);
    expect(store.briefings(1).map((b) => b.indices)).toEqual([[0]]);
  });

  it("tries a batch again after a pause, others before it, and after the third time gives its tasks to the agent without a briefing", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { store } = head();
      const { run, calls, end } = model(store);
      const told: unknown[] = [];
      const briefer = new Briefer(store, () => [run], (e) => told.push(e));
      const after = (ms: number) => {
        vi.setSystemTime(Date.now() + ms);
        briefer.look();
        return calls.splice(0);
      };
      store.createJob(newJob(3));
      expect(after(0)).toEqual(["1:3"]);
      await end(false);
      store.createJob(newJob(1));
      expect(after(9_999)).toEqual([]);
      expect(after(1)).toEqual(["2:1"]);
      store.cancelTask(store.listTasks({ jobId: 1, limit: 1, order: "index" })[0]!.id);
      await end(true);
      expect(calls.splice(0)).toEqual(["1:2"]);
      await end(false);
      expect(after(59_999)).toEqual([]);
      expect(after(1)).toEqual(["1:2"]);
      store.createJob(newJob(1));
      expect(told).toEqual([]);
      await end(false);
      expect(told).toEqual([{ type: "tasks_briefed", jobId: 1, tasks: 2 }]);
      expect(store.tasksForAgent()).toEqual(new Map([[1, [1, 2]], [2, [0]]]));
      // It is tried further.
      expect(after(60_000)).toEqual(["3:1"]);
      await end(true);
      expect(after(539_999)).toEqual([]);
      expect(after(1)).toEqual(["1:2"]);
      await end(true);
      expect(store.briefings(1).map((b) => b.indices)).toEqual([[1, 2]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("tries one batch at a time while nothing can be written, and then all that wait are given to the agent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { store } = head();
      const { run, calls, open, end } = model(store);
      const briefer = new Briefer(store, () => [run], nothing);
      store.createJob(newJob(1000));
      briefer.look();
      expect(calls.splice(0)).toHaveLength(8);
      // Those that were under way together count once.
      while (open.length) await end(false);
      for (const pause of [10_000, 60_000]) {
        briefer.look();
        expect(calls).toEqual([]);
        expect(store.awaitsBriefing(1)).toBe(true);
        vi.setSystemTime(Date.now() + pause);
        briefer.look();
        expect(calls.splice(0)).toHaveLength(1);
        await end(false);
      }
      expect([...store.tasksForAgent().values()].flat()).toHaveLength(1000);
      vi.setSystemTime(Date.now() + 60_000);
      briefer.look();
      expect(calls.splice(0)).toHaveLength(1);
      await end(true);
      // All are written at last.
      vi.setSystemTime(Date.now() + 600_000);
      briefer.look();
      while (open.length) await end(true);
      expect(store.briefingsShown(1)).toMatchObject({ count: 10 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("goes on with the next model if one does not answer, leaves out one that cannot, and uses none of a list that was changed", async () => {
    const { store } = head();
    store.createJob(newJob(1));
    const [silent, next, failing, removed, fresh] = ["silent ", "next ", "failing ", "removed ", "new "].map((name) => model(store, name));
    let runners: BriefingRunner[] = [Object.assign(model(store).run.bind(null), { unusable: true }), silent!.run, next!.run];
    const briefer = new Briefer(store, () => runners, nothing);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      briefer.look();
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      expect([silent!.calls, next!.calls]).toEqual([["silent 1:1"], []]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(next!.calls).toEqual(["next 1:1"]);
      await next!.end(true);
      await briefer.idle();

      store.createJob(newJob(1));
      runners = [failing!.run, removed!.run];
      briefer.settingsChanged();
      briefer.look();
      runners = [fresh!.run];
      briefer.settingsChanged();
      await failing!.end(false);
      await vi.waitFor(() => expect(fresh!.calls).toEqual(["new 2:1"]));
      await fresh!.end(true);
      await briefer.idle();
      expect(removed!.calls).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops what is being written when the agent is turned off, or with the head", async () => {
    const { store } = head();
    store.createJob(newJob(101));
    const reasons: unknown[] = [];
    const until: BriefingRunner = (_, signal) => new Promise<boolean>((resolve) => signal.addEventListener("abort", () => (reasons.push(signal.reason), resolve(false))));
    let on = true;
    const briefer = new Briefer(store, () => (on ? [until, until] : []), nothing);
    briefer.look();
    on = false;
    briefer.settingsChanged();
    await briefer.idle();
    on = true;
    briefer.settingsChanged();
    briefer.look();
    await briefer.stop();
    briefer.look();
    expect(reasons).toEqual([TURNED_OFF, TURNED_OFF, INTERRUPTED, INTERRUPTED]);
  });
});

describe("the tasks that the agent is given", () => {
  /** Briefings of `per` tasks each on all tasks of a job, each with its own notes. */
  const write = (store: Store, jobId: number, kinds: string[], notes: string[][] = [], estimate = "") => {
    const tasks = store.listTasks({ jobId, state: "queued", limit: 10_000, order: "index" });
    const per = Math.ceil(tasks.length / kinds.length);
    kinds.forEach((kind, i) =>
      store.addBriefing(jobId, {
        runId: store.startAgentRun({ eventIds: [], briefs: jobId, provider: "p", model: "m", instructions: "", prompt: "" }), at: Date.now() + i, estimate,
        notes: (notes[i] ?? []).map((text) => ({ kind, text })),
        tasks: tasks.slice(i * per, (i + 1) * per).map((t, n) => ({ taskId: t.id, attempt: t.attempt, kind, memoryMb: 100 * (n + 1), basis: "kind" })),
      }));
  };
  const waiting = (store: Store) => (JSON.parse(JSON.stringify(snapshot(store, (x) => x).activeJobs)) as any[]).map((j) => [j.id, j.waiting]).sort();

  it("are at most a thousand, or as many as ended lately; the jobs take turns, and what came back is first", async () => {
    const { store } = testCluster({ briefings: true }).slaim;
    store.createJob(newJob(2000));
    store.createJob(newJob(30));
    store.createJob(newJob(700));
    store.createJob(newJob(5, { held: true }));
    for (const id of [1, 2, 3]) write(store, id, ["a"]);
    const given = () => [...store.tasksForAgent()].map(([id, of]) => [id, of.length]);
    expect(given()).toEqual([[1, 485], [2, 30], [3, 485]]);
    const [task] = store.listTasks({ jobId: 1, limit: 1, order: "index", offset: 1500 });
    startOn(store, task!, "m1");
    store.confirmTaskStart(task!.id);
    store.loseTask({ id: task!.id, attempt: 0 }, "memory_limit", { kill: false, memoryMb: 9 });
    expect(store.tasksForAgent().get(1)!.slice(0, 2)).toEqual([0, 1]);
    write(store, 1, ["a"]);
    expect(store.tasksForAgent().get(1)!.slice(0, 2)).toEqual([1500, 0]);
    vi.spyOn(store, "countFinishedSince").mockReturnValue(1400);
    expect(given()).toEqual([[1, 685], [2, 30], [3, 685]]);
  });

  it("come again after the others if a run did not place them, so that tasks that fit nowhere hide none; not if it failed", async () => {
    const own = scripted(new Error("out of order"), say("Nothing fits."), say("Nothing fits."), say("Nothing fits."));
    const c = testCluster({ briefings: true, model: own });
    const { store } = c.slaim;
    store.createJob(newJob(5));
    store.createJob(newJob(1));
    for (const id of [1, 2]) write(store, id, ["a"]);
    vi.spyOn(store, "mostForAgent").mockReturnValue(3);
    const given = () => [1, 2].map((id) => store.tasksForAgent().get(id));
    const run = () => runAgent(store, [], { model: own, provider: "p", modelName: "m", cost: () => 0, maxSteps: 3, wakeMinutes: 10, redact: (x) => x, signal: new AbortController().signal, hooks: { emit: () => {}, queuesChanged: () => {}, killsWaiting: () => {} } });
    expect(given()).toEqual([[0, 1], [0]]);
    expect(await run()).toBe(false);
    expect(given()).toEqual([[0, 1], [0]]);
    for (const next of [[2, 3], [4, 0], [1, 2]]) {
      expect(await run()).toBe(true);
      expect(given()).toEqual([next, [0]]);
    }
    // One with a new briefing is as new.
    write(store, 1, ["a"]);
    expect(given()).toEqual([[0, 1], [0]]);
  });

  it("are told of by kind, over all briefings of a job, equal notes once, with how many more there are", async () => {
    const { store } = testCluster({ briefings: true }).slaim;
    store.createJob(newJob(6));
    store.createJob(newJob(2));
    write(store, 1, ["a", "b", "a"], [["ran out of time"], ["new"], ["ran out of time", "one of them lost"]]);
    vi.spyOn(store, "mostForAgent").mockReturnValue(5);
    const note = (kind: string, text: string) => ({ kind, text, at: expect.any(String) });
    expect(waiting(store)).toEqual([
      [1, {
        notes: [note("a", "ran out of time"), note("b", "new"), note("a", "one of them lost")],
        kinds: [{ kind: "a", tasks: 3, needMb: { lowest: 100, median: 100, highest: 200 } }, { kind: "b", tasks: 2, needMb: { lowest: 100, median: 100, highest: 200 } }],
        notGiven: { briefed: 1 },
      }],
      [2, { notGiven: { notBriefedYet: 2 } }],
    ]);
  });

  it("are the same for the whole run, in what it is shown, asks for and places; and those it takes back are added", async () => {
    const c = testCluster({ briefings: true });
    await c.addMachine("m1");
    const { store } = c.slaim;
    store.createJob(newJob(6));
    write(store, 1, ["a"]);
    store.enqueue({ machine: "m1", jobId: 1, count: 1, indices: [5], fit: anySize });
    const most = vi.spyOn(store, "mostForAgent").mockReturnValue(2);
    const runId = store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" });
    const all = agentTools(store, runId, (x) => x, never, concernedWith(), { emit: () => {}, queuesChanged: () => {}, killsWaiting: () => {} });
    const use = async (name: keyof typeof all, input: object): Promise<any> => (all[name].execute as any)({ ...input, reason: "a test" }, { toolCallId: "t", messages: [], context: {} });
    most.mockReturnValue(1000);
    const pool = async () => (await use("query", { sql: "SELECT idx FROM pool ORDER BY idx" })).rows.map((r: any) => r.idx);
    expect(await pool()).toEqual([0, 1]);
    const enqueue = (entry: object = {}) => use("enqueue", { entries: [{ machine: "m1", jobId: 1, count: 100, ...entry }] }).then((r) => r.results[0]);
    expect(await enqueue({ where: "idx > 1" })).toMatchObject({ ok: false, error: "job 1 has no queued tasks that you are given and that meet the condition" });
    expect(await enqueue()).toMatchObject({ ok: true, tasks: 2 });
    expect(await enqueue()).toMatchObject({ ok: false, error: "job 1 has no queued tasks that you are given" });
    expect(await use("dequeue", { machine: "m1" })).toMatchObject({ ok: true });
    expect(await pool()).toEqual([0, 1, 5]);
    expect(await enqueue()).toMatchObject({ ok: true, tasks: 3 });
  });

  it("have estimates by the records of the moment when a run begins; one that cannot be renewed stays", async () => {
    const own = scripted(say("Done."));
    const c = testCluster({ briefings: true, model: own });
    const { store } = c.slaim;
    store.createJob(sized(1, 1, 1, 1));
    store.createJob(sized(2, 2));
    const byRuns = "SELECT idx, 'size ' || (env->>'SIZE') AS kind, (SELECT max(peakMemoryMb) FROM runs r WHERE r.env->>'SIZE' = pool.env->>'SIZE') AS memoryMb, 'kind' AS basis FROM pool";
    write(store, 1, ["old"], [], byRuns);
    write(store, 2, ["old"], [], "SELECT idx FROM pool WHERE idx = 0");
    ran(c, { 0: 120, 1: 340 });
    c.slaim.policy.emit({ type: "global_note_changed" });
    await c.slaim.policy.idle();
    const kinds = (id: number) => store.waitingByKind(id).map((k) => [k.kind, k.memoryMb?.highest]);
    expect(kinds(1)).toEqual([["size 1", 340]]);
    expect(kinds(2)).toEqual([["old", 200]]);
    expect(JSON.stringify(own.doGenerateCalls[0]!.prompt)).toContain("size 1");
    // What it is not given is left alone.
    ran(c, { 2: 500 });
    await renewEstimates(store, new Map([[2, [0, 1]]]), (x) => x, never);
    expect(kinds(1)).toEqual([["size 1", 340]]);
  });
});
