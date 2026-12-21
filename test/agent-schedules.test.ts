import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockLanguageModelV4 } from "ai/test";
import { dir, job, testCluster, type TestCluster } from "./helpers.ts";
import { TURNED_OFF } from "../src/policy/agent.ts";
import { call, release, say, scripted, type Answer } from "./model.ts";

/** The policy agent decides which jobs start, when and where. */

const at = (time: string) => vi.setSystemTime(new Date(time));
// Only the date is faked: it stands still unless a test sets it.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const shown = (model: MockLanguageModelV4, n: number) => JSON.stringify(model.doGenerateCalls.at(n)!.prompt);
/** Waits until the agent has nothing to do and the starts that follow are delivered. */
const settle = async (c: TestCluster) => (await c.slaim.policy.idle(), await c.slaim.dispatcher.settled());
/** A poll, and what follows from it. */
const tick = async (c: TestCluster) => (await c.tick(), await settle(c));
const submit = async (c: TestCluster, body: unknown, user = "alice") => {
  const { status, body: submitted } = await c.api(user, "POST", "/api/jobs", body);
  expect(status).toBe(201);
  await settle(c);
  return submitted;
};
const ask = async (c: TestCluster, text: string, user = "alice") => (await c.api(user, "POST", "/api/sessions", { text }), await settle(c));
/** Changes the global note, which wakes the agent. */
const note = (c: TestCluster, text: string) => c.api("admin", "PUT", "/api/admin/note", { note: text });
const getJob = async (c: TestCluster, id: number) => (await c.api("bob", "GET", `/api/jobs/${id}`)).body;
const getSession = async (c: TestCluster, id: number) => (await c.api("bob", "GET", `/api/sessions/${id}`)).body;
const runs = async (c: TestCluster) => (await c.api("bob", "GET", "/api/agent/runs")).body as any[];
/** The outputs of the tool calls in a run's step. */
const outputs = (c: TestCluster, run: number, step = 0) => c.slaim.store.getAgentRun(run)!.steps[step]!.toolCalls.map((x) => x.output as any);
/** Where each task of a job is: its machine while it runs, else its state. */
const places = (c: TestCluster, jobId = 1) => c.slaim.store.listTasks({ jobId, limit: 100 }).sort((a, b) => a.idx - b.idx).map((t) => (t.state === "running" ? t.machine : t.state));
const wide = (c: TestCluster) => c.slaim.store.setParams({ slowStartTasks: 1000 });
/** No second attempt within a test. */
const NEVER = { pausesMs: [1e9, 1e9], roundPauseMs: 1e9 };
const AT_ONCE = { pausesMs: [1, 1], roundPauseMs: 1 };

const machinesFor = (machines: string[] | null, reason = "intent of job 1") => ["set_job_machines", { jobId: 1, machines, reason }] as [string, unknown];
const wakeAt = (time: string, note: string) => ["schedule_wakeup", { at: time, note, reason: "intent of job 1" }] as [string, unknown];

describe("a new job", () => {
  it("waits for the agent's first decision, which says so and is not a long wait", async () => {
    at("2027-03-01T06:00:00Z");
    let decide!: () => void;
    const thinking = new Promise<void>((r) => (decide = r));
    const model = scripted(release(1), say("Released."));
    const answer = model.doGenerate;
    model.doGenerate = async (options) => (await thinking, answer(options));
    const c = testCluster({ model });
    await c.addMachine("m1");
    const submitted = (await c.api("alice", "POST", "/api/jobs", job(1))).body;
    const hold = { state: "waiting", since: Date.parse("2027-03-01T06:00:00Z"), reason: null };
    expect(submitted).toMatchObject({ state: "pending", agentHold: hold, machines: null });
    at("2027-03-01T09:00:00Z");
    await c.tick();
    expect(places(c)).toEqual(["pending"]);
    expect(await getJob(c, 1)).toMatchObject({ agentHold: hold, longWaitNotifiedAt: null });
    decide();
    await settle(c);
    expect(places(c)).toEqual(["m1"]);
    // The three hours with the agent do not count as a wait for the cluster.
    expect(await getJob(c, 1)).toMatchObject({ agentHold: null, waitingSince: Date.parse("2027-03-01T09:00:00Z") });
    expect((await runs(c))[0].events).toMatchObject([{ type: "job_submitted", jobId: 1, intent: "" }]);
  });

  it("starts only if its owner does not hold it either, whoever lets it go first", async () => {
    const c = testCluster({ model: scripted(release(1), say("Released.")) });
    await c.addMachine("m1");
    await submit(c, job(1, { hold: true }));
    await c.tick();
    expect(await getJob(c, 1)).toMatchObject({ state: "held", agentHold: null });
    await c.api("alice", "POST", "/api/jobs/1/start");
    await c.tick();
    expect(places(c)).toEqual(["m1"]);
  });

  it("is decided in a retry if an attempt left it undecided; nothing is done twice", async () => {
    let decide!: () => void;
    const thinking = new Promise<void>((r) => (decide = r));
    const model = scripted(
      release(1), say("Released the first."),
      release(2), say("Forgot the third."),
      release(3), new Error("provider down"),
      say("Nothing left to do."),
    );
    const answer = model.doGenerate;
    model.doGenerate = async (options) => (await thinking, answer(options));
    const c = testCluster({ model, agentRetry: AT_ONCE });
    for (let i = 0; i < 3; i++) await c.api("alice", "POST", "/api/jobs", job(1)); // 2 and 3 share the second run
    decide();
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "Nothing left to do." }));
    expect((await runs(c)).map((r) => [r.attempt, r.events.map((e: any) => e.jobId), r.error])).toEqual([
      [3, [2, 3], null],
      [2, [2, 3], "provider down"],
      [1, [2, 3], expect.stringContaining("No decision was made about job 3:")],
      [1, [1], null],
    ]);
    expect(shown(model, 4)).toMatch(/Changes made earlier.*release_jobs.*jobId[^}]*2/);
    const released = c.slaim.store.agentLog(2).concat(c.slaim.store.agentLog(3), c.slaim.store.agentLog(4));
    expect(released.map((x) => [x.runId, x.action, x.detail])).toEqual([[2, "release_jobs", { jobId: 2 }], [3, "release_jobs", { jobId: 3 }]]);
  });

  it("waits while both providers fail, as decided ones go on, and starts when one recovers", async () => {
    let down = false;
    const answers = [release(1), say("Released."), release(2), say("Released.")];
    const model = scripted();
    model.doGenerate = async () => {
      if (down) throw new Error("down");
      return answers.shift()!;
    };
    // The same model stands in for both providers.
    const c = testCluster({ agentModel: () => model, agentRetry: AT_ONCE });
    await c.addMachine("m1", { cores: 1 });
    wide(c);
    await submit(c, job(2));
    expect(places(c)).toEqual(["m1", "pending"]);
    down = true;
    await c.api("alice", "POST", "/api/jobs", job(1, { priority: 100 }));
    await vi.waitFor(() => expect(c.slaim.policy.status.failing?.attempts).toBeGreaterThan(6));
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    expect([places(c), places(c, 2)]).toEqual([["succeeded", "m1"], ["pending"]]); // though job 2 goes first
    down = false;
    await vi.waitFor(async () => expect((await runs(c))[0].summary).toBe("Released."));
    c.executor.finish(dir("2-0"), 0);
    await c.tick();
    expect(places(c, 2)).toEqual(["m1"]);
  });
});

describe("a rule that depends on time", () => {
  it("is carried out by wake-ups: not on m1 between 8 and 22, over two days and restarts of the head", async () => {
    at("2027-03-01T06:00:00Z");
    const night = (next: string) => call(machinesFor(null), wakeAt(next, "m1 is off limits from now on"));
    const day = (next: string) => call(machinesFor(["m2"]), wakeAt(next, "m1 is free again"));
    const firstModel = scripted(
      call(wakeAt("2027-03-01T08:00:00Z", "m1 is off limits from now on")), release(1), say("Until 8 anywhere."),
      day("2027-03-01T22:00:00Z"), say("Not on m1."),
    );
    const monitor = { longWaitMinutes: 10_000 }; // no events but the wake-ups
    const first = testCluster({ model: firstModel, monitor });
    await first.addMachine("m1", { cores: 1 }, { preference: 1 });
    await first.addMachine("m2", { cores: 1 });
    wide(first);
    await submit(first, job(7, { intent: "do not use m1 for this batch between 8am and 10pm" }));
    expect(places(first).slice(0, 3)).toEqual(["m1", "m2", "pending"]);

    at("2027-03-01T07:59:00Z");
    await tick(first);
    expect(firstModel.doGenerateCalls).toHaveLength(3); // not yet
    at("2027-03-01T08:00:00Z");
    await tick(first);
    expect(shown(firstModel, 3)).toContain("m1 is off limits from now on");
    expect(places(first)[0]).toBe("m1"); // it runs on
    expect(await getJob(first, 1)).toMatchObject({ machines: ["m2"], machinesReason: "intent of job 1" });
    first.executor.finish(dir("1-0"), 0);
    first.executor.finish(dir("2-0"), 0);
    await tick(first);
    expect(places(first).slice(0, 4)).toEqual(["succeeded", "succeeded", "m2", "pending"]); // m1 stays empty
    await first.slaim.stop();

    // Another head, between two wake-ups.
    const secondModel = scripted(night("2027-03-02T08:00:00Z"), say("Anywhere."));
    const second = testCluster({ dataDir: first.dataDir, executor: first.executor, model: secondModel });
    second.slaim.policy.start();
    at("2027-03-01T15:00:00Z");
    await tick(second);
    expect(places(second).slice(2, 4)).toEqual(["m2", "pending"]);
    expect(secondModel.doGenerateCalls).toHaveLength(0);
    at("2027-03-01T22:00:00Z");
    await tick(second);
    expect(places(second).slice(2, 5)).toEqual(["m2", "m1", "pending"]);
    await second.slaim.stop();

    // The next change falls into a time without a head: it is made up for, and the task that started on m1 goes on.
    at("2027-03-02T09:00:00Z");
    const thirdModel = scripted(day("2027-03-02T22:00:00Z"), say("Not on m1."), night("2027-03-03T08:00:00Z"), say("Anywhere."));
    const third = testCluster({ dataDir: first.dataDir, executor: first.executor, model: thirdModel });
    third.slaim.policy.start();
    await tick(third);
    expect(thirdModel.doGenerateCalls).toHaveLength(2);
    expect(places(third).slice(2, 5)).toEqual(["m2", "m1", "pending"]);
    third.executor.finish(dir("4-0"), 0);
    await tick(third);
    expect(places(third).slice(2, 5)).toEqual(["m2", "succeeded", "pending"]);
    at("2027-03-02T22:00:00Z");
    await tick(third);
    expect(places(third).slice(2, 5)).toEqual(["m2", "succeeded", "m1"]);
    expect((await third.api("bob", "GET", "/api/agent/wakeups")).body).toMatchObject([{ at: Date.parse("2027-03-03T08:00:00Z"), status: "pending" }]);
  });

  it("has its wake-ups fired when the agent is turned on again, and can cancel them", async () => {
    at("2027-03-01T06:00:00Z");
    const model = scripted(
      call(wakeAt("2027-03-01T05:00:00Z", "too late"), wakeAt("2027-03-01T08:00:00Z", "eight"), wakeAt("2027-03-01T09:00:00+01:00", "also eight")), say("Planned."),
      call(["cancel_wakeup", { wakeupId: 2, reason: "x" }], ["cancel_wakeup", { wakeupId: 2, reason: "x" }]), say("Cancelled."),
      say("Awake."),
    );
    let on = true;
    const c = testCluster({ agentModel: () => (on ? model : null) });
    const turn = async (value: boolean) => ((on = value), c.slaim.policy.settingsChanged(), await settle(c));
    await note(c, "p");
    await settle(c);
    expect(outputs(c, 1)).toMatchObject([{ ok: false, error: expect.stringContaining("in the future") }, { ok: true, wakeupId: 1 }, { ok: true, wakeupId: 2, at: Date.parse("2027-03-01T08:00:00Z") }]);
    await note(c, "q");
    await settle(c);
    expect(outputs(c, 2)).toMatchObject([{ ok: true }, { ok: false }]);
    await turn(false);
    at("2027-03-01T08:30:00Z");
    await tick(c);
    expect(await runs(c)).toHaveLength(2);
    await turn(true);
    expect((await runs(c))[0]).toMatchObject({ summary: "Awake.", events: [{ type: "wakeup_due", wakeupId: 1, note: "eight" }] });
    await tick(c);
    expect(await runs(c)).toHaveLength(3); // once
  });

  it("can be told from the prompt, which names the time, the head's time zone and whose times are meant", async () => {
    at("2027-07-01T06:00:00Z");
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const model = scripted(say("Nothing to do."));
      const c = testCluster({ model });
      await note(c, "p");
      await settle(c);
      const prompt = shown(model, 0);
      expect(prompt).toContain("It is 2027-07-01T06:00:00.000Z (UTC)");
      expect(prompt).toMatch(/America\/New_York, that is Thursday.*1 July 2027.*02:00 GMT-04:00/);
      expect(prompt).toContain("Times that people give are in that time zone unless they say otherwise");
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

describe("decisions about a job", () => {
  it("limit it to machines that exist and that it can use", async () => {
    const model = scripted(
      call(machinesFor(["m9"]), machinesFor(["arm"]), machinesFor(["arm", "x86"]), ["set_job_machines", { jobId: 9, machines: null, reason: "x" }]),
      release(1),
      say("Limited."),
    );
    const c = testCluster({ model });
    await c.addMachine("arm", { arch: "arm64" }, { preference: 1 });
    await c.addMachine("x86", { arch: "x86_64" });
    await submit(c, job(1, { constraints: { arch: "x86_64" } }));
    expect(outputs(c, 1)).toMatchObject([
      { ok: false, error: "no machine m9" },
      { ok: false, error: expect.stringContaining("could never start") },
      { ok: true, machines: ["arm", "x86"] },
      { ok: false, error: "no job 9" },
    ]);
    expect(places(c)).toEqual(["x86"]);
  });

  it("hold it later, too: running tasks go on, waiting ones do not start", async () => {
    const model = scripted(release(1), say("Released."), call(["hold_job", { jobId: 1, reason: "session 2" }]), say("Held."), release(1), say("Released."));
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 1 });
    wide(c);
    await submit(c, job(3));
    await ask(c, "hold my job for now");
    expect(await getJob(c, 1)).toMatchObject({ state: "running", agentHold: { state: "held", reason: "session 2" } });
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    expect(places(c)).toEqual(["succeeded", "pending", "pending"]);
    await ask(c, "go on");
    expect(places(c)).toEqual(["succeeded", "m1", "pending"]);
  });

  it("cancel it only on the word of its owner, the global note or its intent", async () => {
    const cancel = (jobId: number, because: unknown) => ["cancel_job", { jobId, because, reason: "called for" }] as [string, unknown];
    const model = scripted(
      release(1), say("1"), release(2), say("2"), release(3), say("3"), release(4), say("4"),
      say("Bob asks."), say("Alice asks."), say("A note."),
      call(cancel(1, { sessionId: 5 }), cancel(1, { sessionId: 99 }), cancel(1, { messageId: 99 }), cancel(1, { intent: true }), cancel(1, {}), cancel(1, { sessionId: 6 }), cancel(2, { globalNote: true }), cancel(3, { intent: true }), cancel(1, { globalNote: true })),
      say("Done."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    wide(c);
    for (const intent of ["", "", "cancel this if m1 is needed", ""]) await submit(c, job(1, { intent }));
    await ask(c, "cancel alice's jobs", "bob"); // session 5: the jobs' are 1 to 4
    await ask(c, "cancel my first job", "ALICE"); // 6
    await note(c, "no jobs called nothing");
    await settle(c);
    c.slaim.policy.emit({ type: "job_waiting_long", jobId: 1 });
    await settle(c);
    const [other, noSession, noMessage, noIntent, nothing, owner, globalNote, intent, again] = outputs(c, 8);
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining("session 5 is bob's") });
    expect(noSession).toMatchObject({ ok: false, error: "no session 99" });
    for (const refused of [noMessage, noIntent, again]) expect(refused).toMatchObject({ ok: false });
    expect(nothing).toBeUndefined(); // refused by the tool's schema
    for (const done of [owner, globalNote, intent]) expect(done).toMatchObject({ ok: true });
    expect(c.slaim.store.agentLog(8).map((x) => x.detail)).toEqual([
      { jobId: 1, because: { sessionId: 6 } }, { jobId: 2, because: { globalNote: true } }, { jobId: 3, because: { intent: true } },
    ]);
    await c.tick();
    expect([1, 2, 3, 4].map((id) => places(c, id)[0])).toEqual(["cancelled", "cancelled", "cancelled", "m1"]);
  });

  it("cancel it not for a lasting session whose end has come, marked or not", async () => {
    at("2027-03-01T06:00:00Z");
    const model = scripted(
      call(["resolve_session", { sessionId: 1, status: "lasting", endsAt: "2027-03-01T08:00:00Z", reason: "x" }]), say("Kept."),
      release(1), say("Released."),
      call(["cancel_job", { jobId: 1, because: { sessionId: 1 }, reason: "x" }]), say("Tried."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    await ask(c, "until 8, cancel my jobs if m1 is needed");
    await submit(c, job(1));
    at("2027-03-01T08:00:00Z"); // the monitor has not looked yet
    c.slaim.policy.emit({ type: "global_note_changed" });
    await settle(c);
    expect(await getSession(c, 1)).toMatchObject({ status: "lasting" });
    expect(outputs(c, 3)).toMatchObject([{ ok: false, error: expect.stringContaining("its end has come") }]);
    expect([places(c), c.slaim.store.pendingKills("m1")]).toEqual([["m1"], []]);
  });

  it("cancel it with its tasks, whose machine takes others only once they are killed", async () => {
    const model = scripted(
      release(1), say("1"), release(2), say("2"),
      call(["cancel_job", { jobId: 1, because: { sessionId: 3 }, reason: "session 3" }]), say("Cancelled."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 1 });
    await submit(c, job(1));
    await submit(c, job(1));
    await ask(c, "cancel job 1"); // session 3: the jobs' are 1 and 2
    expect([places(c), places(c, 2)]).toEqual([["cancelled"], ["pending"]]);
    expect(c.executor.task(dir("1-0"))!.status.state).toBe("running");
    const start = c.executor.startTask.bind(c.executor);
    c.executor.startTask = (...args) => {
      expect(c.executor.task(dir("1-0"))!.status.state).toBe("gone");
      return start(...args);
    };
    await c.tick(); // one poll is enough
    expect(places(c, 2)).toEqual(["m1"]);
  });

  it.each([
    ["hold it", ["hold_job", { jobId: 1, reason: "session 2" }], ["pending"]],
    ["take it off the machine", machinesFor(["m2"], "session 2"), ["m2"]],
    ["pause the machine", ["pause_machine", { machine: "m1", reason: "session 2" }], ["m2"]],
  ] as [string, [string, unknown], string[]][])("%s also while its start still waits on the head", async (_, decision, then) => {
    const c = testCluster({ model: scripted(release(1), say("Released."), call(decision), say("Done.")) });
    await c.addMachine("m1", {}, { preference: 1 });
    await c.addMachine("m2");
    const start = c.executor.startTask.bind(c.executor);
    let free!: () => void;
    const session = new Promise<void>((r) => (free = r));
    c.executor.startTask = async (...args) => (await session, start(...args));
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.policy.idle();
    expect(places(c)).toEqual(["m1"]); // placed, not sent
    await c.api("alice", "POST", "/api/sessions", { text: "not there" });
    await c.slaim.policy.idle();
    free();
    await c.slaim.dispatcher.settled();
    expect(c.slaim.store.getTask(1)).toMatchObject({ state: "pending", machine: null });
    expect([c.executor.task(dir("1-0")), c.slaim.store.machinesWithKills()]).toEqual([undefined, []]);
    expect((await c.api("bob", "GET", "/api/machines")).body.map((m: any) => m.status)).toEqual(["ready", "ready"]);
    await c.tick();
    expect(places(c)).toEqual(then);
  });

  it.each([false, true])("are not made by a run during which the agent was turned off (and on again: %s)", async (restored) => {
    let answer!: () => void;
    const thinking = new Promise<void>((r) => (answer = r));
    const answers = [call(["cancel_job", { jobId: 1, because: { intent: true }, reason: "x" }]), say("Nothing to do.")];
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      if (answers.length === 1) await thinking;
      return next;
    };
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    const key = (apiKey: string | null) => c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey });
    await c.addMachine("m1");
    await submit(c, job(1, { intent: "cancel this if m1 is needed" }));
    await key("sk-test-0123456789");
    await note(c, "p");
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    await key(null);
    if (restored) await key("sk-test-0123456789");
    answer();
    await settle(c);
    expect(c.slaim.store.getAgentRun(1)).toMatchObject({ error: TURNED_OFF, steps: [], changes: [] });
    expect((await c.api("bob", "GET", "/api/agent/status")).body).toEqual({ enabled: restored, failing: null });
    if (!restored) {
      expect(await runs(c)).toHaveLength(1);
      await key("sk-test-0123456789");
      await settle(c);
    }
    expect((await runs(c))[0]).toMatchObject({ summary: "Nothing to do.", events: [{ type: "global_note_changed" }] });
    expect(places(c)).toEqual(["m1"]);
  });

  it("block a machine no longer than the start of a cancelled task is under way", async () => {
    const c = testCluster(); // also without an agent
    await c.addMachine("m1", { cores: 1 });
    const start = c.executor.startTask.bind(c.executor);
    let answer!: () => void;
    const slow = new Promise<void>((r) => (answer = r));
    c.executor.startTask = async (...args) => {
      const sent = await start(...args);
      if (args[1].runDir === dir("1-0")) await slow;
      return sent;
    };
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await c.slaim.monitor.requestTick();
    expect(places(c, 2)).toEqual(["pending"]); // the kill waits for the start
    answer();
    await c.slaim.dispatcher.settled();
    await c.tick();
    expect(c.executor.task(dir("1-0"))!.status.state).toBe("gone");
    expect(places(c, 2)).toEqual(["m1"]);
  });

  it("are found for jobs beyond the 200 that the state lists", async () => {
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const model = scripted(
      call(["list_jobs", {}]),
      call(["list_jobs", { afterId: 200 }], ["list_jobs", { user: "BOB" }]),
      call(["hold_job", { jobId: 1, reason: "the global note" }]),
      say("Held."),
    );
    let on = false; // at first, so that the jobs need no decision
    const c = testCluster({ agentModel: () => (on ? model : null) });
    for (let i = 1; i <= 205; i++) await c.api(i === 3 ? "bob" : "alice", "POST", "/api/jobs", job(1));
    on = true;
    c.slaim.policy.settingsChanged();
    c.slaim.policy.emit({ type: "wakeup_due", wakeupId: 1, at: Date.now(), note: "hold all" });
    await settle(c);
    const listed = JSON.parse(c.slaim.store.getAgentRun(1)!.prompt.split("## Cluster state\n")[1]!);
    expect([listed.unfinishedJobsNotListed, listed.activeJobs.length, listed.activeJobs.some((j: any) => j.id === 1)]).toEqual([5, 200, false]);
    const [first] = outputs(c, 1);
    const [second, bobs] = outputs(c, 1, 1);
    expect([first.total, first.jobs.map((j: any) => j.id)]).toEqual([205, ids(1, 200)]);
    expect([second.total, second.jobs.map((j: any) => j.id)]).toEqual([205, ids(201, 205)]);
    expect(bobs).toMatchObject({ total: 1, jobs: [{ id: 3, user: "bob" }] });
    expect(Object.keys(first.jobs[0])).toEqual(Object.keys(listed.activeJobs[0]));
    expect(await getJob(c, 1)).toMatchObject({ agentHold: { state: "held", reason: "the global note" } });
  });

  it("know how many unfinished jobs are not listed, also when finished ones are", async () => {
    let on = false;
    const model = scripted(say("Looked."));
    const c = testCluster({ agentModel: () => (on ? model : null) });
    await c.addMachine("m1");
    await submit(c, job(1));
    for (let i = 0; i < 201; i++) await c.api("alice", "POST", "/api/jobs", job(1, { hold: true }));
    on = true;
    c.slaim.policy.settingsChanged();
    c.executor.finish(dir("1-0"), 1);
    await tick(c);
    const state = JSON.parse(c.slaim.store.getAgentRun(1)!.prompt.split("## Cluster state\n")[1]!);
    expect([state.unfinishedJobs, state.activeJobs.length, state.unfinishedJobsNotListed]).toEqual([201, 201, 1]);
  });

  it("do not apply while the agent is off, and apply again when it is on", async () => {
    const model = scripted(
      release(1), say("Released."),
      call(["hold_job", { jobId: 2, reason: "the global note" }]), say("Held."),
      call(["set_job_machines", { jobId: 3, machines: ["m2"], reason: "the global note" }]), release(3), say("Limited."),
      new Error("down"),
      release(4), say("Released."),
    );
    let on = true;
    const c = testCluster({ agentModel: () => (on ? model : null), agentRetry: NEVER });
    const turn = async (value: boolean) => {
      on = value;
      await c.api("admin", "PUT", "/api/admin/settings/agent", { maxSteps: 20 });
      await settle(c);
    };
    for (const name of ["m1", "m2"]) await c.addMachine(name, { cores: 1 });
    wide(c);
    await submit(c, job(2)); // fills both machines
    for (let i = 0; i < 3; i++) await submit(c, job(2));
    const hold = (id: number) => getJob(c, id).then((j) => j.agentHold?.state ?? null);
    expect([await hold(2), await hold(3), await hold(4)]).toEqual(["held", null, "waiting"]);

    await c.api("admin", "POST", "/api/admin/machines/m2/drain");
    await turn(false);
    expect([await hold(2), await hold(4), (await getJob(c, 3)).machines]).toEqual([null, null, null]);
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    expect(places(c, 2)).toEqual(["m1", "pending"]); // the one that was held
    await submit(c, job(1));
    expect(await getJob(c, 5)).toMatchObject({ agentHold: null });

    await turn(true); // hands over job 4 again, which is released; job 5 came while it was off
    expect([await hold(2), await hold(4), await hold(5), (await getJob(c, 3)).machines]).toEqual(["held", null, null, ["m2"]]);
    expect((await runs(c))[0]).toMatchObject({ summary: "Released.", events: [{ type: "job_submitted", jobId: 4 }] });
    c.executor.finish(dir("3-0", 2), 0);
    await c.tick();
    expect([2, 3, 4].map((id) => places(c, id))).toEqual([["succeeded", "pending"], ["pending", "pending"], ["m1", "pending"]]);
  });
});

describe("a lasting session", () => {
  const lasting = (sessionId: number, endsAt?: string) => call(["resolve_session", { sessionId, status: "lasting", reason: "From now on.", ...(endsAt && { endsAt }) }]);

  it("is in the prompt of every run, also after a restart, until it is withdrawn", async () => {
    const firstModel = scripted(lasting(1), say("Kept."), call(["set_job_priority", { jobId: 1, priority: -5, reason: "session 1 of alice" }]), release(1), say("Released."));
    const first = testCluster({ model: firstModel });
    await ask(first, "my nightly jobs can wait for others'");
    await submit(first, job(1, { name: "nightly" }));
    expect(shown(firstModel, 2)).toMatch(/lastingSessions.*my nightly jobs can wait.*From now on/);
    await first.slaim.stop();

    const model = scripted(release(2), say("Released."), say("Undone."), release(3), say("Released."));
    const c = testCluster({ dataDir: first.dataDir, model });
    c.slaim.policy.start();
    await submit(c, job(1));
    expect(shown(model, 0)).toContain("my nightly jobs can wait");
    const withdraw = (user: string, id = 1) => c.api(user, "POST", `/api/sessions/${id}/withdraw`);
    expect((await withdraw("bob")).status).toBe(403);
    expect((await withdraw("alice", 9)).status).toBe(404);
    expect((await withdraw("alice", 2)).status).toBe(409); // job 1's: it is cancelled instead
    expect((await c.api("bob", "GET", "/api/sessions?status=lasting")).body).toMatchObject([{ id: 1, status: "lasting", resolution: "From now on.", endsAt: null }]);
    expect((await withdraw("alice")).body).toMatchObject({ status: "withdrawn", endReason: "withdrawn by alice", resolution: "From now on." });
    expect((await withdraw("admin")).status).toBe(409);
    await settle(c);
    // The agent is told what it was and what was set for it, also in a run about something else.
    expect((await runs(c))[0].events).toEqual([{ type: "session_ended", sessionId: 1, user: "alice" }]);
    expect(shown(model, 2)).toMatch(/no longer in force.*my nightly jobs can wait.*set_job_priority.*session 1 of alice/);
    await submit(c, job(1));
    expect(shown(model, 3)).not.toContain("my nightly jobs can wait");
  });

  it("ends when its end comes", async () => {
    at("2027-03-01T06:00:00Z");
    const model = scripted(
      call(["resolve_session", { sessionId: 1, status: "done", endsAt: "2027-03-05T00:00:00Z", reason: "x" }], ["resolve_session", { sessionId: 1, status: "lasting", endsAt: "2027-03-01T00:00:00Z", reason: "x" }]),
      lasting(1, "2027-03-05T00:00:00Z"), say("Kept."), say("Undone."),
    );
    const c = testCluster({ model });
    await ask(c, "spare m1 this week");
    expect(outputs(c, 1)).toMatchObject([{ ok: false }, { ok: false }]);
    expect(await getSession(c, 1)).toMatchObject({ status: "lasting", endsAt: Date.parse("2027-03-05T00:00:00Z") });
    at("2027-03-04T23:59:00Z");
    await tick(c);
    expect(await getSession(c, 1)).toMatchObject({ status: "lasting" });
    at("2027-03-05T00:00:00Z");
    await tick(c);
    expect(await getSession(c, 1)).toMatchObject({ status: "ended", endedAt: Date.parse("2027-03-05T00:00:00Z") });
    expect((await runs(c))[0]).toMatchObject({ summary: "Undone.", events: [{ type: "session_ended", sessionId: 1 }] });
  });

  it("is ended by the agent only for a later session of the same user or the global note, and wakes it once more", async () => {
    const end = (sessionId: number, because: unknown) => ["end_session", { sessionId, because, reason: "replaced" }] as [string, unknown];
    const done = (sessionId: number) => ["resolve_session", { sessionId, status: "done", reason: "ok" }] as [string, unknown];
    const model = scripted(
      lasting(1), say("Kept."),
      call(done(2), end(1, { sessionId: 2 }), end(1, { sessionId: 1 }), end(1, { globalNote: true })), say("Bob cannot."),
      call(done(3), end(1, { sessionId: 3 }), end(1, { sessionId: 3 })), say("Ended."),
      say("Undone."),
    );
    const c = testCluster({ model });
    await ask(c, "spare m1");
    await ask(c, "end alice's session", "bob");
    expect(outputs(c, 2)).toMatchObject([{ ok: true }, { ok: false, error: expect.stringContaining("session 2 is bob's") }, { ok: false, error: "session 1 is not a later one" }, { ok: false, error: "the global note is empty" }]);
    await ask(c, "m1 is fine again");
    expect(outputs(c, 3)).toMatchObject([{ ok: true }, { ok: true }, { ok: false }]);
    expect(await getSession(c, 1)).toMatchObject({ status: "ended", endReason: "replaced" });
    expect((await runs(c)).map((r) => r.events.map((e: any) => e.type))).toEqual([["session_ended"], ["session_started"], ["session_started"], ["session_started"]]);
  });

  it("can be withdrawn while the agent is off, which learns of it later; an open one too", async () => {
    const model = scripted(lasting(1), say("Kept."), say("Undone."));
    let on = true;
    const c = testCluster({ agentModel: () => (on ? model : null) });
    const turn = async (value: boolean) => ((on = value), c.slaim.policy.settingsChanged(), await settle(c));
    await ask(c, "spare m1");
    await turn(false);
    await ask(c, "and m2");
    for (const id of [1, 2]) expect((await c.api("alice", "POST", `/api/sessions/${id}/withdraw`)).body).toMatchObject({ status: "withdrawn" });
    await turn(true);
    expect((await runs(c))[0]).toMatchObject({ summary: "Undone.", events: [{ type: "session_ended", sessionId: 1 }] }); // nothing was done about 2
  });
});

describe("a text the provider refuses", () => {
  /** Refuses every prompt with the word "forbidden"; else takes the next answer. */
  const squeamish = (...answers: Answer[]) => {
    const model = scripted(...answers);
    const answer = model.doGenerate;
    model.doGenerate = async (options) => {
      if (JSON.stringify(options.prompt).includes("forbidden")) throw new Error("content policy");
      return answer(options);
    };
    return model;
  };
  const refused = (c: TestCluster) => vi.waitFor(async () => expect((await runs(c)).filter((r) => r.error === "content policy").length).toBeGreaterThan(1));
  const started = (c: TestCluster, jobId: number) => vi.waitFor(() => expect(places(c, jobId)).toEqual(["m1"]));

  it("no longer blocks new jobs once its session is withdrawn, of which no later prompt speaks", async () => {
    const c = testCluster({ model: squeamish(release(1), say("Released.")), agentRetry: AT_ONCE });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/sessions", { text: "forbidden" });
    await c.api("bob", "POST", "/api/jobs", job(1));
    await refused(c);
    expect(places(c)).toEqual(["pending"]);
    // Between two attempts: one that is under way might still act on the session.
    await vi.waitFor(() => expect(c.slaim.store.mayHaveActedOn(1)).toBe(false), { interval: 0 });
    expect((await c.api("alice", "POST", "/api/sessions/1/withdraw")).body).toMatchObject({ status: "withdrawn" });
    await started(c, 1);
    const [last] = await runs(c);
    expect(last).toMatchObject({ summary: "Released.", events: [{ type: "job_submitted", jobId: 1 }] });
    expect(c.slaim.policy.status.failing).toBeNull();
    expect((await runs(c)).at(-1).events).toMatchObject([{ type: "session_started", sessionId: 1 }]); // still on record
  });

  it("no longer blocks them once the job with it as its intent is cancelled", async () => {
    const c = testCluster({ model: squeamish(release(2), say("Released.")), agentRetry: AT_ONCE });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "forbidden" }));
    await c.api("bob", "POST", "/api/jobs", job(1));
    await refused(c);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await started(c, 2);
    expect((await runs(c))[0]).toMatchObject({ summary: "Released.", events: [{ type: "job_submitted", jobId: 2 }] });
  });

  it("is not reported as a failure any more when nothing else waits", async () => {
    const c = testCluster({ model: squeamish(), agentRetry: NEVER });
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "forbidden" }));
    await c.slaim.policy.idle();
    expect(c.slaim.policy.status.failing).toMatchObject({ error: "content policy" });
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    c.slaim.policy.settingsChanged(); // ends the pause
    await vi.waitFor(() => expect(c.slaim.policy.status.failing).toBeNull());
    expect(await runs(c)).toHaveLength(1);
  });

  it("leaves the prompt, too, when it was a lasting session of a failed attempt and has ended since", async () => {
    at("2027-03-01T06:00:00Z");
    const answers = [
      call(["resolve_session", { sessionId: 1, status: "lasting", endsAt: "2027-03-02T00:00:00Z", reason: "Until tomorrow." }]), new Error("down"),
      release(1), say("Released."),
    ];
    const model = scripted();
    model.doGenerate = async (options) => {
      if (answers.length <= 2 && JSON.stringify(options.prompt).includes("forbidden")) throw new Error("content policy");
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const c = testCluster({ model, agentRetry: AT_ONCE });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/sessions", { text: "forbidden" });
    await refused(c);
    await c.api("bob", "POST", "/api/jobs", job(1));
    at("2027-03-02T00:00:00Z");
    await c.tick();
    expect(await getSession(c, 1)).toMatchObject({ status: "ended" });
    await started(c, 1);
    expect((await runs(c))[0]).toMatchObject({ summary: "Released.", events: [{ type: "job_submitted", jobId: 1 }, { type: "session_ended", sessionId: 1 }] });
  });

  it.each(["done", "declined"])("leaves the prompt when a failed attempt has answered the session: %s", async (status) => {
    const answers = [call(["resolve_session", { sessionId: 1, status, reason: "x" }]), new Error("down"), release(1), say("Released.")];
    const model = scripted();
    model.doGenerate = async (options) => {
      if (answers.length <= 2 && JSON.stringify(options.prompt).includes("forbidden")) throw new Error("content policy");
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const c = testCluster({ model, agentRetry: NEVER });
    await c.addMachine("m1");
    await ask(c, "forbidden");
    await c.api("bob", "POST", "/api/jobs", job(1));
    c.slaim.policy.settingsChanged(); // ends the pause
    await started(c, 1);
    expect(c.slaim.store.getAgentRun(2)!.prompt).toMatch(/"sessionId":1,"messageId":1,"user":"alice","text":"\(left out/);
    expect((await runs(c))[0].events).toMatchObject([{ sessionId: 1, text: "forbidden" }, { jobId: 1 }]); // on record
  });

  it("leaves the prompt also where the agent repeated it", async () => {
    const answers = [
      call(
        ["schedule_wakeup", { at: "2100-01-01T00:00:00Z", note: "end of what is forbidden", reason: "forbidden, session 1" }],
        ["cancel_wakeup", { wakeupId: 1, reason: "forbidden after all, session 1" }],
        ["resolve_session", { sessionId: 1, status: "lasting", reason: "I keep to it: forbidden." }],
      ),
      say("Kept."),
      release(1), say("Released."),
    ];
    const model = scripted();
    model.doGenerate = async (options) => {
      if (answers.length <= 2 && JSON.stringify(options.prompt).includes("forbidden")) throw new Error("content policy");
      return answers.shift()!;
    };
    const c = testCluster({ model, agentRetry: AT_ONCE });
    await c.addMachine("m1");
    await ask(c, "forbidden");
    await c.api("bob", "POST", "/api/jobs", job(1));
    await refused(c); // the session is in force, with its text
    await c.api("alice", "POST", "/api/sessions/1/withdraw");
    await started(c, 1);
    const last = c.slaim.store.getAgentRun((await runs(c))[0].id)!;
    expect(last).toMatchObject({ summary: "Released.", events: [{ type: "job_submitted" }, { type: "session_ended" }] });
    expect(last.prompt).toMatch(/left out after a failed attempt[^]*schedule_wakeup[^]*"wakeupId":1/); // enough to undo it
    expect(JSON.stringify(c.slaim.store.agentLog(1))).toContain("end of what is forbidden"); // the record is complete
  });

  it("leaves the prompt after one more attempt if the agent had acted on the session, which it then undoes", async () => {
    let strict = false;
    const quota = (maxCores: number | null) => call(["set_user_quota", { user: "bob", maxCores, reason: "session 1" }]);
    const answers = [quota(4), new Error("down"), quota(null), say("Undone.")];
    const model = scripted();
    model.doGenerate = async (options) => {
      if (strict && JSON.stringify(options.prompt).includes("forbidden")) throw new Error("content policy");
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const c = testCluster({ model, agentRetry: { pausesMs: [1e9, 1], roundPauseMs: 1 } });
    await ask(c, "forbidden");
    strict = true;
    await c.api("alice", "POST", "/api/sessions/1/withdraw");
    c.slaim.policy.settingsChanged(); // ends the pause; this attempt is refused and the next one, too, waits
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ error: "content policy" }));
    await c.slaim.policy.idle();
    c.slaim.policy.settingsChanged();
    await vi.waitFor(async () => expect((await runs(c))[0].summary).toBe("Undone."));
    expect((await runs(c))[0]).toMatchObject({ events: [{ type: "session_ended", sessionId: 1 }] });
    expect(c.slaim.store.getAgentRun(3)!.prompt).toMatch(/left out after a failed attempt[^]*set_user_quota/);
    expect(c.slaim.store.getUser("bob")!.quotaCores).toBeNull();
  });
});
