import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INTERRUPTED } from "../src/policy/agent.ts";
import { agentModel } from "../src/policy/model.ts";
import { redactor } from "../src/policy/redact.ts";
import type { ModelSettings } from "../src/settings.ts";
import { limits } from "../src/db.ts";
import { addModel, dir, job, newJob, putGlobalNote, testCluster, turnAgent, type TestCluster } from "./helpers.ts";
import { call, enqueue, say, scripted, type Answer } from "./model.ts";

const shown = (model: MockLanguageModelV4, n = 0) => JSON.stringify(model.doGenerateCalls[n]!.prompt);
const resolve = (sessionId: number) => call(["resolve_session", { sessionId, status: "done", reason: "ok" }]);

const KEY = "sk-first-0123456789abcd";
const SECOND_KEY = "sk-second-0123456789wxyz";
/** Of a model that is not tried. */
const THIRD_KEY = "sk-third-0123456789efgh";
const keys = [KEY, SECOND_KEY, THIRD_KEY];
const SETTINGS = "/api/admin/settings";
/** Attempts follow each other at once. */
const AT_ONCE = [1];
/** No second round of attempts within a test. */
const NEVER = [1e9];

const ask = (c: TestCluster, text: string, user = "alice") => c.api(user, "POST", "/api/sessions", { text });
/** Changes the global note, which wakes the agent. */
const note = (c: TestCluster, text: string) => putGlobalNote(c, text);
const runs = async (c: TestCluster, query = "") => (await c.api("bob", "GET", `/api/agent/runs${query}`)).body as any[];
const status = async (c: TestCluster) => (await c.api("bob", "GET", "/api/agent/status")).body;
/** An agent with two models of different providers. */
async function twoModels(first: MockLanguageModelV4, second: MockLanguageModelV4, agentPausesMs = AT_ONCE) {
  const c = testCluster({ agentModel: (m) => (m.provider === "openai" ? first : second), agentPausesMs });
  await addModel(c, { provider: "openai", model: "first-model", apiKey: KEY });
  await addModel(c, { provider: "anthropic", model: "second-model", apiKey: SECOND_KEY });
  return c;
}

describe("events that wait for the agent", () => {
  it("survive a crash between two attempts; the attempt it cut off is marked as failed", async () => {
    const first = testCluster({ model: scripted(new Error("provider down")), agentPausesMs: NEVER });
    await ask(first, "please");
    await note(first, "be kind");
    await first.slaim.policy.idle();
    await first.api("alice", "POST", "/api/jobs", job(1, { intent: "urgent" })); // during the pause
    // A crash, while the second attempt is at work: nothing is closed or finished.
    first.slaim.store.startAgentRun({ eventIds: [1, 2, 3], provider: "openai", model: "m", instructions: "", prompt: "" });

    const model = scripted(resolve(1), call(["query_job", { jobId: 1 }]), say("All done."));
    const second = testCluster({ dataDir: first.dataDir, model });
    second.slaim.start();
    await second.slaim.policy.idle();
    const [third, cutOff, failed] = await runs(second);
    expect(failed).toMatchObject({ attempt: 1, error: "provider down" });
    expect(cutOff).toMatchObject({ attempt: 2, error: INTERRUPTED, finishedAt: expect.any(Number) });
    // The open session was not handed over a second time.
    expect(third).toMatchObject({ attempt: 3, error: null, summary: "All done." });
    expect(third.events.map((e: any) => e.type)).toEqual(["session_started", "global_note_changed", "job_submitted"]);
    expect(second.slaim.store.takeAgentEvents(10)).toEqual([]); // all handled
    await second.slaim.stop();
  });

  it("are in a batch once, and a change that comes during a run is not lost", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const model = new MockLanguageModelV4({ doGenerate: async () => (await held, say("Looked.")) });
    const c = testCluster({ model });
    const add = (text: string) => note(c, text);
    await add("one");
    await new Promise((r) => setTimeout(r, 5));
    expect(model.doGenerateCalls).toHaveLength(1);
    await add("two"); // the run under way does not know them
    await add("three");
    release();
    await c.slaim.policy.idle();
    expect((await runs(c)).map((r) => r.events)).toEqual([[{ type: "global_note_changed" }], [{ type: "global_note_changed" }]]);
    expect(shown(model, 1)).toContain("three");
  });

  it("start a run also when they come just as the last one ends", async () => {
    // At every step between the end of the run and the engine's rest.
    for (let steps = 0; steps < 12; steps++) {
      const c = testCluster({ model: scripted(say("First."), say("Second.")) });
      const { store, policy } = c.slaim;
      const finish = store.finishAgentRun.bind(store);
      let late = false;
      store.finishAgentRun = (...args) => {
        finish(...args);
        if (late) return;
        late = true;
        void (async () => {
          for (let i = 0; i < steps; i++) await null;
          policy.emit({ type: "global_note_changed" });
        })();
      };
      await ask(c, "please");
      await vi.waitFor(async () => expect(await runs(c)).toMatchObject([{ summary: "Second.", events: [{ type: "global_note_changed" }] }, { summary: "First." }]));
    }
  });

  it("include every open session when the agent is turned on, the oldest first", async () => {
    const model = scripted(say("Looked."));
    const c = testCluster({ agentModel: () => model, agentPausesMs: NEVER });
    for (let i = 0; i < 1005; i++) c.slaim.store.startSession("alice", { text: `wish ${i}`, token: null });
    await turnAgent(c, true);
    await vi.waitFor(async () => expect((await runs(c)).at(-1)).toMatchObject({ summary: "Looked." }));
    expect((await runs(c)).at(-1).events.map((e: any) => e.sessionId)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(c.slaim.store.takeAgentEvents(10_000).map((e) => (e.event as any).sessionId)).toEqual(Array.from({ length: 905 }, (_, i) => i + 101));
  });

  it("are recorded together with what they are about, or neither is", async () => {
    const model = scripted(say("One."), say("Two."));
    const c = testCluster({ model });
    const { store, policy } = c.slaim;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const add = store.addAgentEvent.bind(store);
    const full = () => {
      throw new Error("database is full");
    };
    try {
      store.addAgentEvent = full;
      expect((await c.api("alice", "POST", "/api/jobs", job(2, { intent: "urgent" }))).status).toBe(500);
      expect(store.countJobs({})).toBe(0);
      expect(store.countTasks({})).toBe(0);
      await c.addMachine("m1");
      store.createJob(newJob(1));
      c.enqueue(1, "m1");
      await c.slaim.dispatcher.settled();
      c.executor.finish(dir("1-0"), 0);
      await expect(c.tick()).rejects.toThrow("database is full"); // logged, and polled again later
      expect(store.getTask(1)!.state).toBe("running");

      // It finishes, with its event, once that can be recorded.
      store.addAgentEvent = add;
      await vi.waitFor(async () => (await c.tick(), expect(store.getTask(1)!.state).toBe("succeeded")));
      await policy.idle();
      expect((await runs(c)).map((r) => r.events)).toEqual([[{ type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 1, failed: 0, cancelled: 0 }]]);

      // The agent is woken after the transaction, not within it.
      expect(() => store.transaction(() => (policy.emit({ type: "global_note_changed" }), full()))).toThrow("database is full");
      await policy.idle();
      expect(model.doGenerateCalls).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("are not recorded while the agent is off; those that waited when it was turned off wait on", async () => {
    const model = scripted(new Error("down"), call(["query_job", { jobId: 1 }]), say("Done."));
    const c = testCluster({ agentModel: () => model, agentPausesMs: NEVER });
    await turnAgent(c, true);
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "first" }));
    await c.slaim.policy.idle();
    await turnAgent(c, false);
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "second" }));
    expect(await status(c)).toEqual({ enabled: false, failing: null });
    expect(c.slaim.store.takeAgentEvents(10).map((e) => e.event)).toMatchObject([{ type: "job_submitted", jobId: 1 }]);
    await turnAgent(c, true);
    await c.slaim.policy.idle();
    const [last] = await runs(c);
    // A job the agent was never told of is handed over when it is turned on.
    expect(last).toMatchObject({ summary: "Done.", events: [{ type: "job_submitted", jobId: 1 }, { type: "job_submitted", jobId: 2, intent: "second" }] });
  });
});

describe("a failed attempt", () => {
  it("is followed by one that knows what was changed already, also when the session was answered before the failure", async () => {
    const model = scripted(
      call(["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 2 }], reason: "alice asked for it" }], ["resolve_session", { sessionId: 2, status: "done", reason: "started" }]),
      new Error("connection lost"),
      say("Nothing was missing."),
    );
    const c = testCluster({ model, agentPausesMs: AT_ONCE });
    await c.addMachine("m1");
    c.slaim.store.createJob(newJob(2)); // its session is 1
    await ask(c, "start my job 1 on m1");
    await vi.waitFor(async () => expect(await runs(c)).toMatchObject([{ summary: expect.any(String) }, {}]));

    expect(shown(model, 0)).not.toContain("Changes made earlier");
    const retry = shown(model, 2);
    expect(retry).toContain("Changes made earlier for these events");
    expect(retry).toContain("Check the current state");
    expect(retry).not.toContain("alice asked for it"); // free text may be what made it fail
    expect(retry).toMatch(/enqueue.*m1[^}]*tasks[^}]*2/);
    expect(await runs(c)).toMatchObject([
      { attempt: 2, error: null, summary: "Nothing was missing.", changes: [] },
      { attempt: 1, error: "connection lost", changes: [{ action: "enqueue" }, { action: "resolve_session" }] },
    ]);
    // The session shows what all attempts changed.
    const session = (await c.api("alice", "GET", "/api/sessions/2")).body;
    expect(session).toMatchObject({ status: "done", agentSummary: "Nothing was missing." });
    expect(session.agentChanges.map((x: any) => x.action)).toEqual(["enqueue", "resolve_session"]);

    // Later events know nothing of it.
    const before = model.doGenerateCalls.length;
    await ask(c, "another");
    await c.slaim.policy.idle();
    expect(shown(model, before)).not.toContain("Changes made earlier");
  });

  it("does not hide the run that answered a session it was not given", async () => {
    const c = testCluster({ model: scripted(say("Later."), call(["query_state", {}], ["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "asked" }], ["resolve_session", { sessionId: 2, status: "done", reason: "started" }]), say("Found a session.")) });
    await c.addMachine("m1");
    c.slaim.store.createJob(newJob(1)); // its session is 1
    await ask(c, "start my job"); // run 1 reads it, and leaves it open
    await c.slaim.policy.idle();
    await note(c, "p"); // run 2 is not given it
    await c.slaim.policy.idle();
    const session = (await c.api("alice", "GET", "/api/sessions/2")).body;
    expect(session).toMatchObject({ status: "done", agentSummary: "Found a session." });
    expect(session.agentChanges.map((x: any) => x.action)).toEqual(["enqueue", "resolve_session"]);
    expect((await runs(c, "?session=2")).map((r) => r.id)).toEqual([2, 1]);
    expect((await runs(c, "?user=Alice")).map((r) => r.id)).toEqual([2, 1]); // of run 2, only the change names the session, and nothing its user
  });

  it("is followed at once by one with the next model, and after the last by one with the first, until one recovers", async () => {
    const order: string[] = [];
    let firstIsBack = false;
    const first = new MockLanguageModelV4({
      doGenerate: async () => {
        order.push("first");
        if (firstIsBack) return say("Back.");
        throw new Error(`first is down for ${KEY}`);
      },
    });
    const second = new MockLanguageModelV4({
      doGenerate: async () => {
        order.push("second");
        if (order.length === 4) firstIsBack = true;
        throw new Error(`second is down for ${SECOND_KEY}`);
      },
    });
    const c = await twoModels(first, second);
    await ask(c, "please");
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: expect.any(String) }));
    expect(order).toEqual(["first", "second", "first", "second", "first"]);
    const all = (await runs(c)).reverse();
    expect(all.map((r) => [r.attempt, r.provider, r.model])).toEqual([
      [1, "openai", "first-model"], [2, "anthropic", "second-model"],
      [3, "openai", "first-model"], [4, "anthropic", "second-model"],
      [5, "openai", "first-model"],
    ]);
    expect(all[1].error).toBe("second is down for [API key]");
    expect(await status(c)).toEqual({ enabled: true, failing: null });
  });

  it("is waited after only once all models have failed, and says until when", async () => {
    const c = await twoModels(scripted(), scripted(), NEVER);
    await ask(c, "please");
    await c.slaim.policy.idle();
    const { failing } = await status(c);
    expect(failing.attempts).toBe(2);
    expect(failing.nextAttemptAt).toBeGreaterThan(Date.now() + 1e8);
  });

  it("is made with the model as it was when it began, also if that is changed, moved or removed while others are left", async () => {
    for (const [method, path, body] of [
      ["PUT", "/1", { provider: "openai", model: "other", apiKey: "sk-new-0123456789" }],
      ["PUT", "", { ids: [2, 1] }],
      ["DELETE", "/1", undefined],
    ] as const) {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const first = new MockLanguageModelV4({ doGenerate: async () => (await held, say("Done.")) });
      const c = await twoModels(first, scripted());
      await ask(c, "please");
      await vi.waitFor(() => expect(first.doGenerateCalls).toHaveLength(1));
      expect((await c.api("admin", method, `${SETTINGS}/agentModels${path}`, body)).status).toBe(200);
      release();
      await c.slaim.policy.idle();
      expect(await runs(c), method + path).toMatchObject([{ attempt: 1, model: "first-model", error: null, summary: "Done." }]);
    }
  });

  it("shows as failing until one succeeds; new settings end the pause, and new events join the next attempt", async () => {
    const wrong = scripted(new Error("401 wrong key"));
    const c = testCluster({ agentModel: (m) => (m.provider === "openai" && m.apiKey === KEY ? scripted(say("Fine.")) : wrong), agentPausesMs: NEVER });
    expect(await status(c)).toEqual({ enabled: false, failing: null });
    const id = await addModel(c, { provider: "openai", apiKey: "sk-wrong-0123456789" });
    expect(await status(c)).toEqual({ enabled: true, failing: null });
    await ask(c, "one");
    await c.slaim.policy.idle();
    const { failing } = await status(c);
    expect(failing).toMatchObject({ attempts: 1, error: "401 wrong key" });
    expect(Math.abs(failing.since - Date.now())).toBeLessThan(5000);
    expect(failing.nextAttemptAt).toBeGreaterThan(Date.now() + 1e8);
    expect((await c.api(null, "GET", "/api/agent/status")).status).toBe(401);

    await ask(c, "two");
    await c.slaim.policy.idle();
    expect(wrong.doGenerateCalls).toHaveLength(1); // still pausing
    await c.api("admin", "PUT", `${SETTINGS}/agentModels/${id}`, { provider: "openai", apiKey: KEY });
    await c.slaim.policy.idle();
    expect((await runs(c))[0]).toMatchObject({ attempt: 2, error: null, events: [{ sessionId: 1 }, { sessionId: 2 }] });
    expect((await status(c)).failing).toBeNull();
  });

  it("is also one that used up its steps, or whose answer was cut off", async () => {
    const c = testCluster({
      model: scripted(call(["query_state", {}]), { ...say("The pol"), finishReason: { unified: "length" as const, raw: undefined } as any }, { ...say("Hm"), finishReason: { unified: "other" as const, raw: "?" } as any }, say("Done.")),
      agentPausesMs: AT_ONCE,
    });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { maxSteps: 1 });
    await ask(c, "please");
    await vi.waitFor(async () => expect(await runs(c)).toHaveLength(4));
    await c.slaim.policy.idle();
    expect((await runs(c)).map((r) => r.error)).toEqual([null, "The model did not finish its answer (reason given: other).", "The model did not finish its answer (reason given: length).", "The agent was not done after 1 steps, the most a run may take."]);
  });

  it("is one whose steps could not be recorded", async () => {
    const model = scripted(call(["query_state", {}]), say("Done."));
    const c = testCluster({ model, agentPausesMs: NEVER });
    c.slaim.store.addAgentStep = () => {
      throw new Error("disk full");
    };
    await ask(c, "please");
    await c.slaim.policy.idle();
    expect(model.doGenerateCalls).toHaveLength(1);
    expect(await runs(c)).toMatchObject([{ error: "disk full" }]);
  });
});

describe("the record of a run", () => {
  it("holds what the agent was given and each step, for every user to read", async () => {
    const model = scripted(
      call(["query_job", { jobId: 1 }], ["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "urgent" }], ["reorder", { jobId: 1, to: "sideways", reason: "too much" }]),
      say("Queued job 1."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    await c.api("admin", "PUT", `${SETTINGS}/agentModels/1`, { provider: "openai", model: "some-model" });
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "urgent" }));
    await c.slaim.policy.idle();

    const [listed] = await runs(c);
    expect(Object.keys(listed).sort()).toEqual(["attempt", "changes", "error", "events", "finishedAt", "id", "inputTokens", "model", "outputTokens", "provider", "startedAt", "summary"]);
    expect(listed).toMatchObject({ attempt: 1, provider: "openai", model: "some-model", inputTokens: 200, outputTokens: 20 });

    const run = (await c.api("bob", "GET", "/api/agent/runs/1")).body;
    expect(run).toMatchObject(listed);
    const [system, user] = model.doGenerateCalls[0]!.prompt;
    expect(run.instructions).toBe(system!.content);
    expect(run.prompt).toBe((user!.content as { text: string }[])[0]!.text);
    expect(run.steps).toMatchObject([
      {
        step: 1, text: "", inputTokens: 100, outputTokens: 10, at: expect.any(Number),
        toolCalls: [
          { tool: "query_job", input: { jobId: 1 }, output: { job: { id: 1, sessionId: 1 }, conversation: [{ id: 1, from: "alice", text: "urgent" }], tasks: [{ command: "./sim --seed 0" }] } },
          { tool: "enqueue", input: { entries: [{ machine: "m1", jobId: 1, count: 1 }] }, output: { ok: true, results: [{ machine: "m1", jobId: 1, ok: true, tasks: 1 }] } },
          { tool: "reorder", input: { to: "sideways" }, error: expect.stringContaining("sideways") },
        ],
      },
      { step: 2, text: "Queued job 1.", toolCalls: [] },
    ]);
    expect((await c.api("bob", "GET", "/api/agent/runs/9")).status).toBe(404);
    expect((await c.api(null, "GET", "/api/agent/runs/1")).status).toBe(401);
  });

  it("is written step by step: a run in progress shows what it has done", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const answers = [call(["query_state", {}]), say("Done.")];
    const model = new MockLanguageModelV4({ doGenerate: async () => (answers.length === 1 && (await held), answers.shift()!) });
    const c = testCluster({ model });
    await ask(c, "please");
    await vi.waitFor(async () => expect((await c.api("bob", "GET", "/api/agent/runs/1")).body.steps).toHaveLength(1));
    expect((await runs(c))[0]).toMatchObject({ finishedAt: null, summary: null });
    release();
    await c.slaim.policy.idle();
  });

  it("can be found by job, user and session, and is listed in pages", async () => {
    const c = testCluster({ model: scripted(enqueue("m1", 1), say("a"), call(["reorder", { jobId: 1, to: "back", reason: "x" }]), say("b"), resolve(2), say("c"), say("d")) });
    await c.addMachine("m1");
    c.slaim.store.updateMachine("m1", { draining: true }); // the job's task stays in the queue
    const submit = async (body: Promise<unknown>) => (await body, await c.slaim.policy.idle());
    await submit(c.api("alice", "POST", "/api/jobs", job(1, { intent: "mine" }))); // 1: its session is 1
    await submit(note(c, "p")); // 2: changes job 1
    await submit(ask(c, "hello", "bob")); // 3: session 2
    await submit(Promise.resolve(c.slaim.policy.emit({ type: "job_waiting_long", jobId: 1 }))); // 4: names no user
    const ids = async (query: string) => (await runs(c, query)).map((r) => r.id);
    expect(await ids("?job=1")).toEqual([4, 2, 1]);
    expect(await ids("?job=2")).toEqual([]);
    expect(await ids("?user=ALICE")).toEqual([4, 2, 1]);
    expect(await ids("?user=bob")).toEqual([3]);
    expect(await ids("?session=2")).toEqual([3]);
    expect(await ids("?session=1")).toEqual([1]); // the job's: the run given its first message
    const page = await c.api("bob", "GET", "/api/agent/runs?job=1&limit=1&offset=1");
    expect(page.body.map((r: any) => r.id)).toEqual([2]);
    expect(page.headers.get("x-total-count")).toBe("3");
    expect((await c.api("bob", "GET", "/api/agent/runs?job=x")).status).toBe(400);
  });

  it("contains no model's key nor a job's token, whoever repeats them", async () => {
    const leak = keys.join(" and ");
    const first = scripted(
      call(["query_job", { jobId: 1 }]),
      say("Looked."),
      { ...call(["schedule_wakeup", { at: new Date(Date.now() + 60_000).toISOString(), note: "look", reason: `because ${leak}` }], ["reorder", { [leak]: 1 }], ["query_job", { jobId: 1 }], ["query_state", {}], ["resolve_session", { sessionId: 2, status: "done", reason: leak }]) },
      new Error(`cut off: ${leak}`),
    );
    const c = await twoModels(first, scripted(say(`Summary with ${leak}`)));
    await addModel(c, { provider: "openai", apiKey: THIRD_KEY });
    await c.api("admin", "PUT", `${SETTINGS}/agentModels/1`, { provider: "openai", model: `model-${KEY}` }); // typed into the wrong field
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.policy.idle();
    const { token } = c.slaim.store.getJob(1)!;
    await ask(c, `my text has ${leak}`);
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ attempt: 2, summary: expect.any(String) }));

    const seen = JSON.stringify([
      await runs(c),
      ...(await Promise.all([1, 2, 3].map(async (id) => (await c.api("bob", "GET", `/api/agent/runs/${id}`)).body))),
      c.slaim.store.agentActions(0, 100),
      (await c.api("alice", "GET", "/api/sessions/2")).body.resolution,
    ]);
    expect(seen).toContain("because [API key] and [API key] and [API key]");
    expect(seen).toContain("Summary with [API key] and [API key] and [API key]");
    expect(seen).toContain('"model":"model-[API key]"');
    for (const secret of [...keys, token]) expect(seen).not.toContain(secret);
    expect(redactor(["ab", "abc", undefined, ""])({ abc: ["xabcx", 1, null] })).toEqual({ "[API key]": ["x[API key]x", 1, null] });
  });

  it("is what the model was given: no model's key in a session, the global note or a job reaches a provider", async () => {
    const leak = keys.join(" and ");
    const first = scripted(call(["query_job", { jobId: 1 }]), say("Looked."), call(["query_state", {}], ["query_job", { jobId: 1 }], ["schedule_wakeup", { at: new Date(Date.now() + 60_000).toISOString(), note: "look", reason: "x" }]), new Error("down"));
    const second = scripted(say("Done."));
    const c = await twoModels(first, second);
    await addModel(c, { provider: "openai", apiKey: THIRD_KEY });
    const { store } = c.slaim;
    store.setGlobalNote(`note ${leak}`);
    await c.api("alice", "POST", "/api/jobs", job(1, { name: leak, tasks: [{ command: `./sim ${leak}` }] }));
    await c.slaim.policy.idle();
    store.logAgentAction = () => {
      throw new Error(`cannot write ${leak}`);
    };
    await ask(c, `session ${leak}`);
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "Done." }));

    const received = JSON.stringify([...first.doGenerateCalls, ...second.doGenerateCalls].map((x) => x.prompt));
    for (const text of ["note", "session", "./sim", "cannot write"]) expect(received).toContain(`${text} [API key] and [API key] and [API key]`);
    for (const key of keys) expect(received).not.toContain(key);
    const results = first.doGenerateCalls[3]!.prompt.flatMap((m) => (m.role === "tool" ? m.content : [])).map((part: any) => part.output.value);
    const recorded = store.getAgentRun(2)!.steps[0]!.toolCalls;
    expect(recorded.map((x) => x.output ?? x.error)).toEqual(results);
    const [system, user] = second.doGenerateCalls[0]!.prompt;
    expect((await c.api("bob", "GET", "/api/agent/runs/3")).body).toMatchObject({ instructions: system!.content, prompt: (user!.content as { text: string }[])[0]!.text });
  });

  it("has neither the key a run started with nor the one that replaced it meanwhile", async () => {
    const NEW_KEY = "sk-new-0123456789efgh";
    let c: TestCluster;
    const answers = [
      async () => {
        await c.api("admin", "PUT", `${SETTINGS}/agentModels/1`, { provider: "openai", apiKey: NEW_KEY });
        await c.api("alice", "POST", "/api/jobs", job(1, { name: `${KEY} then ${NEW_KEY}` }));
        return call(["query_state", {}]);
      },
      async () => say(`Saw ${KEY} then ${NEW_KEY}`),
    ];
    const model = new MockLanguageModelV4({ doGenerate: () => answers.shift()!() });
    c = testCluster({ agentModel: () => model, agentPausesMs: NEVER });
    await addModel(c, { provider: "openai", apiKey: KEY });
    await ask(c, "please");
    await c.slaim.policy.idle();

    const record = JSON.stringify((await c.api("bob", "GET", "/api/agent/runs/1")).body);
    expect(record).toContain("Saw [API key] then [API key]");
    expect(shown(model, 1)).toContain('"name":"[API key] then [API key]"');
    for (const text of [record, shown(model, 1)]) for (const key of [KEY, NEW_KEY]) expect(text).not.toContain(key);
  });

  it("holds the model's reasoning where the provider returns it, without keys", async () => {
    const think = (text: string, answer: Answer) => ({ ...answer, content: [{ type: "reasoning" as const, text }, ...answer.content] }) as Answer;
    const first = scripted(think(`The quota is low. ${KEY}`, call(["query_state", {}])), say("Done."));
    const c = await twoModels(first, scripted());
    await ask(c, "please");
    await c.slaim.policy.idle();
    expect((await c.api("bob", "GET", "/api/agent/runs/1")).body.steps).toMatchObject([{ reasoning: "The quota is low. [API key]", text: "" }, { reasoning: null, text: "Done." }]);
  });

  it.each(["toolCalls", "sessionId", "session_started", "resolve_session", "messageId"])("keeps its shape when a key is the word %s", async (key) => {
    const model = scripted(call(["enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: `for ${key}` }], ["resolve_session", { sessionId: 2, status: "done", reason: "ok" }]), say("Done."));
    const c = testCluster({ agentModel: () => model });
    await c.addMachine("m1");
    await addModel(c, { provider: "openai", apiKey: key });
    c.slaim.store.createJob(newJob(1)); // its session is 1; the agent is not told of it
    await ask(c, `about ${key}`);
    await c.slaim.policy.idle();
    const run = (await c.api("bob", "GET", "/api/agent/runs/1")).body;
    expect(run).toMatchObject({
      summary: "Done.",
      error: null,
      events: [{ type: "session_started", sessionId: 2, messageId: 1, user: "alice", text: "about [API key]" }],
      changes: [{ action: "enqueue", detail: { machine: "m1", jobId: 1, tasks: 1 }, reason: "for [API key]" }, { action: "resolve_session" }],
      steps: [{ step: 1, inputTokens: 100, toolCalls: [{ tool: "enqueue" }, { tool: "resolve_session" }] }, { step: 2, text: "Done.", toolCalls: [] }],
    });
    expect(run.steps[0].toolCalls[0].input.reason).toBe("for [API key]");
    expect(await runs(c, "?session=2")).toHaveLength(1);
  });

  it("stays of a moderate size with 200 machines and 200 unfinished jobs", async () => {
    const c = testCluster({ model: scripted(call(["query_state", {}]), say("Looked.")) });
    for (let i = 0; i < 200; i++) {
      c.slaim.store.addMachine({ name: `marin-${i}`, host: `marin-${i}`, port: null, sshUser: "slaim", workDir: "slaim", labels: ["lab"], capCores: null, capMemoryMb: null, capGpus: null });
      c.slaim.store.updateMachine(`marin-${i}`, { os: "linux", arch: "arm64", cores: 256, memoryMb: 515_000.5, gpus: 0, load1: 12.34 });
      const jobId = c.slaim.store.createJob(newJob(300, { name: `sweep-${i}` }));
      c.slaim.store.enqueue({ machine: `marin-${i}`, jobId, count: 100, fit: limits(c.slaim.store.getMachine(`marin-${i}`)!) });
    }
    await ask(c, "anything");
    await c.slaim.policy.idle();
    const size = JSON.stringify((await c.api("bob", "GET", "/api/agent/runs/1")).body).length;
    const prompt = c.slaim.store.getAgentRun(1)!.prompt.length;
    console.log(`a run's record with 200 machines and 200 jobs: ${size} bytes, of them ${prompt} characters of prompt; one step is a query_state`);
    expect(size).toBeLessThan(500_000);
    expect(JSON.stringify(await runs(c)).length).toBeLessThan(1000);
  }, 60_000); // about size, not speed: a slow computer may need a while to make 200 jobs
});

describe("a call to the model", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });
  /** A model on a local server that does this with each request. */
  async function localModel(handle: Parameters<typeof createServer>[1]) {
    server = createServer(handle).listen(0, "127.0.0.1");
    await new Promise((r) => server!.once("listening", r));
    const settings: ModelSettings = { provider: "openai", apiKey: KEY, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
    return agentModel(settings, testCluster().slaim.chatgpt)!;
  }

  it("fails when the connection is lost, before or within the answer", async () => {
    let n = 0;
    const model = await localModel((req, res) => {
      req.resume().on("end", () => {
        if (n++ === 0) return res.socket!.destroy();
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"id":', () => res.socket!.destroy());
      });
    });
    for (let i = 0; i < 2; i++) await expect(generateText({ model, prompt: "x", maxRetries: 0 })).rejects.toThrow();
    expect(n).toBe(2);
  });

  it("that never answers does not hold up the head's shutdown, and its events wait", async () => {
    let asked!: () => void;
    const arrived = new Promise<void>((r) => (asked = r));
    let hungUp = false;
    const model = await localModel((req, res) => (res.on("close", () => (hungUp = true)), req.resume().on("end", asked)));
    const c = testCluster({ model });
    await c.addMachine("m1");
    await ask(c, "please");
    await arrived;
    const began = Date.now();
    await c.slaim.stop();
    expect(Date.now() - began).toBeLessThan(1000);
    await vi.waitFor(() => expect(hungUp).toBe(true));

    const again = testCluster({ dataDir: c.dataDir, executor: c.executor, model: scripted(resolve(1), say("Done.")) });
    again.slaim.start();
    await again.slaim.policy.idle();
    expect(await runs(again)).toMatchObject([{ attempt: 2, error: null, events: [{ sessionId: 1 }] }, { attempt: 1, error: INTERRUPTED }]);
    // A stop of the head is no failure of the provider.
    expect(again.slaim.store.agentFailures(INTERRUPTED)).toBeNull();
    expect(c.executor.task(dir("1-0"))).toBeUndefined();
    await again.slaim.stop();
  });
});
