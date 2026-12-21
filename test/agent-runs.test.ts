import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { INTERRUPTED } from "../src/policy/agent.ts";
import { agentModel } from "../src/policy/model.ts";
import { redactor } from "../src/policy/redact.ts";
import type { ProviderSettings } from "../src/settings.ts";
import { dir, job, testCluster, type TestCluster } from "./helpers.ts";

const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};
const say = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] });
const call = (...calls: [tool: string, input: unknown][]) => ({
  content: calls.map(([toolName, input], i) => ({ type: "tool-call" as const, toolCallId: `call-${i}`, toolName, input: JSON.stringify(input) })),
  finishReason: { unified: "tool-calls" as const, raw: undefined },
  usage,
  warnings: [],
});
type Answer = ReturnType<typeof say> | ReturnType<typeof call>;
/** A model that gives the answers in turn; an Error is thrown. */
const scripted = (...answers: (Answer | Error)[]) =>
  new MockLanguageModelV4({
    doGenerate: async () => {
      const next = answers.shift() ?? new Error("no answer left");
      if (next instanceof Error) throw next;
      return next;
    },
  });
const shown = (model: MockLanguageModelV4, n = 0) => JSON.stringify(model.doGenerateCalls[n]!.prompt);
const resolve = (requestId: number) => call(["resolve_request", { requestId, status: "done", reason: "ok" }]);

const MAIN_KEY = "sk-main-0123456789abcd";
const BACKUP_KEY = "sk-backup-0123456789wxyz";
const SETTINGS = "/api/admin/settings";
/** Attempts follow each other at once. */
const AT_ONCE = { pausesMs: [1, 1], roundPauseMs: 1 };
/** No second attempt within a test. */
const NEVER = { pausesMs: [1e9, 1e9], roundPauseMs: 1e9 };

const ask = (c: TestCluster, text: string, user = "alice") => c.api(user, "POST", "/api/requests", { text });
const runs = async (c: TestCluster, query = "") => (await c.api("bob", "GET", `/api/agent/runs${query}`)).body as any[];
const status = async (c: TestCluster) => (await c.api("bob", "GET", "/api/agent/status")).body;
/** Both providers set up, each with its model. */
async function twoProviders(main: MockLanguageModelV4, backup: MockLanguageModelV4, agentRetry = AT_ONCE) {
  const c = testCluster({ agentModel: (p) => (p.apiKey === undefined ? null : p.apiKey === BACKUP_KEY ? backup : main), agentRetry });
  await c.api("admin", "PUT", `${SETTINGS}/agentBackup`, { provider: "anthropic", model: "backup-model", apiKey: BACKUP_KEY });
  await c.api("admin", "PUT", `${SETTINGS}/agent`, { model: "main-model", apiKey: MAIN_KEY });
  return c;
}

describe("events that wait for the agent", () => {
  it("survive a crash between two attempts; the attempt it cut off is marked as failed", async () => {
    const first = testCluster({ model: scripted(new Error("provider down")), agentRetry: NEVER });
    await ask(first, "please");
    await first.api("admin", "POST", "/api/admin/policies", { text: "be kind" });
    await first.slaim.policy.idle();
    await first.api("alice", "POST", "/api/jobs", job(1, { intent: "urgent" })); // during the pause
    // A crash, while the second attempt is at work: nothing is closed or finished.
    first.slaim.store.startAgentRun({ eventIds: [1, 2, 3], provider: "openai", model: "m", instructions: "", prompt: "" });

    const model = scripted(resolve(1), say("All done."));
    const second = testCluster({ dataDir: first.dataDir, model });
    second.slaim.start();
    await second.slaim.policy.idle();
    const [third, cutOff, failed] = await runs(second);
    expect(failed).toMatchObject({ attempt: 1, error: "provider down" });
    expect(cutOff).toMatchObject({ attempt: 2, error: INTERRUPTED, finishedAt: expect.any(Number) });
    // The open request was not handed over a second time.
    expect(third).toMatchObject({ attempt: 3, error: null, summary: "All done." });
    expect(third.events.map((e: any) => e.type)).toEqual(["request_submitted", "policy_changed", "job_submitted"]);
    expect(second.slaim.store.takeAgentEvents(10)).toEqual([]); // all handled
    await second.slaim.stop();
  });

  it("are in a batch once, and a change that comes during a run is not lost", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const model = new MockLanguageModelV4({ doGenerate: async () => (await held, say("Looked.")) });
    const c = testCluster({ model });
    const add = (text: string) => c.api("admin", "POST", "/api/admin/policies", { text });
    await add("one");
    await new Promise((r) => setTimeout(r, 5));
    expect(model.doGenerateCalls).toHaveLength(1);
    await add("two"); // the run under way does not know them
    await add("three");
    release();
    await c.slaim.policy.idle();
    expect((await runs(c)).map((r) => r.events)).toEqual([[{ type: "policy_changed" }], [{ type: "policy_changed" }]]);
    expect(shown(model, 1)).toContain("three");
  });

  it("start a run also when they come just as the last one found nothing more to do", async () => {
    const c = testCluster({ model: scripted(say("First."), say("Second.")) });
    const { store, policy } = c.slaim;
    const take = store.takeAgentEvents.bind(store);
    let late = false;
    store.takeAgentEvents = (limit) => {
      const events = take(limit);
      if (events.length === 0 && !late) {
        late = true;
        queueMicrotask(() => policy.emit({ type: "policy_changed" }));
      }
      return events;
    };
    await ask(c, "please");
    await vi.waitFor(async () => expect(await runs(c)).toMatchObject([{ summary: "Second.", events: [{ type: "policy_changed" }] }, { summary: "First." }]));
  });

  it("include every open request when the agent is turned on, the oldest first", async () => {
    const model = scripted(say("Looked."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null), agentRetry: NEVER });
    for (let i = 0; i < 1005; i++) c.slaim.store.addRequest("alice", `wish ${i}`);
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { apiKey: MAIN_KEY });
    await vi.waitFor(async () => expect((await runs(c)).at(-1)).toMatchObject({ summary: "Looked." }));
    expect((await runs(c)).at(-1).events.map((e: any) => e.requestId)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(c.slaim.store.takeAgentEvents(10_000).map((e) => (e.event as any).requestId)).toEqual(Array.from({ length: 905 }, (_, i) => i + 101));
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
      store.addReservation({ machine: "m1", user: "alice", startsAt: 1, endsAt: 2, reason: "x" });
      await c.tick();
      expect(store.activeReservations()).toHaveLength(1);

      // It expires, with its event, once that can be recorded.
      store.addAgentEvent = add;
      await vi.waitFor(async () => (await c.tick(), expect(store.activeReservations()).toEqual([])));
      await policy.idle();
      expect((await runs(c)).map((r) => r.events)).toMatchObject([[{ type: "reservation_expired" }]]);

      // The agent is woken after the transaction, not within it.
      expect(() => store.transaction(() => (policy.emit({ type: "policy_changed" }), full()))).toThrow("database is full");
      await policy.idle();
      expect(model.doGenerateCalls).toHaveLength(1);
    } finally {
      logged.mockRestore();
    }
  });

  it("are not recorded while the agent is off; those that waited when it was turned off wait on", async () => {
    const model = scripted(new Error("down"), say("Done."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null), agentRetry: NEVER });
    const key = (apiKey: string | null) => c.api("admin", "PUT", `${SETTINGS}/agent`, { apiKey });
    await key(MAIN_KEY);
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "first" }));
    await c.slaim.policy.idle();
    await key(null);
    await c.api("alice", "POST", "/api/jobs", job(1, { intent: "second" }));
    expect(await status(c)).toEqual({ enabled: false, failing: null });
    await key(MAIN_KEY);
    await c.slaim.policy.idle();
    const [last] = await runs(c);
    expect(last).toMatchObject({ summary: "Done.", events: [{ type: "job_submitted", jobId: 1 }] });
  });
});

describe("a failed attempt", () => {
  it("is followed by one that knows what was changed already, also when the request was answered before the failure", async () => {
    const model = scripted(
      call(["set_user_quota", { user: "bob", maxCores: 4, reason: "alice asked for it" }], ["resolve_request", { requestId: 1, status: "done", reason: "limited" }]),
      new Error("connection lost"),
      say("Nothing was missing."),
    );
    const c = testCluster({ model, agentRetry: AT_ONCE });
    await ask(c, "limit bob to 4 cores");
    await vi.waitFor(async () => expect(await runs(c)).toMatchObject([{ summary: expect.any(String) }, {}]));

    expect(shown(model, 0)).not.toContain("Changes already made");
    const retry = shown(model, 2);
    expect(retry).toContain("Changes already made for these events");
    expect(retry).toContain("alice asked for it");
    expect(retry).toMatch(/set_user_quota.*maxCores[^}]*4/);
    expect(await runs(c)).toMatchObject([
      { attempt: 2, error: null, summary: "Nothing was missing.", changes: [] },
      { attempt: 1, error: "connection lost", changes: [{ action: "set_user_quota" }, { action: "resolve_request" }] },
    ]);
    // The request shows what all attempts changed.
    const request = (await c.api("alice", "GET", "/api/requests/1")).body;
    expect(request).toMatchObject({ status: "done", agentSummary: "Nothing was missing." });
    expect(request.agentChanges.map((x: any) => x.action)).toEqual(["set_user_quota", "resolve_request"]);

    // Later events know nothing of it.
    const before = model.doGenerateCalls.length;
    await ask(c, "another");
    await c.slaim.policy.idle();
    expect(shown(model, before)).not.toContain("Changes already made");
  });

  it("does not hide the run that answered a request it was not given", async () => {
    const c = testCluster({ model: scripted(call(["query_state", {}], ["set_user_quota", { user: "bob", maxCores: 4, reason: "asked" }], ["resolve_request", { requestId: 1, status: "done", reason: "limited" }]), say("Found a request.")) });
    c.slaim.store.addRequest("alice", "limit bob"); // no event
    await c.api("admin", "POST", "/api/admin/policies", { text: "p" });
    await c.slaim.policy.idle();
    const request = (await c.api("alice", "GET", "/api/requests/1")).body;
    expect(request).toMatchObject({ status: "done", agentSummary: "Found a request." });
    expect(request.agentChanges.map((x: any) => x.action)).toEqual(["set_user_quota", "resolve_request"]);
    expect((await runs(c, "?request=1")).map((r) => r.id)).toEqual([1]);
  });

  it("goes three times to the main provider, then three to the backup, then around again, until one recovers", async () => {
    const order: string[] = [];
    let mainIsBack = false;
    const main = new MockLanguageModelV4({
      doGenerate: async () => {
        order.push("main");
        if (mainIsBack) return say("Back.");
        throw new Error(`main is down for ${MAIN_KEY}`);
      },
    });
    const backup = new MockLanguageModelV4({
      doGenerate: async () => {
        order.push("backup");
        if (order.length === 6) mainIsBack = true;
        throw new Error(`backup is down for ${BACKUP_KEY}`);
      },
    });
    const c = await twoProviders(main, backup);
    await ask(c, "please");
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: expect.any(String) }));
    expect(order).toEqual(["main", "main", "main", "backup", "backup", "backup", "main"]);
    const all = (await runs(c)).reverse();
    expect(all.map((r) => [r.attempt, r.provider, r.model])).toEqual([
      ...[1, 2, 3].map((n) => [n, "openai", "main-model"]),
      ...[4, 5, 6].map((n) => [n, "anthropic", "backup-model"]),
      [7, "openai", "main-model"],
    ]);
    expect(all[3].error).toBe("backup is down for [API key]");
    expect(await status(c)).toEqual({ enabled: true, failing: null });
  });

  it("is waited after for longer and longer, and for longest after a round", async () => {
    const pauses: number[] = [];
    const c = await twoProviders(scripted(), scripted(), { pausesMs: [1000, 2000], roundPauseMs: 5000 });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await ask(c, "please");
      let before = 0;
      for (let pause = 0; pause < 6; pause++) {
        await vi.waitFor(() => expect(c.slaim.policy.status.failing?.attempts ?? 0).toBeGreaterThan(before), { interval: 0 });
        await c.slaim.policy.idle();
        const { attempts, nextAttemptAt } = c.slaim.policy.status.failing!;
        before = attempts;
        pauses.push(attempts, nextAttemptAt! - Date.now());
        vi.advanceTimersByTime(nextAttemptAt! - Date.now());
        await Promise.resolve();
      }
    } finally {
      vi.useRealTimers();
    }
    // After the third attempt the backup is tried at once, so its first failure is the fourth.
    expect(pauses).toEqual([1, 1000, 2, 2000, 4, 1000, 5, 2000, 6, 5000, 7, 1000]);
  });

  it("shows as failing until one succeeds; new settings end the pause, and new events join the next attempt", async () => {
    let key = "";
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (key === MAIN_KEY) return say("Fine.");
        throw new Error("401 wrong key");
      },
    });
    const c = testCluster({ agentModel: (p) => ((key = p.apiKey ?? ""), p.apiKey ? model : null), agentRetry: NEVER });
    expect(await status(c)).toEqual({ enabled: false, failing: null });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { apiKey: "sk-wrong-0123456789" });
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
    expect(model.doGenerateCalls).toHaveLength(1); // still pausing
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { apiKey: MAIN_KEY });
    await c.slaim.policy.idle();
    expect((await runs(c))[0]).toMatchObject({ attempt: 2, error: null, events: [{ requestId: 1 }, { requestId: 2 }] });
    expect((await status(c)).failing).toBeNull();
  });

  it("is also one that used up its steps, or whose answer was cut off", async () => {
    const c = testCluster({
      model: scripted(call(["query_state", {}]), { ...say("The pol"), finishReason: { unified: "length" as const, raw: undefined } as any }, { ...say("Hm"), finishReason: { unified: "other" as const, raw: "?" } as any }, say("Done.")),
      agentRetry: AT_ONCE,
    });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { maxSteps: 1 });
    await ask(c, "please");
    await vi.waitFor(async () => expect(await runs(c)).toHaveLength(4));
    await c.slaim.policy.idle();
    expect((await runs(c)).map((r) => r.error)).toEqual([null, "The model did not finish its answer (reason given: other).", "The model did not finish its answer (reason given: length).", "The agent was not done after 1 steps, the most a run may take."]);
  });

  it("is one whose steps could not be recorded", async () => {
    const model = scripted(call(["query_state", {}]), say("Done."));
    const c = testCluster({ model, agentRetry: NEVER });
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
      call(["query_job", { jobId: 1 }], ["set_job_priority", { jobId: 1, priority: 5, reason: "urgent" }], ["set_job_priority", { jobId: 1, priority: 500, reason: "too much" }]),
      say("Raised job 1."),
    );
    const c = testCluster({ model });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { model: "some-model" });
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
          { tool: "query_job", input: { jobId: 1 }, output: { job: { id: 1, intent: "urgent" }, tasks: [{ command: "./sim --seed 0" }] } },
          { tool: "set_job_priority", input: { priority: 5 }, output: { ok: true, before: 0 } },
          { tool: "set_job_priority", input: { priority: 500 }, error: expect.stringContaining("500") },
        ],
      },
      { step: 2, text: "Raised job 1.", toolCalls: [] },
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

  it("can be found by job, user and request, and is listed in pages", async () => {
    const c = testCluster({ model: scripted(say("a"), call(["set_job_priority", { jobId: 1, priority: 1, reason: "x" }]), say("b"), resolve(1), say("c"), say("d")) });
    const submit = async (body: Promise<unknown>) => (await body, await c.slaim.policy.idle());
    await submit(c.api("alice", "POST", "/api/jobs", job(1, { intent: "mine" }))); // 1
    await submit(c.api("admin", "POST", "/api/admin/policies", { text: "p" })); // 2: changes job 1
    await submit(ask(c, "hello", "bob")); // 3
    await submit(Promise.resolve(c.slaim.policy.emit({ type: "job_waiting_long", jobId: 1 }))); // 4: names no user
    const ids = async (query: string) => (await runs(c, query)).map((r) => r.id);
    expect(await ids("?job=1")).toEqual([4, 2, 1]);
    expect(await ids("?job=2")).toEqual([]);
    expect(await ids("?user=ALICE")).toEqual([4, 2, 1]);
    expect(await ids("?user=bob")).toEqual([3]);
    expect(await ids("?request=1")).toEqual([3]);
    const page = await c.api("bob", "GET", "/api/agent/runs?job=1&limit=1&offset=1");
    expect(page.body.map((r: any) => r.id)).toEqual([2]);
    expect(page.headers.get("x-total-count")).toBe("3");
    expect((await c.api("bob", "GET", "/api/agent/runs?job=x")).status).toBe(400);
  });

  it("contains neither provider's key nor a job's token, whoever repeats them", async () => {
    const leak = `${MAIN_KEY} and ${BACKUP_KEY}`;
    const main = scripted(
      { ...call(["set_user_quota", { user: "bob", maxCores: 4, reason: `because ${leak}` }], ["set_job_priority", { [leak]: 1 }], ["query_job", { jobId: 1 }], ["query_state", {}], ["resolve_request", { requestId: 1, status: "done", reason: leak }]) },
      new Error(`cut off: ${leak}`),
      say(`Summary with ${leak}`),
    );
    const c = await twoProviders(main, scripted());
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { model: `model-${MAIN_KEY}` }); // typed into the wrong field
    await c.api("alice", "POST", "/api/jobs", job(1));
    const { token } = c.slaim.store.getJob(1)!;
    await ask(c, `my text has ${leak}`);
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: expect.any(String) }));

    const seen = JSON.stringify([
      await runs(c),
      ...(await Promise.all([1, 2].map(async (id) => (await c.api("bob", "GET", `/api/agent/runs/${id}`)).body))),
      c.slaim.store.agentActions(0, 100),
      (await c.api("alice", "GET", "/api/requests/1")).body.resolution,
    ]);
    expect(seen).toContain("because [API key] and [API key]");
    expect(seen).toContain("Summary with [API key] and [API key]");
    expect(seen).toContain('"model":"model-[API key]"');
    for (const secret of [MAIN_KEY, BACKUP_KEY, token]) expect(seen).not.toContain(secret);
    expect(redactor(["ab", "abc", undefined, ""])({ abc: ["xabcx", 1, null] })).toEqual({ "[API key]": ["x[API key]x", 1, null] });
  });

  it("is what the model was given: neither key in a request, a policy or a job reaches a provider", async () => {
    const leak = `${MAIN_KEY} and ${BACKUP_KEY}`;
    const main = scripted(call(["query_state", {}], ["query_job", { jobId: 1 }], ["set_user_quota", { user: "bob", maxCores: 4, reason: "x" }]), new Error("down"), new Error("down"), new Error("down"));
    const backup = scripted(say("Done."));
    const c = await twoProviders(main, backup);
    const { store } = c.slaim;
    store.logAgentAction = () => {
      throw new Error(`cannot write ${leak}`);
    };
    store.addPolicy(`policy ${leak}`, "admin");
    await c.api("alice", "POST", "/api/jobs", job(1, { name: leak, tasks: [{ command: `./sim ${leak}` }] }));
    await ask(c, `request ${leak}`);
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "Done." }));

    const received = JSON.stringify([...main.doGenerateCalls, ...backup.doGenerateCalls].map((x) => x.prompt));
    for (const text of ["policy", "request", "./sim", "cannot write"]) expect(received).toContain(`${text} [API key] and [API key]`);
    for (const key of [MAIN_KEY, BACKUP_KEY]) expect(received).not.toContain(key);
    const results = main.doGenerateCalls[1]!.prompt.flatMap((m) => (m.role === "tool" ? m.content : [])).map((part: any) => part.output.value);
    const recorded = store.getAgentRun(1)!.steps[0]!.toolCalls;
    expect(recorded.map((x) => x.output ?? x.error)).toEqual(results);
    const [system, user] = backup.doGenerateCalls[0]!.prompt;
    expect((await c.api("bob", "GET", "/api/agent/runs/4")).body).toMatchObject({ instructions: system!.content, prompt: (user!.content as { text: string }[])[0]!.text });
  });

  it("has neither the key a run started with nor the one that replaced it meanwhile", async () => {
    const NEW_KEY = "sk-new-0123456789efgh";
    let c: TestCluster;
    const answers = [
      async () => {
        await c.api("admin", "PUT", `${SETTINGS}/agent`, { apiKey: NEW_KEY });
        await c.api("alice", "POST", "/api/jobs", job(1, { name: `${MAIN_KEY} then ${NEW_KEY}` }));
        return call(["query_state", {}]);
      },
      async () => say(`Saw ${MAIN_KEY} then ${NEW_KEY}`),
    ];
    const model = new MockLanguageModelV4({ doGenerate: () => answers.shift()!() });
    c = testCluster({ agentModel: (p) => (p.apiKey ? model : null), agentRetry: NEVER });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { apiKey: MAIN_KEY });
    await ask(c, "please");
    await c.slaim.policy.idle();

    const record = JSON.stringify((await c.api("bob", "GET", "/api/agent/runs/1")).body);
    expect(record).toContain("Saw [API key] then [API key]");
    expect(shown(model, 1)).toContain('"name":"[API key] then [API key]"');
    for (const text of [record, shown(model, 1)]) for (const key of [MAIN_KEY, NEW_KEY]) expect(text).not.toContain(key);
  });

  it("holds the model's reasoning where the provider returns it, without keys", async () => {
    const think = (text: string, answer: Answer) => ({ ...answer, content: [{ type: "reasoning" as const, text }, ...answer.content] }) as Answer;
    const main = scripted(think(`The quota is low. ${MAIN_KEY}`, call(["query_state", {}])), say("Done."));
    const c = await twoProviders(main, scripted());
    await ask(c, "please");
    await c.slaim.policy.idle();
    expect((await c.api("bob", "GET", "/api/agent/runs/1")).body.steps).toMatchObject([{ reasoning: "The quota is low. [API key]", text: "" }, { reasoning: null, text: "Done." }]);
  });

  it.each(["toolCalls", "requestId", "request_submitted", "set_user_quota", "maxCores"])("keeps its shape when a key is the word %s", async (key) => {
    const model = scripted(call(["set_user_quota", { user: "bob", maxCores: 4, reason: `for ${key}` }], ["resolve_request", { requestId: 1, status: "done", reason: "ok" }]), say("Done."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { apiKey: key });
    await ask(c, `about ${key}`);
    await c.slaim.policy.idle();
    const run = (await c.api("bob", "GET", "/api/agent/runs/1")).body;
    expect(run).toMatchObject({
      summary: "Done.",
      error: null,
      events: [{ type: "request_submitted", requestId: 1, user: "alice", text: "about [API key]" }],
      changes: [{ action: "set_user_quota", detail: { user: "bob", maxCores: 4 }, reason: "for [API key]" }, { action: "resolve_request" }],
      steps: [{ step: 1, inputTokens: 100, toolCalls: [{ tool: "set_user_quota" }, { tool: "resolve_request" }] }, { step: 2, text: "Done.", toolCalls: [] }],
    });
    expect(run.steps[0].toolCalls[0].input.reason).toBe("for [API key]");
    expect(await runs(c, "?request=1")).toHaveLength(1);
  });

  it("stays of a moderate size with 200 machines and 200 unfinished jobs", async () => {
    const c = testCluster({ model: scripted(call(["query_state", {}]), say("Looked.")) });
    for (let i = 0; i < 200; i++) {
      c.slaim.store.addMachine({ name: `marin-${i}`, host: `marin-${i}`, port: null, sshUser: "slaim", workDir: "slaim", labels: ["lab"], preference: 0, capCores: null, capMemoryMb: null, capGpus: null });
      c.slaim.store.updateMachine(`marin-${i}`, { os: "linux", arch: "arm64", cores: 256, memoryMb: 515_000.5, gpus: 0, load1: 12.34 });
      await c.api("alice", "POST", "/api/jobs", job(3, { name: `sweep-${i}`, hold: true }));
    }
    await ask(c, "anything");
    await c.slaim.policy.idle();
    const size = JSON.stringify((await c.api("bob", "GET", "/api/agent/runs/1")).body).length;
    const prompt = c.slaim.store.getAgentRun(1)!.prompt.length;
    console.log(`a run's record with 200 machines and 200 jobs: ${size} bytes, of them ${prompt} characters of prompt; one step is a query_state`);
    expect(size).toBeLessThan(500_000);
    expect(JSON.stringify(await runs(c)).length).toBeLessThan(1000);
  });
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
    const settings: ProviderSettings = { provider: "openai", apiKey: MAIN_KEY, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
    return agentModel(settings)!;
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
    expect(await runs(again)).toMatchObject([{ attempt: 2, error: null, events: [{ requestId: 1 }] }, { attempt: 1, error: INTERRUPTED }]);
    // A stop of the head is no failure of the provider.
    expect(again.slaim.store.agentFailures(INTERRUPTED)).toBeNull();
    expect(c.executor.task(dir("1-0"))).toBeUndefined();
    await again.slaim.stop();
  });
});
