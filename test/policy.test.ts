import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/db.ts";
import { isCount, type PolicyEvent } from "../src/policy/events.ts";
import { INTERRUPTED } from "../src/policy/agent.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { agentTools, concernedWith, snapshot } from "../src/policy/tools.ts";
import { anySize, dir, job, newJob, NO_GAPS, putGlobalNote, tempDir, testCluster } from "./helpers.ts";
import { call, enqueue, say, scripted } from "./model.ts";

/** What the model was shown in its n-th call, as text. */
const shown = (model: MockLanguageModelV4, n = 0) => JSON.stringify(model.doGenerateCalls[n]!.prompt);

describe("events", () => {
  it("add up the tasks they count, per job and machine, until a run is given them", () => {
    const store = new Store(join(tempDir(), "slaim.db"));
    const finished = (jobId: number, machine: string | null, succeeded: number, failed = 0, cancelled = 0): PolicyEvent =>
      ({ type: "tasks_finished", jobId, machine, succeeded, failed, cancelled });
    for (let i = 0; i < 1000; i++) store.addAgentEvent(finished(1, `m${i % 2}`, 1, i % 10 === 0 ? 1 : 0));
    store.addAgentEvent(finished(1, null, 0, 0, 5));
    store.addAgentEvent(finished(2, "m0", 3));
    store.addAgentEvent({ type: "tasks_queued", jobId: 1, tasks: 10 });
    store.addAgentEvent({ type: "tasks_queued", jobId: 1, tasks: 5 });
    store.addAgentEvent({ type: "tasks_lost", jobId: 1, machine: "m1", tasks: 2 });
    store.addAgentEvent({ type: "tasks_lost", jobId: 1, machine: "m1", tasks: 1 });
    const taken = store.takeAgentEvents(100);
    expect(taken.map((e) => e.event)).toEqual([
      finished(1, "m0", 500, 100),
      finished(1, "m1", 500, 0),
      finished(1, null, 0, 0, 5),
      finished(2, "m0", 3),
      { type: "tasks_queued", jobId: 1, tasks: 15 },
      { type: "tasks_lost", jobId: 1, machine: "m1", tasks: 3 },
    ]);
    // Once a run has them, later ones are counted apart: that run did not see them.
    const run = store.startAgentRun({ eventIds: taken.map((e) => e.id), provider: "p", model: "m", instructions: "", prompt: "" });
    store.addAgentEvent(finished(1, "m0", 1));
    expect(store.takeAgentEvents(100).map((e) => e.event)).toEqual([...taken.map((e) => e.event), finished(1, "m0", 1)]);
    store.finishAgentRun(run, { summary: "" });
    expect(store.takeAgentEvents(100).map((e) => e.event)).toEqual([finished(1, "m0", 1)]);
    expect(isCount(finished(1, "m0", 1))).toBe(true);
    expect(isCount({ type: "machine_changed", machine: "m0", status: "ready" })).toBe(false);
  });
});

describe("coalescing", () => {
  it("runs one agent at a time and batches what arrives meanwhile", async () => {
    const batches: PolicyEvent[][] = [];
    let release!: () => void;
    let active = 0;
    const store = new Store(join(tempDir(), "slaim.db"));
    const engine = new PolicyEngine(
      store,
      () => [async (events) => {
        expect(++active).toBe(1);
        batches.push(events.map((e) => e.event));
        const run = store.startAgentRun({ eventIds: events.map((e) => e.id), provider: "p", model: "m", instructions: "", prompt: "" });
        if (batches.length === 1) await new Promise<void>((r) => (release = r));
        store.finishAgentRun(run, { summary: "" });
        active--;
        return true;
      }],
      { redact: (x) => x, gaps: () => NO_GAPS },
    );
    const session = (sessionId: number): PolicyEvent => ({ type: "session_started", sessionId, messageId: sessionId, user: "a", text: "x" });

    engine.emit(session(1));
    engine.emit(session(2)); // same instant: same batch
    await new Promise((r) => setTimeout(r, 5));
    expect(batches).toHaveLength(1);
    engine.emit(session(3)); // during the run
    engine.emit({ type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 1, failed: 0, cancelled: 0 });
    engine.emit({ type: "global_note_changed" });
    await new Promise((r) => setTimeout(r, 5));
    expect(batches).toHaveLength(1);
    release();
    await engine.idle();

    expect(batches.map((b) => b.map((e) => (e.type === "session_started" ? e.sessionId : e.type)))).toEqual([[1, 2], [3, "tasks_finished", "global_note_changed"]]);
    engine.emit(session(4)); // idle again: a new run
    await engine.idle();
    expect(batches).toHaveLength(3);
  });

  it("ignores everything when no agent is configured, and then nothing starts", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    expect((await c.api(null, "GET", "/api/info")).body.agentEnabled).toBe(false);
    const { body: r } = await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await c.api("alice", "POST", "/api/jobs", job(2));
    await c.tick();
    await c.slaim.policy.idle();
    expect((await c.api("alice", "GET", `/api/sessions/${r.id}`)).body.status).toBe("open");
    expect((await c.api("alice", "GET", "/api/jobs/1")).body).toMatchObject({ state: "queued", taskCounts: { queued: 2 } });
    expect(c.executor.workers.get("m1")!.tasks.size).toBe(0);
  });
});

describe("state", () => {
  it("shows of a queue the jobs that waited longest and of a job the machines with most of its tasks, and counts the rest", async () => {
    const c = testCluster();
    const store = c.slaim.store;
    for (let m = 1; m <= 7; m++) await c.addMachine(`m${m}`);
    for (let j = 1; j <= 7; j++) store.createJob(newJob(28));
    // Job j has 8 - m tasks in m's queue, so m1 has most; and the older the job, the longer its tasks wait.
    for (let j = 1; j <= 7; j++) for (let m = 1; m <= 7; m++) store.enqueue({ machine: `m${m}`, jobId: j, count: 8 - m, fit: anySize });
    const state = snapshot(store);
    const m1 = state.machines.find((m) => m.name === "m1")!.queue as any;
    expect(m1.tasks).toBe(49);
    expect(m1.jobs.map((j: any) => j.jobId)).toEqual([1, 2, 3, 4, 5]);
    expect(m1.otherJobs).toEqual({ count: 2, tasks: 14 });
    const job1 = state.activeJobs.find((j) => j.id === 1)! as any;
    expect(job1.pendingOn).toEqual({ m1: 7, m2: 6, m3: 5, m4: 4, m5: 3 });
    expect(job1.pendingOnOtherMachines).toEqual({ count: 2, tasks: 3 });
    expect(job1.taskCounts).toEqual({ pending: 28 });
  });
});

describe("query_machine", () => {
  it("shows a long queue a part at a time, in its order, also as it changes between calls", async () => {
    const c = testCluster();
    const store = c.slaim.store;
    await c.addMachine("m1");
    store.updateMachine("m1", { draining: true });
    for (let j = 1; j <= 150; j++) store.createJob(newJob(3));
    // 150 runs of 2 tasks each: jobs 1 to 150 in turn; each job's third task waits in the global queue.
    for (let j = 1; j <= 150; j++) store.enqueue({ machine: "m1", jobId: j, count: 2, fit: anySize });
    const runId = store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" });
    const tools = agentTools(store, runId, (x) => x, new AbortController().signal, concernedWith(), { emit: () => {}, queuesChanged: () => {}, killsWaiting: () => {} });
    const query = async (input: { machine: string; after?: number }) =>
      (await tools.query_machine.execute!(input, { toolCallId: "t", messages: [], context: {} })) as any;
    const jobs = (answer: any) => answer.queue.map((r: any) => r.jobId);

    const first = await query({ machine: "m1" });
    expect(first).toMatchObject({ queuedTasks: 300, tasksNotShown: 100 });
    expect(jobs(first)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    // Meanwhile job 120 moves to the front and job 1's third task is put at the end.
    store.reorder({ machine: "m1", jobId: 120, to: "front" });
    store.enqueue({ machine: "m1", jobId: 1, count: 1, fit: anySize });
    const second = await query({ machine: "m1", after: first.next });
    expect(second.queuedTasks).toBe(301);
    expect(second.next).toBeUndefined();
    expect(jobs(second)).toEqual([...Array.from({ length: 50 }, (_, i) => i + 101).filter((j) => j !== 120), 1]);
    expect((await query({ machine: "m1" })).queue[0]).toMatchObject({ jobId: 120, tasks: 2 });

    // The queue shrinks below where the first answer ended; what is put at the end then still follows it.
    const third = await query({ machine: "m1" });
    store.dequeue({ machine: "m1", count: 251 });
    expect(store.enqueue({ machine: "m1", jobId: 2, count: 1, fit: anySize })).toBe(1);
    const fourth = await query({ machine: "m1", after: third.next });
    expect(fourth).toMatchObject({ queuedTasks: 51 });
    expect(jobs(fourth)).toEqual([2]);
  });

  it("splits a run where the indices have a gap, also across pages", async () => {
    const c = testCluster();
    const store = c.slaim.store;
    await c.addMachine("m1");
    store.updateMachine("m1", { draining: true });
    store.createJob(newJob(10));
    // Tasks 0-1, then 4-5 and 8 of job 1 follow each other in the queue, as after a backfill took 2-3 and 6-7.
    for (const [firstIndex, lastIndex] of [[0, 1], [4, 5], [8, 8]] as const) {
      store.enqueue({ machine: "m1", jobId: 1, count: 10, firstIndex, lastIndex, fit: anySize });
    }
    const run = (r: { firstIndex: number; lastIndex: number; tasks: number }) => [r.firstIndex, r.lastIndex, r.tasks];
    expect(store.queueOrder("m1", 10).runs.map(run)).toEqual([[0, 1, 2], [4, 5, 2], [8, 8, 1]]);
    const paged = [];
    for (let page = store.queueOrder("m1", 1); ; page = store.queueOrder("m1", 1, page.next!)) {
      paged.push(...page.runs.map(run));
      if (page.next === null) break;
    }
    expect(paged).toEqual([[0, 1, 2], [4, 5, 2], [8, 8, 1]]);
  });
});

describe("agent", () => {
  it("answers a session for exclusive use of a machine by what it puts in the queues, with reasons on record", async () => {
    const endsAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const model = scripted(
      call(["resolve_session", { sessionId: 1, status: "lasting", endsAt, reason: "m1 is yours for two days: nobody else's tasks go there" }]),
      say("m1 is alice's for two days."),
      call(["enqueue", { entries: [{ machine: "m2", jobId: 1, count: 3 }], reason: "session 1: m1 is alice's" }]),
      say("Put job 1 on m2."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    await c.addMachine("m2", { cores: 1 });
    c.slaim.store.setGlobalNote("alice may have machines to herself");
    const { body: r } = await c.api("alice", "POST", "/api/sessions", { text: "I need m1 exclusively for two days" });
    expect(r).toMatchObject({ id: 1, status: "open", user: "alice", jobId: null, text: "I need m1 exclusively for two days", messages: 1 });
    await c.slaim.policy.idle();

    // The model saw the session, the global note and the cluster state.
    const first = shown(model);
    expect(first).toContain("I need m1 exclusively for two days");
    expect(first).toContain("## Global note");
    expect(first).toContain("alice may have machines to herself");
    expect(first).toContain("openSessions");

    const resolved = (await c.api("alice", "GET", "/api/sessions/1")).body;
    expect(resolved).toMatchObject({ status: "lasting", resolution: "m1 is yours for two days: nobody else's tasks go there", agentSummary: "m1 is alice's for two days." });
    expect(resolved.agentChanges.map((e: any) => [e.action, e.reason])).toEqual([["resolve_session", "m1 is yours for two days: nobody else's tasks go there"]]);

    // bob's tasks go where the agent put them: not on m1.
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("bob", "POST", "/api/jobs", job(3));
    await c.settle();
    expect(shown(model, 2)).toContain("m1 is yours for two days"); // the lasting session
    expect((await c.api("bob", "GET", "/api/tasks?state=running")).body.map((t: any) => t.machine)).toEqual(["m2"]);
    expect((await c.api("bob", "GET", "/api/jobs/1")).body).toMatchObject({ taskCounts: { running: 1, pending: 2 }, pendingOn: [{ machine: "m2", tasks: 2 }] });

    // The agent log shows the runs; filling the queues is logged, but not shown as a change that needs attention.
    const runs = (await c.api("bob", "GET", "/api/agent/runs")).body;
    expect(runs[1]).toMatchObject({ summary: "m1 is alice's for two days.", error: null });
    expect(runs[1].events).toMatchObject([{ type: "session_started", sessionId: 1, messageId: 1 }]);
    expect(runs[0].changes).toMatchObject([{ action: "enqueue", detail: { machine: "m2", jobId: 1, tasks: 3 }, reason: "session 1: m1 is alice's" }]);
    const attention = (await c.api("bob", "GET", "/api/cluster/summary")).body.attention;
    expect(attention.filter((a: any) => a.kind === "agent").map((a: any) => a.action)).toEqual(["resolve_session"]);
  });

  it("sees what each task of a mixed job declares, and an open job without tasks", async () => {
    const model = scripted(call(["query_state", {}], ["query_job", { jobId: 1 }], ["query_job", { jobId: 2 }]), say("Looked."));
    const c = testCluster({ model });
    await c.api("alice", "POST", "/api/jobs", {
      resources: { cores: 1, memoryMb: 500 },
      tasks: [{ command: "./small" }, { command: "./big", resources: { cores: 8, memoryMb: 64000, gpus: 2, diskMb: 900 } }],
    });
    await c.api("alice", "POST", "/api/jobs", { open: true });
    await putGlobalNote(c, "look around");
    await c.slaim.policy.idle();

    const results = model.doGenerateCalls[1]!.prompt.flatMap((m) => (m.role === "tool" ? m.content : []))
      .map((part) => ((part as any).output.value) as any);
    const [state, mixed, empty] = results;
    expect(state.activeJobs).toMatchObject([
      { id: 2, state: "idle", acceptsTasks: true, perTask: null },
      { id: 1, state: "queued", perTask: { min: { cores: 1, memoryMb: 500, gpus: 0 }, max: { cores: 8, memoryMb: 64000, gpus: 2 } } },
    ]);
    expect(mixed.tasks).toMatchObject([
      { command: "./small", state: "queued", machine: null, index: 0, cores: 1, memoryMb: 500, gpus: 0, diskMb: 0 },
      { command: "./big", cores: 8, memoryMb: 64000, gpus: 2, diskMb: 900 },
    ]);
    expect(empty).toMatchObject({ job: { state: "idle", taskResources: null }, tasks: [] });
  });

  it("puts a job first on its intent, and the dispatcher follows the queue", async () => {
    const model = scripted(
      enqueue("m1", 1),
      say("Queued job 1."),
      call(["enqueue", { entries: [{ machine: "m1", jobId: 2, count: 1 }], reason: "nothing against it" }]),
      call(["reorder", { jobId: 2, machine: "m1", to: "front", reason: "paper deadline on Friday" }]),
      say("Put job 2 first."),
      say("Nothing to do."), // a task finished
    );
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 1 });
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("alice", "POST", "/api/jobs", { ...job(2), tasks: [{ command: "./a 1" }, { command: "./a 2" }] });
    await c.settle();
    await c.api("bob", "POST", "/api/jobs", { ...job(1), intent: "urgent, paper deadline Friday", tasks: [{ command: "./b" }] });
    await c.slaim.policy.idle();
    expect(shown(model, 2)).toContain("urgent, paper deadline Friday");
    const [reordered] = (await c.api("bob", "GET", "/api/agent/runs")).body[0].changes.filter((e: any) => e.action === "reorder");
    expect(reordered).toMatchObject({ detail: { machine: "m1", jobId: 2, tasks: 1, to: "front" }, reason: "paper deadline on Friday" });

    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    // bob's task starts before alice's second.
    expect((await c.api("bob", "GET", "/api/tasks/3")).body.state).toBe("running");
    expect((await c.api("bob", "GET", "/api/tasks/2")).body).toMatchObject({ state: "pending", machine: "m1" });
    // The finished task woke the agent.
    await c.slaim.policy.idle();
    expect(model.doGenerateCalls).toHaveLength(6);
    expect((await c.api("bob", "GET", "/api/agent/runs")).body[0].events).toEqual([{ type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 1, failed: 0, cancelled: 0 }]);
    // The prompt adds how many of the job's tasks wait in that machine's queue.
    expect(shown(model, 5)).toContain('\\"cancelled\\":0,\\"pendingThere\\":1');
  });

  it("reports tool errors to the model, and offers no scheduler parameters", async () => {
    const model = scripted(
      call(
        ["enqueue", { entries: [{ machine: "nope", jobId: 1, count: 1 }, { machine: "m1", jobId: 999, count: 1 }], reason: "x" }],
        ["dequeue", { reason: "x" }],
        ["dequeue", { jobId: 1, count: 2, reason: "x" }],
        ["dequeue", { machine: "m1", reason: "x" }],
        ["reorder", { jobId: 1, to: "front", reason: "x" }],
        ["cancel_wakeup", { wakeupId: 5, reason: "x" }],
        ["set_scheduler_params", { slowStartTasks: 1, reason: "be careful with memory" }],
        ["query_machine", { machine: "nope" }],
      ),
      say("Done."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1, { hold: true }));
    await c.slaim.policy.idle();

    const second = shown(model, 1);
    for (const error of [
      "no machine nope", "no job 999", "name a machine, a job or both", "count needs a machine", "no pending tasks in m1's queue",
      "no pending tasks of job 1", "no pending wake-up 5", "unavailable tool 'set_scheduler_params'",
    ]) expect(second).toContain(error);
    const [run] = (await c.api("admin", "GET", "/api/agent/runs")).body;
    expect(run.changes).toEqual([]);
    expect(c.slaim.store.getParams().slowStartTasks).toBe(2);
  });

  it("enqueues only tasks that can run on the machine, and says why not", async () => {
    const entry = (machine: string, jobId: number, over: Record<string, unknown> = {}) => ({ machine, jobId, count: 10, ...over });
    const model = scripted(
      call(["enqueue", {
        entries: [
          entry("arm", 1), // another architecture
          entry("x86", 2), // a label it lacks
          entry("x86", 3), // too large, each
          entry("x86", 4), // some too large
          entry("x86", 5), // held by its owner
          entry("fresh", 1), // not probed
          entry("x86", 1, { firstIndex: 5 }), // none in that range
          entry("x86", 1, { count: 1, firstIndex: 1 }),
          entry("x86", 1),
        ],
        reason: "fill x86",
      }]),
      call(["enqueue", { entries: [entry("x86", 1), entry("x86", 6)], reason: "again" }]),
      say("Queued what can run."),
    );
    const c = testCluster({ model });
    await c.addMachine("arm", { arch: "arm64" });
    await c.addMachine("x86", { cores: 8, memoryMb: 16000, gpus: 1 }, { capCores: 4 });
    c.executor.addWorker("fresh");
    c.slaim.store.addMachine({ name: "fresh", host: "fresh", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    const store = c.slaim.store;
    const submit = (body: Record<string, unknown>) => store.createJob({
      user: "alice", name: "", intent: "", os: null, arch: null, labels: [], token: "t", held: false,
      tasks: [{ command: "./x", env: {}, fingerprint: "./x", cores: 1, memoryMb: 100, gpus: 0, diskMb: 0 }],
      ...body,
    });
    const task = (over: Record<string, number>) => ({ command: "./x", env: {}, fingerprint: "./x", cores: 1, memoryMb: 100, gpus: 0, diskMb: 0, ...over });
    submit({ arch: "x86_64", tasks: [task({}), task({}), task({})] });
    submit({ labels: ["fast"] });
    submit({ tasks: [task({ cores: 5 }), task({ memoryMb: 17000 }), task({ gpus: 2 })] });
    submit({ tasks: [task({}), task({ cores: 6 })] });
    submit({ held: true });
    submit({ tasks: [task({})] });
    store.cancelJob(6);
    store.setParams({ slowStartTasks: 10 });
    await putGlobalNote(c, "fill the machines");
    await c.settle();

    const results = (n: number) => (model.doGenerateCalls[n]!.prompt.at(-1)!.content[0] as any).output.value.results;
    const has = "x86 has 4 cores, 16000 MB of memory and 1 GPUs";
    expect(results(1)).toEqual([
      { machine: "arm", jobId: 1, ok: false, error: "arm is not what the job asks for: architecture x86_64 (arm has arm64)" },
      { machine: "x86", jobId: 2, ok: false, error: "x86 is not what the job asks for: label fast" },
      { machine: "x86", jobId: 3, ok: false, error: `the queued tasks of job 3 need more than ${has}` },
      { machine: "x86", jobId: 4, ok: true, tasks: 1, tooLarge: 1, why: `1 of its queued tasks need more than ${has}: they stay queued` },
      { machine: "x86", jobId: 5, ok: false, error: "job 5 is held by its owner until they start it: you are told when they do" },
      { machine: "fresh", jobId: 1, ok: false, error: "fresh has not been probed yet: its size is not known" },
      { machine: "x86", jobId: 1, ok: false, error: "job 1 has no queued tasks in that range" },
      { machine: "x86", jobId: 1, ok: true, tasks: 1 },
      { machine: "x86", jobId: 1, ok: true, tasks: 2 },
    ].map(({ machine, jobId, ...r }) => ({ machine, jobId, ...r })));
    expect(results(2)).toEqual([
      { machine: "x86", jobId: 1, ok: false, error: "job 1 has no queued tasks" },
      { machine: "x86", jobId: 6, ok: false, error: "job 6 is finished: cancelled" },
    ]);
    expect(store.listTasks({ jobId: 1, limit: 3 }).map((t) => [t.idx, t.state, t.machine])).toEqual([[0, "running", "x86"], [1, "running", "x86"], [2, "running", "x86"]]);
    expect(store.getJobSummary(4)).toMatchObject({ taskCounts: { running: 1, queued: 1 } });
    // Each entry that put tasks in a queue is on record with the reason.
    const run = (await c.api("admin", "GET", "/api/agent/runs")).body.at(-1);
    expect(run.changes.map((e: any) => [e.action, e.detail.jobId, e.detail.tasks, e.reason])).toEqual([
      ["enqueue", 4, 1, "fill x86"], ["enqueue", 1, 1, "fill x86"], ["enqueue", 1, 2, "fill x86"],
    ]);
  });

  it("takes tasks back from a queue and moves them, and shows a machine's queue in its order", async () => {
    const model = scripted(
      call(["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 4 }, { machine: "m1", jobId: 2, count: 3 }, { machine: "m2", jobId: 2, count: 2 }], reason: "fill" }]),
      call(["query_machine", { machine: "m1" }]),
      call(["dequeue", { machine: "m1", count: 2, reason: "m1 is too full" }]),
      call(["reorder", { jobId: 2, to: "front", reason: "job 2 first" }]),
      call(["query_machine", { machine: "m1" }]),
      call(["dequeue", { jobId: 2, reason: "job 2 waits" }]),
      say("Done."),
    );
    const c = testCluster({ model });
    const store = c.slaim.store;
    for (const name of ["m1", "m2"]) {
      await c.addMachine(name);
      store.updateMachine(name, { draining: true }); // nothing starts: the queues stay as the agent leaves them
    }
    for (const user of ["alice", "bob"]) store.createJob({ ...newJob(5), user });
    await putGlobalNote(c, "look after the queues");
    await c.slaim.policy.idle();

    const result = (n: number, i = 0) => (model.doGenerateCalls[n]!.prompt.at(-1)!.content[i] as any).output.value;
    const queue = (q: any) => q.queue.map((r: any) => [r.jobId, r.firstIndex, r.lastIndex, r.tasks]);
    expect(queue(result(2))).toEqual([[1, 0, 3, 4], [2, 0, 2, 3]]);
    expect(result(3).changes).toEqual([{ machine: "m1", jobId: 2, tasks: 2 }]);
    expect(result(4).changes).toEqual([{ machine: "m1", jobId: 2, tasks: 1, to: "front" }, { machine: "m2", jobId: 2, tasks: 2, to: "front" }]);
    expect(queue(result(5))).toEqual([[2, 0, 0, 1], [1, 0, 3, 4]]);
    expect(result(6).changes).toEqual([{ machine: "m1", jobId: 2, tasks: 1 }, { machine: "m2", jobId: 2, tasks: 2 }]);
    expect(store.getJobSummary(2)).toMatchObject({ state: "queued", taskCounts: { queued: 5 }, pendingOn: [] });
    expect(store.getJobSummary(1)).toMatchObject({ state: "pending", pendingOn: [{ machine: "m1", tasks: 4 }] });
    const [run] = (await c.api("admin", "GET", "/api/agent/runs")).body;
    expect(run.changes.map((e: any) => [e.action, e.detail, e.reason])).toEqual([
      ["enqueue", { machine: "m1", jobId: 1, tasks: 4 }, "fill"],
      ["enqueue", { machine: "m1", jobId: 2, tasks: 3 }, "fill"],
      ["enqueue", { machine: "m2", jobId: 2, tasks: 2 }, "fill"],
      ["dequeue", { machine: "m1", jobId: 2, tasks: 2 }, "m1 is too full"],
      ["reorder", { machine: "m1", jobId: 2, tasks: 1, to: "front" }, "job 2 first"],
      ["reorder", { machine: "m2", jobId: 2, tasks: 2, to: "front" }, "job 2 first"],
      ["dequeue", { machine: "m1", jobId: 2, tasks: 1 }, "job 2 waits"],
      ["dequeue", { machine: "m2", jobId: 2, tasks: 2 }, "job 2 waits"],
    ]);
  });

  it("makes no change whose reason could not be logged", async () => {
    const model = scripted(
      call(
        ["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "urgent" }],
        ["dequeue", { jobId: 2, reason: "later" }],
        ["schedule_wakeup", { at: new Date(Date.now() + 60_000).toISOString(), note: "look again", reason: "later" }],
      ),
      say("Tried."),
    );
    const c = testCluster({ model });
    const store = c.slaim.store;
    await c.addMachine("m1");
    store.updateMachine("m1", { draining: true });
    store.createJob(newJob(1));
    store.createJob(newJob(1));
    c.enqueue(2, "m1");
    store.logAgentAction = () => {
      throw new Error("database is full");
    };
    await putGlobalNote(c, "go");
    await c.slaim.policy.idle();
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(shown(model, 1)).toContain("database is full");
    expect(store.getTask(1)!.state).toBe("queued");
    expect(store.getTask(2)!.state).toBe("pending");
    expect(store.pendingWakeups()).toEqual([]);
    expect((await c.api("alice", "GET", "/api/agent/runs")).body[0].changes).toEqual([]);
  });

  it("enqueues a task that needs more disk than is free now: it waits until a poll finds enough", async () => {
    const model = scripted(call(["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "fill m1" }]), say("Queued."));
    const c = testCluster({ model });
    await c.addMachine("m1", { freeDiskMb: 1000 });
    await c.api("alice", "POST", "/api/jobs", job(1, { resources: { cores: 1, memoryMb: 100, diskMb: 5000 } }));
    await c.settle();
    expect(c.slaim.store.getTask(1)).toMatchObject({ state: "pending", machine: "m1" });
    await c.tick();
    expect(c.slaim.store.getTask(1)!.state).toBe("pending");
    c.executor.workers.get("m1")!.probe.freeDiskMb = 8000; // files were cleaned up
    await c.tick();
    expect(c.slaim.store.getTask(1)).toMatchObject({ state: "running", machine: "m1" });
  });

  it("enqueues nothing on a machine whose SSH settings changed until a probe of it succeeds", async () => {
    const c = testCluster();
    const store = c.slaim.store;
    await c.addMachine("m1");
    store.createJob(newJob(2));
    const tools = agentTools(store, store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" }), (x) => x,
      new AbortController().signal, concernedWith(), { emit: () => {}, queuesChanged: () => {}, killsWaiting: () => {} });
    const enqueue = async () =>
      ((await tools.enqueue.execute!({ entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "x" }, { toolCallId: "t", messages: [], context: {} })) as any).results[0];
    c.executor.workers.get("m1")!.reachable = false; // the new account cannot log in
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/ssh", { sshUser: "other" })).body).toMatchObject({ status: "unprobed", cores: 8 }); // its size from before
    expect(await enqueue()).toEqual({ machine: "m1", jobId: 1, ok: false, error: "m1 has not been probed yet: its size is not known" });
    c.executor.workers.get("m1")!.reachable = true;
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/probe")).body.status).toBe("ready");
    expect(await enqueue()).toEqual({ machine: "m1", jobId: 1, ok: true, tasks: 1 });
  });

  it("keeps the enqueue entries that went in when a later one fails, and asks for a scheduling pass for them", async () => {
    const c = testCluster();
    const store = c.slaim.store;
    await c.addMachine("m1");
    store.createJob(newJob(2));
    store.createJob(newJob(2));
    const runId = store.startAgentRun({ eventIds: [], provider: "p", model: "m", instructions: "", prompt: "" });
    let passes = 0;
    const tools = agentTools(store, runId, (x) => x, new AbortController().signal, concernedWith(), { emit: () => {}, queuesChanged: () => void passes++, killsWaiting: () => {} });
    const log = store.logAgentAction.bind(store);
    vi.spyOn(store, "logAgentAction").mockImplementationOnce(log).mockImplementationOnce(() => {
      throw new Error("disk I/O error");
    });
    const entries = [{ machine: "m1", jobId: 1, count: 2 }, { machine: "m1", jobId: 2, count: 2 }];
    await expect(tools.enqueue.execute!({ entries, reason: "fill m1" }, { toolCallId: "t", messages: [], context: {} })).rejects.toThrow("disk I/O error");
    expect(passes).toBe(1);
    expect(store.getJobSummary(1)).toMatchObject({ taskCounts: { pending: 2 } });
    expect(store.getJobSummary(2)).toMatchObject({ taskCounts: { queued: 2 } }); // rolled back
    expect(store.getAgentRun(runId)!.changes.map((e) => [e.action, e.detail])).toEqual([["enqueue", { machine: "m1", jobId: 1, tasks: 2 }]]);
  });

  it("offers the model no tool that starts tasks, runs commands or reads files", async () => {
    const model = scripted(say("Nothing to do."));
    const c = testCluster({ model });
    await c.api("alice", "POST", "/api/sessions", { text: "hello" });
    await c.slaim.policy.idle();
    const tools = (model.doGenerateCalls[0]!.tools ?? []).map((t) => t.name).sort();
    expect(tools).toEqual([
      "cancel_job", "cancel_wakeup", "dequeue", "end_session", "enqueue", "list_jobs", "query_job", "query_machine", "query_session", "query_state",
      "reorder", "resolve_session", "schedule_wakeup", "send_message", "set_global_note", "set_machine_note",
    ]);
  });

  it("is woken by finished tasks, counted per job and machine, and records a failing run", async () => {
    const c = testCluster({ model: scripted(enqueue("m1", 1), say("Queued."), new Error("model unavailable")) });
    await c.addMachine("m1");
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("alice", "POST", "/api/jobs", job(3));
    await c.settle();
    c.executor.finish(dir("1-0"), 2);
    c.executor.finish(dir("2-0"), 0);
    c.executor.finish(dir("3-0"), 0);
    await c.tick();
    await c.slaim.policy.idle();
    const runs = (await c.api("alice", "GET", "/api/agent/runs")).body;
    expect(runs).toHaveLength(2); // the next attempt comes after a pause
    expect(runs[0].events).toEqual([{ type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 2, failed: 1, cancelled: 0 }]);
    expect(runs[0].error).toContain("model unavailable");
  });

  it("is told of a machine that became ready, draining, unreachable or was removed, and of tasks lost with it", async () => {
    const model = new MockLanguageModelV4({ doGenerate: async () => say("Noted.") });
    const c = testCluster({ model, monitor: { unreachableAfterPolls: 1 } });
    const events = () => c.slaim.store.listAgentRuns({ limit: 100 }).flatMap((r) => c.slaim.store.getAgentRun(r.id)!.events).reverse();
    c.executor.addWorker("m1");
    await c.api("admin", "POST", "/api/admin/machines", { name: "m1" });
    await c.slaim.policy.idle();
    await c.api("alice", "POST", "/api/jobs", job(3));
    await c.slaim.policy.idle();
    c.enqueue(1, "m1", 2);
    await c.slaim.dispatcher.settled();
    c.executor.workers.get("m1")!.reachable = false;
    await c.tick();
    await c.slaim.policy.idle();
    c.executor.workers.get("m1")!.reachable = true;
    await c.tick();
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await c.slaim.policy.idle();
    await c.tick(); // no change: no event
    await c.api("admin", "DELETE", "/api/admin/machines/m1");
    await c.slaim.policy.idle();
    expect(events().filter((e: any) => e.type !== "job_submitted")).toEqual([
      { type: "machine_changed", machine: "m1", status: "ready" },
      { type: "queue_empty", machine: "m1" }, // both of its tasks were started, and a third is queued
      { type: "tasks_lost", jobId: 1, machine: "m1", tasks: 2 },
      { type: "machine_changed", machine: "m1", status: "unreachable" },
      { type: "machine_changed", machine: "m1", status: "ready" },
      { type: "machine_changed", machine: "m1", status: "draining" },
      { type: "machine_changed", machine: "m1", status: "removed" },
    ]);
    expect(c.slaim.store.listTasks({ jobId: 1, limit: 3 }).map((t) => [t.state, t.attempt])).toEqual([["queued", 1], ["queued", 1], ["queued", 0]]);
  });

  it("on shutdown, starts and sends no more tasks, stops a running agent, and waits for the starts already sent", async () => {
    const model = new MockLanguageModelV4({ doGenerate: () => new Promise(() => {}) }); // thinks for ever, and heeds no signal
    let on = false; // at first, so that the test puts the tasks in the queue itself
    const c = testCluster({ agentModel: () => (on ? model : null) });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1)); // in no queue: it waits for the agent
    const realStart = c.executor.startTask.bind(c.executor);
    const gate = () => {
      let open!: () => void;
      return { opened: new Promise<void>((r) => (open = r)), open };
    };
    const [answer, session] = [gate(), gate()];
    c.executor.startTask = async (target, spec, stillWanted) => {
      if (spec.runDir === dir("2-0", 2, "bob")) {
        const sent = await realStart(target, spec, stillWanted); // sent at once; the answer takes its time
        await answer.opened;
        return sent;
      }
      await session.opened; // waits for a free session to the worker
      return realStart(target, spec, stillWanted);
    };
    await c.api("bob", "POST", "/api/jobs", job(1));
    c.enqueue(2, "m1"); // task 2: its start command is sent
    await c.api("bob", "POST", "/api/jobs", job(1, { tasks: [{ command: "./other" }] }));
    c.enqueue(3, "m1"); // task 3: its start is queued
    on = true;
    c.slaim.policy.settingsChanged();
    await c.api("alice", "POST", "/api/sessions", { text: "please start my job" });

    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    const stopped = c.slaim.stop(); // the agent is still thinking; must not close the database under the start
    session.open();
    await vi.waitFor(() => expect(c.slaim.store.listAgentRuns({ limit: 10 })).toMatchObject([{ error: INTERRUPTED }]));
    answer.open();
    await stopped;

    const steps = [enqueue("m1", 1), say("Started.")];
    const again = testCluster({ dataDir: c.dataDir, executor: c.executor, model: scripted(...steps) });
    // The start already sent was awaited and confirmed before the database closed.
    expect(again.slaim.store.getTask(2)!).toMatchObject({ state: "running", machine: "m1" });
    expect(again.slaim.store.getTask(2)!.startedAt).not.toBeNull();
    // The queued start was never sent (its task could not have fetched inputs): the task waits in its machine's queue again.
    expect(again.slaim.store.getTask(3)!).toMatchObject({ state: "pending", machine: "m1", attempt: 1 });
    expect(c.executor.task(dir("3-0", 3, "bob"))).toBeUndefined();
    expect(again.slaim.store.pendingKills("m1")).toEqual([]);
    expect(again.slaim.store.getTask(1)!.state).toBe("queued");
    // What the agent was asked still waits for it: the next head's agent does it, and the task starts.
    expect(again.slaim.store.listAgentRuns({ limit: 10 })).toMatchObject([{ attempt: 1, error: INTERRUPTED }]);
    again.slaim.policy.start();
    await again.slaim.policy.idle();
    await again.tick();
    expect(again.slaim.store.getTask(1)!).toMatchObject({ state: "running", machine: "m1" });
    expect(again.slaim.store.getTask(3)!).toMatchObject({ state: "running", machine: "m1" });
    expect(c.executor.task(dir("3-1", 3, "bob"))).toBeDefined();
    await again.slaim.stop();
  });

  it("picks up sessions that were open when the head stopped", async () => {
    const first = testCluster();
    await first.api("alice", "POST", "/api/sessions", { text: "left over" });
    await first.slaim.stop();
    const model = scripted(call(["resolve_session", { sessionId: 1, status: "declined", reason: "cannot do that" }]), say("Declined."));
    const second = testCluster({ dataDir: first.dataDir, model });
    second.slaim.start();
    await second.slaim.policy.idle();
    expect((await second.api("alice", "GET", "/api/sessions/1")).body).toMatchObject({ status: "declined", resolution: "cannot do that" });
    await second.slaim.stop();
  });
});

