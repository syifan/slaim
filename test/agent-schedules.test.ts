import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockLanguageModelV4 } from "ai/test";
import { dir, job, putGlobalNote, testCluster, type TestCluster } from "./helpers.ts";
import { TURNED_OFF } from "../src/policy/agent.ts";
import { call, enqueue, reacting, say, scripted, type Answer } from "./model.ts";

/** The policy agent decides which tasks run, when and where, by putting them in the machines' queues. */

const at = (time: string) => vi.setSystemTime(new Date(time));
// Only the date is faked: it stands still unless a test sets it.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

const shown = (model: MockLanguageModelV4, n: number) => JSON.stringify(model.doGenerateCalls.at(n)!.prompt);
/** Waits until the agent has nothing to do and the starts that follow are delivered. */
const settle = (c: TestCluster) => c.settle();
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
const note = (c: TestCluster, text: string) => putGlobalNote(c, text);
const getJob = async (c: TestCluster, id: number) => (await c.api("bob", "GET", `/api/jobs/${id}`)).body;
const getSession = async (c: TestCluster, id: number) => (await c.api("bob", "GET", `/api/sessions/${id}`)).body;
const runs = async (c: TestCluster) => (await c.api("bob", "GET", "/api/agent/runs")).body as any[];
/** The outputs of the tool calls in a run's step. */
const outputs = (c: TestCluster, run: number, step = 0) => c.slaim.store.getAgentRun(run)!.steps[step]!.toolCalls.map((x) => x.output as any);
/** Where each task of a job is: its machine while it runs, the queue it waits in, or its state. */
const places = (c: TestCluster, jobId = 1) =>
  c.slaim.store.listTasks({ jobId, limit: 100 }).sort((a, b) => a.idx - b.idx)
    .map((t) => (t.state === "running" ? t.machine : t.state === "pending" ? `pending on ${t.machine}` : t.state));
const wide = (c: TestCluster) => c.slaim.store.setParams({ slowStartTasks: 1000 });
/** No second attempt within a test. */
const NEVER = { pausesMs: [1e9, 1e9], roundPauseMs: 1e9 };
const AT_ONCE = { pausesMs: [1, 1], roundPauseMs: 1 };
const wakeups = async (c: TestCluster) => ((await c.api("bob", "GET", "/api/agent/wakeups")).body as any[]).map((w) => [w.id, new Date(w.at).toISOString(), w.repeat?.at ?? null]);

describe("how often the agent runs", () => {
  it("is a setting that applies at once, in what starts a run and in what the agent is told", async () => {
    const model = reacting(() => null);
    const c = testCluster({ model, agentGaps: "real" });
    await c.addMachine("m1");
    wide(c);
    await submit(c, job(2));
    expect(shown(model, 0)).toContain("no sooner than 10 minutes after this run began: give each machine about 30 minutes of work.");
    c.enqueue(1, "m1");
    await settle(c);
    c.executor.finish(dir("1-0"), 0);
    await tick(c);
    expect(await runs(c)).toHaveLength(1); // the finished task waits

    const saved = await c.api("admin", "PUT", "/api/admin/settings/agent", { wakeMinutes: 1.5 });
    expect(saved.body.agent.wakeMinutes).toBe(1.5);
    await settle(c);
    expect((await runs(c))[0].events).toMatchObject([{ type: "tasks_finished", jobId: 1 }]);
    expect(shown(model, -1)).toContain("no sooner than 1.5 minutes after this run began: give each machine about 5 minutes of work.");
    expect(c.slaim.store.listAudit(1)).toMatchObject([{ user: "admin", key: "agent.wakeMinutes", oldValue: "10", newValue: "1.5" }]);

    // Urgent things do not wait.
    c.executor.finish(dir("2-0"), 0);
    await tick(c);
    expect(await runs(c)).toHaveLength(2);
    await ask(c, "how is it going?");
    expect((await runs(c))[0].events.map((e: any) => e.type)).toEqual(["tasks_finished", "session_started"]);
  });
});

describe("a new job", () => {
  it("asks for no scheduling pass by itself: the agent's enqueue does, and its tasks start", async () => {
    const model = scripted(say("Job 1 waits for the note."), enqueue("m1", 1), say("Queued."));
    const c = testCluster({ model });
    await c.addMachine("m1");
    const passes = vi.spyOn(c.slaim.dispatcher, "schedule");
    await submit(c, job(1));
    expect(passes).not.toHaveBeenCalled();
    expect(places(c)).toEqual(["queued"]);
    await note(c, "fill m1");
    await settle(c);
    expect(passes).toHaveBeenCalledTimes(1);
    expect(places(c)).toEqual(["m1"]);
  });

  it("waits in the global queue until the agent puts it in a machine's queue, which is not a long wait", async () => {
    at("2027-03-01T06:00:00Z");
    let decide!: () => void;
    const thinking = new Promise<void>((r) => (decide = r));
    const model = scripted(enqueue("m1", 1), say("Queued."));
    const answer = model.doGenerate;
    model.doGenerate = async (options) => (await thinking, answer(options));
    const c = testCluster({ model, monitor: { longWaitMinutes: 60 } });
    await c.addMachine("m1");
    expect((await c.api("alice", "POST", "/api/jobs", job(1))).body).toMatchObject({ state: "queued", taskCounts: { queued: 1 }, pendingOn: [] });
    at("2027-03-01T09:00:00Z");
    await c.tick();
    expect(places(c)).toEqual(["queued"]);
    decide();
    await settle(c);
    expect(places(c)).toEqual(["m1"]);
    // The three hours in the global queue do not count as a wait for a machine.
    expect(await getJob(c, 1)).toMatchObject({ state: "running", waitingSince: Date.parse("2027-03-01T09:00:00Z"), longWaitNotifiedAt: null });
    expect((await runs(c))[0].events).toMatchObject([{ type: "job_submitted", jobId: 1, intent: "" }]);
  });

  it("is held by its owner until they start it, which tells the agent", async () => {
    const c = testCluster({ model: scripted(enqueue("m1", 1), say("Held by its owner."), enqueue("m1", 1), say("Queued.")) });
    await c.addMachine("m1");
    await submit(c, job(2, { hold: true }));
    expect(outputs(c, 1)).toMatchObject([{ ok: false, results: [{ ok: false, error: expect.stringContaining("held by its owner") }] }]);
    expect(await getJob(c, 1)).toMatchObject({ state: "held", taskCounts: { queued: 2 } });
    await c.api("alice", "POST", "/api/jobs/1/start");
    await settle(c);
    expect((await runs(c))[0].events).toEqual([{ type: "job_started", jobId: 1, tasks: 2 }]);
    expect(places(c)).toEqual(["m1", "m1"]);
  });

  it("waits while both providers fail, as the tasks in the queues go on starting, and is queued when one recovers", async () => {
    let down = false;
    const model = reacting((events) => (events.includes('"type":"job_submitted"') ? call(["enqueue", { entries: [{ machine: "m1", jobId: Number(/"jobId":(\d+)/.exec(events)![1]), count: 10 }], reason: "nothing against it" }]) : null));
    const answer = model.doGenerate;
    model.doGenerate = async (options) => {
      if (down) throw new Error("down");
      return answer(options);
    };
    // The same model stands in for both providers.
    const c = testCluster({ agentModel: () => model, agentRetry: AT_ONCE });
    await c.addMachine("m1", { cores: 1 });
    wide(c);
    await submit(c, job(2));
    expect(places(c)).toEqual(["m1", "pending on m1"]);
    down = true;
    await c.api("alice", "POST", "/api/jobs", job(1));
    await vi.waitFor(() => expect(c.slaim.policy.status.failing?.attempts).toBeGreaterThan(6));
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    expect([places(c), places(c, 2)]).toEqual([["succeeded", "m1"], ["queued"]]);
    down = false;
    await vi.waitFor(() => expect(places(c, 2)).toEqual(["pending on m1"]));
    c.executor.finish(dir("2-0"), 0);
    await c.tick();
    expect(places(c, 2)).toEqual(["m1"]);
  });
});

describe("a rule that depends on time", () => {
  // The head's clocks are New York's: daylight saving time begins on 14 March 2027 and ends on 7 November.
  let zone: string | undefined;
  beforeEach(() => {
    zone = process.env.TZ;
    process.env.TZ = "America/New_York";
  });
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("is carried out by repeating wake-ups: nobody on m1 from 8 to 22, over two days and restarts of the head", async () => {
    at("2027-03-01T06:00:00-05:00");
    const reason = "intent of job 1";
    const nobodyOnM1 = () =>
      reacting((events) => {
        if (events.includes('"type":"job_submitted"')) {
          return call(
            ["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 2 }, { machine: "m2", jobId: 1, count: 2 }], reason }],
            ["schedule_wakeup", { repeat: { at: "08:00" }, note: "nobody on m1 from now on", reason }],
            ["schedule_wakeup", { repeat: { at: "22:00" }, note: "m1 is free again", reason }],
          );
        }
        if (events.includes("nobody on m1 from now on")) return call(["dequeue", { machine: "m1", reason }]);
        if (events.includes("m1 is free again")) return call(["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 2 }], reason }]);
        return null;
      });
    const monitor = { longWaitMinutes: 10_000 }; // no events but the wake-ups and the finished tasks
    const firstModel = nobodyOnM1();
    const first = testCluster({ model: firstModel, monitor });
    await first.addMachine("m1", { cores: 1 });
    await first.addMachine("m2", { cores: 1 });
    wide(first);
    await submit(first, job(8, { intent: "nobody on m1 between 8am and 10pm" }));
    expect(places(first)).toEqual(["m1", "pending on m1", "m2", "pending on m2", "queued", "queued", "queued", "queued"]);
    expect(await wakeups(first)).toEqual([[1, "2027-03-01T13:00:00.000Z", "08:00"], [2, "2027-03-02T03:00:00.000Z", "22:00"]]);

    at("2027-03-01T07:59:00-05:00");
    await tick(first);
    expect(firstModel.doGenerateCalls).toHaveLength(2); // not yet
    at("2027-03-01T08:00:00-05:00");
    await tick(first);
    expect(places(first)).toEqual(["m1", "queued", "m2", "pending on m2", "queued", "queued", "queued", "queued"]); // it runs on
    first.executor.finish(dir("1-0"), 0);
    first.executor.finish(dir("3-0"), 0);
    await tick(first);
    expect(places(first).slice(0, 4)).toEqual(["succeeded", "queued", "succeeded", "m2"]); // m1 stays empty
    // It is told that m2's queue ran empty, but not of m1's, which it emptied itself.
    expect((await runs(first)).slice(0, 2).map((r: any) => r.events)).toEqual([
      [{ type: "queue_empty", machine: "m2" }],
      [
        { type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 1, failed: 0, cancelled: 0 },
        { type: "tasks_finished", jobId: 1, machine: "m2", succeeded: 1, failed: 0, cancelled: 0 },
      ],
    ]);
    await first.slaim.stop();

    // Another head, between two wake-ups.
    const secondModel = nobodyOnM1();
    const second = testCluster({ dataDir: first.dataDir, executor: first.executor, model: secondModel, monitor });
    second.slaim.policy.start();
    at("2027-03-01T15:00:00-05:00");
    await tick(second);
    expect(secondModel.doGenerateCalls).toHaveLength(0);
    at("2027-03-01T22:00:00-05:00");
    await tick(second);
    expect(places(second).slice(0, 5)).toEqual(["succeeded", "m1", "succeeded", "m2", "pending on m1"]);
    await second.slaim.stop();

    // The next change falls into a time without a head: it is made up for once, and the task that runs on m1 goes on.
    at("2027-03-02T09:00:00-05:00");
    const thirdModel = nobodyOnM1();
    const third = testCluster({ dataDir: first.dataDir, executor: first.executor, model: thirdModel, monitor });
    third.slaim.policy.start();
    await tick(third);
    expect(thirdModel.doGenerateCalls).toHaveLength(2);
    expect(places(third).slice(0, 5)).toEqual(["succeeded", "m1", "succeeded", "m2", "queued"]);
    expect(await wakeups(third)).toEqual([[2, "2027-03-03T03:00:00.000Z", "22:00"], [1, "2027-03-03T13:00:00.000Z", "08:00"]]);
    await third.slaim.stop();
  });

  it("repeats a wake-up at its time of day also when the clocks change, until it is cancelled", async () => {
    at("2027-03-13T12:00:00-05:00");
    const model = scripted(
      call(["schedule_wakeup", { repeat: { at: "02:30" }, note: "half past two", reason: "the global note" }], ["schedule_wakeup", { repeat: { at: "01:30", days: ["sun", "sun"] }, note: "Sunday", reason: "the global note" }]),
      say("Planned."),
      say("Sunday."), say("Half past two."), say("Both."), say("Sunday."),
      call(["cancel_wakeup", { wakeupId: 2, reason: "the global note" }]), say("Cancelled."),
      say("Half past two."),
    );
    const c = testCluster({ model });
    await note(c, "wake up at half past two every day, and at half past one on Sundays");
    await settle(c);
    // 02:30 is not on the clocks on 14 March, which go from 02:00 to 03:00.
    expect(outputs(c, 1)).toMatchObject([
      { ok: true, wakeupId: 1, repeat: { at: "02:30", days: null }, at: Date.parse("2027-03-14T03:00:00-04:00") },
      { ok: true, wakeupId: 2, repeat: { at: "01:30", days: ["sun"] }, at: Date.parse("2027-03-14T01:30:00-05:00") },
    ]);
    const fired = async (time: string) => (at(time), await tick(c), (await runs(c))[0].events.map((e: any) => e.wakeupId));
    expect(await fired("2027-03-14T01:30:00-05:00")).toEqual([2]);
    expect(await fired("2027-03-14T03:00:00-04:00")).toEqual([1]);
    expect(await wakeups(c)).toEqual([[1, "2027-03-15T06:30:00.000Z", "02:30"], [2, "2027-03-21T05:30:00.000Z", "01:30"]]);
    // Months without a head: each is due once for the times it missed, and next at its time after the clocks went back on 7 November.
    expect(await fired("2027-11-06T12:00:00-04:00")).toEqual([1, 2]);
    expect(await wakeups(c)).toEqual([[2, "2027-11-07T05:30:00.000Z", "01:30"], [1, "2027-11-07T07:30:00.000Z", "02:30"]]);
    // 01:30 comes twice that night, at 05:30 and 06:30 UTC: it is due the first time.
    expect(await fired("2027-11-07T01:30:00-04:00")).toEqual([2]);
    at("2027-11-07T01:30:00-05:00");
    await tick(c);
    expect(await runs(c)).toHaveLength(5);
    expect(await wakeups(c)).toEqual([[1, "2027-11-07T07:30:00.000Z", "02:30"], [2, "2027-11-14T06:30:00.000Z", "01:30"]]);
    await note(c, "no more Sundays");
    await settle(c);
    expect(await fired("2027-11-14T02:30:00-05:00")).toEqual([1]); // missed on the 7th, and due once
    expect(await wakeups(c)).toEqual([[1, "2027-11-15T07:30:00.000Z", "02:30"]]);
  });

  it("is refused a repeat that is not a time of day, or a wake-up given both ways", async () => {
    const model = scripted(
      call(
        ["schedule_wakeup", { repeat: { at: "8:00" }, note: "x", reason: "x" }],
        ["schedule_wakeup", { repeat: { at: "24:00" }, note: "x", reason: "x" }],
        ["schedule_wakeup", { at: "2100-01-01T00:00:00Z", repeat: { at: "08:00" }, note: "x", reason: "x" }],
        ["schedule_wakeup", { note: "x", reason: "x" }],
      ),
      say("Tried."),
    );
    const c = testCluster({ model });
    await note(c, "p");
    await settle(c);
    expect(outputs(c, 1)).toMatchObject([
      { ok: false, error: "repeat.at must be a time of day such as 18:00, not 8:00" },
      { ok: false, error: "repeat.at must be a time of day such as 18:00, not 24:00" },
      { ok: false, error: "give either at, for once, or repeat" },
      { ok: false, error: "give either at, for once, or repeat" },
    ]);
    expect(await wakeups(c)).toEqual([]);
  });

  it("has its wake-ups fired when the agent is turned on again, and can cancel them", async () => {
    at("2027-03-01T06:00:00Z");
    const wakeAt = (time: string, note: string) => ["schedule_wakeup", { at: time, note, reason: "intent of job 1" }] as [string, unknown];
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
    const model = scripted(say("Nothing to do."));
    const c = testCluster({ model });
    await note(c, "p");
    await settle(c);
    const prompt = shown(model, 0);
    expect(prompt).toContain("It is 2027-07-01T06:00:00.000Z (UTC)");
    expect(prompt).toMatch(/America\/New_York, that is Thursday.*1 July 2027.*02:00 GMT-04:00/);
    expect(prompt).toContain("Times that people give are in that time zone unless they say otherwise");
  });
});

describe("what the agent does with a job", () => {
  it("takes its pending tasks back: running ones go on, the others wait in the global queue", async () => {
    const model = scripted(
      enqueue("m1", 1), say("Queued."),
      call(["dequeue", { jobId: 1, reason: "session 2" }]), say("Taken back."),
      say("Nothing to do."), // a task finished
      enqueue("m1", 1), say("Queued again."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 1 });
    wide(c);
    await submit(c, job(3));
    expect(places(c)).toEqual(["m1", "pending on m1", "pending on m1"]);
    await ask(c, "hold my job for now");
    expect(outputs(c, 2)).toEqual([{ ok: true, changes: [{ machine: "m1", jobId: 1, tasks: 2 }] }]);
    expect(await getJob(c, 1)).toMatchObject({ state: "running", taskCounts: { running: 1, queued: 2 }, pendingOn: [] });
    c.executor.finish(dir("1-0"), 0);
    await tick(c);
    expect(places(c)).toEqual(["succeeded", "queued", "queued"]);
    await ask(c, "go on");
    expect(places(c)).toEqual(["succeeded", "m1", "pending on m1"]);
  });

  it("cancel it only on the word of its owner, the global note or its intent", async () => {
    const cancel = (jobId: number, because: unknown) => ["cancel_job", { jobId, because, reason: "called for" }] as [string, unknown];
    const model = scripted(
      enqueue("m1", 1), say("1"), enqueue("m1", 2), say("2"), enqueue("m1", 3), say("3"), enqueue("m1", 4), say("4"),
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
    expect(owner).toMatchObject({ cancelled: [{ machine: "m1", tasks: 1 }] }); // where they were
    expect(c.slaim.store.agentLog(8).map((x) => x.detail)).toEqual([
      { jobId: 1, because: { sessionId: 6 }, cancelled: [{ machine: "m1", tasks: 1 }] },
      { jobId: 2, because: { globalNote: true }, cancelled: [{ machine: "m1", tasks: 1 }] },
      { jobId: 3, because: { intent: true }, cancelled: [{ machine: "m1", tasks: 1 }] },
    ]);
    await c.tick();
    expect([1, 2, 3, 4].map((id) => places(c, id)[0])).toEqual(["cancelled", "cancelled", "cancelled", "m1"]);
  });

  it("cancel it not for a lasting session whose end has come, marked or not", async () => {
    at("2027-03-01T06:00:00Z");
    const model = scripted(
      call(["resolve_session", { sessionId: 1, status: "lasting", endsAt: "2027-03-01T08:00:00Z", reason: "x" }]), say("Kept."),
      enqueue("m1", 1), say("Queued."),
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

  it("cancel it with its tasks, killed at once, whose machine takes others only once they are", async () => {
    const model = scripted(
      enqueue("m1", 1), say("1"), enqueue("m1", 2), say("2"),
      call(["cancel_job", { jobId: 1, because: { sessionId: 3 }, reason: "session 3" }]), say("Cancelled."),
      say("Nothing to do."), // told that job 1's task was cancelled on m1
    );
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 1 });
    await submit(c, job(1));
    await submit(c, job(1));
    expect(places(c, 2)).toEqual(["pending on m1"]);
    const start = c.executor.startTask.bind(c.executor);
    c.executor.startTask = (...args) => {
      expect(c.executor.task(dir("1-0"))!.status.state).toBe("gone");
      return start(...args);
    };
    await ask(c, "cancel job 1"); // session 3: the jobs' are 1 and 2; with the poll the cancel asks for, and the pass after it
    expect([places(c), places(c, 2)]).toEqual([["cancelled"], ["m1"]]);
    expect(c.executor.workers.get("m1")!.killed).toEqual([dir("1-0")]);
  });

  it("is shown how long its tasks took, by program, and how long a running one runs", async () => {
    at("2027-03-01T06:00:00Z");
    const model = scripted(enqueue("m1", 1), say("Queued."), call(["query_job", { jobId: 1 }]), say("Looked."));
    const c = testCluster({ model });
    await c.addMachine("m1");
    wide(c);
    await submit(c, job(3));
    at("2027-03-01T06:03:00Z");
    c.executor.finish(dir("1-0"), 0);
    c.executor.finish(dir("2-0"), 0);
    await tick(c); // the poll that sees them finished
    const [{ durations, tasks }] = outputs(c, 2);
    expect(durations).toEqual([{ program: "./sim --seed _", succeeded: 2, meanMs: 180_000, maxMs: 180_000 }]);
    expect(tasks.map((t: any) => [t.index, t.state, t.durationMs ?? null, t.runningForMs ?? null])).toEqual([
      [0, "succeeded", 180_000, null], [1, "succeeded", 180_000, null], [2, "running", null, 180_000],
    ]);
  });

  it("is told that a failed start put a machine in error, and that a poll found it well again: it places the task anew", async () => {
    const model = scripted(
      enqueue("m1", 1), say("Queued."),
      say("m1 is in error: job 1 waits for it."),
      enqueue("m1", 1), say("m1 is back: job 1 goes there."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    const realStart = c.executor.startTask.bind(c.executor);
    let broken = true;
    c.executor.startTask = async (...args) => {
      if (broken) throw ((broken = false), new Error("disk full"));
      return realStart(...args);
    };
    await submit(c, job(1));
    await settle(c); // the run the failed start woke
    expect(places(c)).toEqual(["queued"]);
    const [waited] = await runs(c);
    expect(waited.events).toEqual([
      { type: "tasks_lost", jobId: 1, machine: "m1", tasks: 1 },
      { type: "machine_changed", machine: "m1", status: "error" },
    ]);
    await tick(c); // the first poll probes m1 again, and it answers
    const [woken] = await runs(c);
    expect(woken.events).toEqual([{ type: "machine_changed", machine: "m1", status: "ready" }]);
    expect(places(c)).toEqual(["m1"]);
  });

  it("is told when a machine whose SSH settings changed passes a probe again, and places what came meanwhile", async () => {
    const model = scripted(
      enqueue("m1", 1), say("m1 is not probed yet: job 1 waits."),
      enqueue("m1", 1), say("m1 is back: job 1 goes there."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    c.executor.workers.get("m1")!.reachable = false; // the new account cannot log in yet
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/ssh", { sshUser: "other" })).body.status).toBe("unprobed");
    await submit(c, job(1));
    expect(outputs(c, 1)[0].results[0]).toMatchObject({ ok: false, error: "m1 has not been probed yet: its size is not known" });
    expect(places(c)).toEqual(["queued"]);
    c.executor.workers.get("m1")!.reachable = true;
    expect((await c.api("admin", "POST", "/api/admin/machines/m1/probe")).body.status).toBe("ready");
    await settle(c);
    const [woken] = await runs(c);
    expect(woken.events).toEqual([{ type: "machine_changed", machine: "m1", status: "ready" }]);
    expect(places(c)).toEqual(["m1"]);
  });

  it("is told of tasks whose start was not sent as their machine was drained, and can take them back", async () => {
    const model = scripted(
      enqueue("m1", 1), say("Queued."),
      call(["dequeue", { machine: "m1", reason: "m1 is drained" }]), say("Took back what waits on m1; two tasks run there."),
      call(["dequeue", { machine: "m1", reason: "m1 is drained" }]), say("Took back the two that did not start."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 2 });
    wide(c);
    const realStart = c.executor.startTask.bind(c.executor);
    const connect: (() => void)[] = [];
    c.executor.startTask = async (...args) => {
      await new Promise<void>((r) => connect.push(r)); // all sessions to the worker are busy
      return realStart(...args);
    };
    await c.api("alice", "POST", "/api/jobs", job(3));
    await c.slaim.policy.idle();
    await c.slaim.monitor.settled();
    expect(places(c)).toEqual(["m1", "m1", "pending on m1"]); // two starts on their way

    // The admin drains m1; the agent takes back what it sees waiting there, before the starts are given up.
    await c.api("admin", "POST", "/api/admin/machines/m1/drain");
    await c.slaim.policy.idle();
    expect(places(c)).toEqual(["m1", "m1", "queued"]);
    for (const r of connect.splice(0)) r();
    await c.settle();
    const [returned] = await runs(c);
    expect(returned.events).toEqual([{ type: "tasks_returned", jobId: 1, machine: "m1", tasks: 2 }]);
    expect(shown(model, -2)).toContain('\\"tasks\\":2,\\"pendingThere\\":2');
    expect(places(c)).toEqual(["queued", "queued", "queued"]);
    expect(c.executor.workers.get("m1")!.tasks.size).toBe(0);
  });

  it("cancel it on the last busy machine: the cancelled counts wake a run, which fills the room", async () => {
    const model = scripted(
      enqueue("m1", 1), say("1"), say("Job 2 waits: m1 is busy."),
      call(["cancel_job", { jobId: 1, because: { sessionId: 3 }, reason: "session 3" }]), say("Cancelled."),
      enqueue("m1", 2), say("m1 is free: job 2 goes there."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 1 });
    await submit(c, job(1));
    await submit(c, job(1), "bob");
    expect([places(c), places(c, 2)]).toEqual([["m1"], ["queued"]]);
    await ask(c, "cancel job 1"); // session 3; with the poll the cancel asks for (the kill), then a pass
    const [woken] = await runs(c);
    expect(woken.events).toEqual([{ type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 0, failed: 0, cancelled: 1 }]);
    expect(woken.changes).toMatchObject([{ action: "enqueue", detail: { machine: "m1", jobId: 2, tasks: 1 } }]);
    expect([places(c), places(c, 2)]).toEqual([["cancelled"], ["m1"]]);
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
    await submit(c, job(1, { intent: "cancel this if m1 is needed" })); // nobody is told: the agent is off
    await key("sk-test-0123456789"); // which hands the job over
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
    expect((await runs(c))[0]).toMatchObject({ summary: "Nothing to do.", events: [{ type: "job_submitted", jobId: 1 }] });
    expect(places(c)).toEqual(["queued"]);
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
    c.enqueue(1, "m1");
    c.enqueue(2, "m1");
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await c.slaim.monitor.requestTick();
    expect(places(c, 2)).toEqual(["pending on m1"]); // the kill waits for the start
    answer();
    await c.slaim.dispatcher.settled();
    await c.tick();
    expect(c.executor.task(dir("1-0"))!.status.state).toBe("gone");
    expect(places(c, 2)).toEqual(["m1"]);
  });

  it("are found for jobs beyond the 200 that the state lists", async () => {
    const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    const steps = [
      call(["list_jobs", {}]),
      call(["list_jobs", { afterId: 200 }], ["list_jobs", { user: "BOB" }]),
      enqueue("m1", 1),
      say("Queued the oldest."),
    ];
    // Nothing to do but with the wake-up.
    const model = scripted();
    model.doGenerate = async ({ prompt }) => (JSON.stringify(prompt).includes("wakeup_due") ? steps.shift()! : say("Nothing to do."));
    const c = testCluster({ model });
    await c.addMachine("m1");
    for (let i = 1; i <= 205; i++) await c.api(i === 3 ? "bob" : "alice", "POST", "/api/jobs", job(1));
    await settle(c);
    c.slaim.policy.emit({ type: "wakeup_due", wakeupId: 1, at: Date.now(), note: "start the oldest" });
    await settle(c);
    // The last run is told that m1's queue is empty again.
    const [, run] = await runs(c);
    const listed = JSON.parse(c.slaim.store.getAgentRun(run.id)!.prompt.split("## Cluster state\n")[1]!);
    expect([listed.unfinishedJobsNotListed, listed.activeJobs.length, listed.activeJobs.some((j: any) => j.id === 1)]).toEqual([5, 200, false]);
    const [first] = outputs(c, run.id);
    const [second, bobs] = outputs(c, run.id, 1);
    expect([first.total, first.jobs.map((j: any) => j.id)]).toEqual([205, ids(1, 200)]);
    expect([second.total, second.jobs.map((j: any) => j.id)]).toEqual([205, ids(201, 205)]);
    expect(bobs).toMatchObject({ total: 1, jobs: [{ id: 3, user: "bob" }] });
    expect(Object.keys(first.jobs[0])).toEqual(Object.keys(listed.activeJobs[0]));
    expect(places(c)).toEqual(["m1"]);
  }, 30_000);

  it("know how many unfinished jobs are not listed, also when finished ones are", async () => {
    const model = scripted();
    model.doGenerate = async () => say("Looked.");
    const c = testCluster({ model });
    await c.addMachine("m1");
    await submit(c, job(1));
    c.enqueue(1, "m1");
    for (let i = 0; i < 201; i++) await c.api("alice", "POST", "/api/jobs", job(1, { hold: true }));
    await settle(c);
    c.executor.finish(dir("1-0"), 1);
    await tick(c);
    expect((await runs(c))[0].events).toEqual([{ type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 0, failed: 1, cancelled: 0 }]);
    c.slaim.policy.emit({ type: "job_waiting_long", jobId: 1 }); // which shows the finished job
    await settle(c);
    const [run] = await runs(c);
    const state = JSON.parse(c.slaim.store.getAgentRun(run.id)!.prompt.split("## Cluster state\n")[1]!);
    expect([state.unfinishedJobs, state.activeJobs.length, state.unfinishedJobsNotListed]).toEqual([201, 201, 1]);
  }, 30_000);

  it("while it is off, the queues go on, and nothing more is put in them; once it is on again, it is told what it missed", async () => {
    const model = scripted(enqueue("m1", 1), say("Queued."), enqueue("m1", 2), say("Queued."));
    let on = true;
    const c = testCluster({ agentModel: () => (on ? model : null), agentRetry: NEVER });
    const turn = async (value: boolean) => {
      on = value;
      await c.api("admin", "PUT", "/api/admin/settings/agent", { maxSteps: 20 });
      await settle(c);
    };
    await c.addMachine("m1", { cores: 1 });
    wide(c);
    await submit(c, job(2));
    expect(places(c)).toEqual(["m1", "pending on m1"]);

    await turn(false);
    await submit(c, job(1));
    c.executor.finish(dir("1-0"), 0);
    await tick(c);
    expect([places(c), places(c, 2)]).toEqual([["succeeded", "m1"], ["queued"]]);
    expect(await runs(c)).toHaveLength(1);

    await turn(true); // the finished task, and job 2, which came while it was off
    expect((await runs(c))[0]).toMatchObject({
      summary: "Queued.",
      events: [{ type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 1 }, { type: "queue_empty", machine: "m1" }, { type: "job_submitted", jobId: 2 }],
    });
    expect(places(c, 2)).toEqual(["pending on m1"]);
  });
});

describe("a lasting session", () => {
  const lasting = (sessionId: number, endsAt?: string) => call(["resolve_session", { sessionId, status: "lasting", reason: "From now on.", ...(endsAt && { endsAt }) }]);

  it("is in the prompt of every run, also after a restart, until it is withdrawn", async () => {
    const later = ["schedule_wakeup", { at: "2100-01-01T00:00:00Z", note: "start the nightly jobs", reason: "session 1 of alice" }] as [string, unknown];
    const firstModel = scripted(lasting(1), say("Kept."), call(later), say("It waits."));
    const first = testCluster({ model: firstModel });
    await ask(first, "my nightly jobs can wait for others'");
    await submit(first, job(1, { name: "nightly" }));
    expect(shown(firstModel, 2)).toMatch(/lastingSessions.*my nightly jobs can wait.*From now on/);
    await first.slaim.stop();

    const model = scripted(say("Nothing to do."), say("Undone."), say("Nothing to do."));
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
    expect(shown(model, 1)).toMatch(/no longer in force.*my nightly jobs can wait.*schedule_wakeup.*session 1 of alice/);
    await submit(c, job(1));
    expect(shown(model, 2)).not.toContain("my nightly jobs can wait");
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
    const c = testCluster({ model: squeamish(enqueue("m1", 1), say("Queued.")), agentRetry: AT_ONCE });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/sessions", { text: "forbidden" });
    await c.api("bob", "POST", "/api/jobs", job(1));
    await refused(c);
    expect(places(c)).toEqual(["queued"]);
    // Between two attempts: one that is under way might still act on the session.
    await vi.waitFor(() => expect(c.slaim.store.mayHaveActedOn(1)).toBe(false), { interval: 0 });
    expect((await c.api("alice", "POST", "/api/sessions/1/withdraw")).body).toMatchObject({ status: "withdrawn" });
    await started(c, 1);
    const [last] = await runs(c);
    expect(last).toMatchObject({ summary: "Queued.", events: [{ type: "job_submitted", jobId: 1 }] });
    expect(c.slaim.policy.status.failing).toBeNull();
    expect((await runs(c)).at(-1).events).toMatchObject([{ type: "session_started", sessionId: 1 }]); // still on record
  });

  it("no longer blocks them once the job with it as its intent is cancelled", async () => {
    const c = testCluster({ model: squeamish(enqueue("m1", 2), say("Queued.")), agentRetry: AT_ONCE });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "forbidden" }));
    await c.api("bob", "POST", "/api/jobs", job(1));
    await refused(c);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await started(c, 2);
    expect((await runs(c))[0]).toMatchObject({
      summary: "Queued.",
      events: [{ type: "job_submitted", jobId: 2 }, { type: "tasks_finished", jobId: 1, machine: null, cancelled: 1 }],
    });
  });

  it("is not reported as a failure any more when nothing else waits", async () => {
    const c = testCluster({ model: squeamish(say("Nothing to do.")), agentRetry: NEVER });
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "forbidden" }));
    await c.slaim.policy.idle();
    expect(c.slaim.policy.status.failing).toMatchObject({ error: "content policy" });
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    c.slaim.policy.settingsChanged(); // ends the pause
    await vi.waitFor(() => expect(c.slaim.policy.status.failing).toBeNull());
    // Only that the job was cancelled is left for the agent.
    expect((await runs(c)).map((r) => [r.events.map((e: any) => e.type), r.error])).toEqual([[["tasks_finished"], null], [["job_submitted"], "content policy"]]);
  });

  it("leaves the prompt, too, when it was a lasting session of a failed attempt and has ended since", async () => {
    at("2027-03-01T06:00:00Z");
    const answers = [
      call(["resolve_session", { sessionId: 1, status: "lasting", endsAt: "2027-03-02T00:00:00Z", reason: "Until tomorrow." }]), new Error("down"),
      enqueue("m1", 1), say("Queued."),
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
    expect((await runs(c))[0]).toMatchObject({ summary: "Queued.", events: [{ type: "job_submitted", jobId: 1 }, { type: "session_ended", sessionId: 1 }] });
  });

  it.each(["done", "declined"])("leaves the prompt when a failed attempt has answered the session: %s", async (status) => {
    const answers = [call(["resolve_session", { sessionId: 1, status, reason: "x" }]), new Error("down"), enqueue("m1", 1), say("Queued.")];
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
      enqueue("m1", 1), say("Queued."),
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
    expect(last).toMatchObject({ summary: "Queued.", events: [{ type: "job_submitted" }, { type: "session_ended" }] });
    expect(last.prompt).toMatch(/left out after a failed attempt[^]*schedule_wakeup[^]*"wakeupId":1/); // enough to undo it
    expect(JSON.stringify(c.slaim.store.agentLog(1))).toContain("end of what is forbidden"); // the record is complete
  });

  it("leaves the prompt after one more attempt if the agent had acted on the session, which it then undoes", async () => {
    let strict = false;
    const later = call(["schedule_wakeup", { at: "2100-01-01T00:00:00Z", note: "for alice", reason: "session 1" }]);
    const answers = [later, new Error("down"), call(["cancel_wakeup", { wakeupId: 1, reason: "session 1 was withdrawn" }]), say("Undone.")];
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
    expect(c.slaim.store.getAgentRun(3)!.prompt).toMatch(/left out after a failed attempt[^]*schedule_wakeup/);
    expect(c.slaim.store.pendingWakeups()).toEqual([]);
  });
});
