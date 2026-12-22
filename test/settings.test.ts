import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { SshExecutor } from "../src/executor/ssh.ts";
import { agentModel, testModel } from "../src/policy/model.ts";
import { redactor } from "../src/policy/redact.ts";
import { addModel, dir, job, tempDir, testCluster, turnAgent, type TestCluster } from "./helpers.ts";

const SETTINGS = "/api/admin/settings";
const MODELS = `${SETTINGS}/agentModels`;
const KEY = "sk-test-0123456789abcd";

/** Shows the command lines it would run. */
class ShownExecutor extends SshExecutor {
  line = (host: string, port: number | null = null, newHostKey?: string) => this.argv({ host, port, user: "slaim", workDir: "slaim", newHostKey });
}

const answer = {
  content: [{ type: "text" as const, text: "OK" }],
  finishReason: { unified: "stop" as const, raw: undefined },
  usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } },
  warnings: [],
};

describe("admin settings", () => {
  it("is for admins only", async () => {
    const c = testCluster({ model: new MockLanguageModelV4() });
    await c.addMachine("m1");
    const before = c.slaim.settings.agentModels();
    const calls: [method: string, path: string, body?: unknown][] = [
      ["GET", SETTINGS],
      ["PUT", `${SETTINGS}/ssh`, { user: "other" }],
      ["PUT", `${SETTINGS}/monitor`, { pollIntervalSeconds: 1 }],
      ["PUT", `${SETTINGS}/agent`, { maxSteps: 1 }],
      ["POST", MODELS, { provider: "openai", apiKey: KEY }],
      ["PUT", MODELS, { ids: [2, 1] }],
      ["PUT", `${MODELS}/1`, { provider: "openai", model: "other" }],
      ["DELETE", `${MODELS}/1`],
      ["POST", `${MODELS}/1/test`],
      ["GET", "/api/admin/audit"],
      ["POST", "/api/admin/machines/m1/ssh", { workDir: "elsewhere" }],
    ];
    for (const [method, path, body] of calls) {
      expect((await c.api("alice", method, path, body)).status, `${method} ${path}`).toBe(403);
      expect((await c.api(null, method, path, body)).status, `${method} ${path}`).toBe(401);
    }
    // Nothing changed.
    expect(c.slaim.settings.get("ssh").user).toBe("slaim");
    expect(c.slaim.settings.get("agent").maxSteps).toBe(20);
    expect(c.slaim.settings.agentModels()).toEqual(before);
    expect(c.slaim.store.getMachine("m1")!.workDir).toBe("slaim");
    expect(c.slaim.store.listAudit(10)).toEqual([]);
  });

  it("has defaults, changes single fields and validates what is written", async () => {
    const c = testCluster({ monitor: {} });
    expect((await c.api("admin", "GET", SETTINGS)).body).toEqual({
      ssh: { user: "slaim", workDir: "slaim", extraArgs: [] },
      monitor: { pollIntervalSeconds: 10, unreachableAfterPolls: 3, longWaitMinutes: 60, reprobeMinutes: 5 },
      agent: { maxSteps: 20, wakeMinutes: 10 },
      agentModels: [],
      chatgpt: { state: "none", email: null, since: null, restsUntil: null, restReason: null, signInUrl: null },
    });
    const put = (section: string, body: unknown) => c.api("admin", "PUT", `${SETTINGS}/${section}`, body);
    expect((await put("monitor", { reprobeMinutes: 2 })).body.monitor).toEqual({ pollIntervalSeconds: 10, unreachableAfterPolls: 3, longWaitMinutes: 60, reprobeMinutes: 2 });
    expect((await put("agent", { maxSteps: 5, wakeMinutes: 2.5 })).body.agent).toEqual({ maxSteps: 5, wakeMinutes: 2.5 });
    expect((await put("agent", { maxSteps: null })).body.agent).toEqual({ maxSteps: 20, wakeMinutes: 2.5 }); // null unsets

    for (const [section, body] of [
      ["monitor", { pollIntervalSeconds: 0 }],
      ["monitor", { unreachableAfterPolls: 1.5 }],
      ["monitor", { retentionDays: 365 }], // no unknown fields
      ["ssh", { workDir: "../escape" }],
      ["ssh", { workDir: "/absolute" }],
      ["ssh", { user: "Bad User" }],
      ["ssh", { extraArgs: "-v" }],
      ["agent", { maxSteps: 0 }],
      ["agent", { wakeMinutes: 0.5 }],
      ["agent", { wakeMinutes: 1441 }],
      ["agent", { wakeMinutes: "10" }],
      ["agent", { apiKey: KEY }], // of a model, not of the agent
      ["monitor", "not an object"],
    ] as const) {
      expect((await put(section, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await put("scheduler", {})).status).toBe(404);
    expect((await put("agentBackup", {})).status).toBe(404);
    // A rejected write changes nothing.
    expect(c.slaim.settings.get("monitor").pollIntervalSeconds).toBe(10);
    expect(c.slaim.settings.get("ssh")).toEqual({ user: "slaim", workDir: "slaim", extraArgs: [] });
  });

  it("survives a restart of the head", async () => {
    const first = testCluster();
    await first.api("admin", "PUT", `${SETTINGS}/ssh`, { user: "runner", extraArgs: ["-v"] });
    await first.slaim.stop();
    const second = testCluster({ dataDir: first.dataDir });
    expect(second.slaim.settings.get("ssh")).toEqual({ user: "runner", workDir: "slaim", extraArgs: ["-v"] });
  });
});

describe("the policy agent's models", () => {
  const openai = { provider: "openai", apiKey: KEY } as const;
  const claude = { provider: "anthropic", model: "some-claude-model", apiKey: "sk-ant-0123456789wxyz" } as const;
  const plan = { provider: "chatgpt" } as const;
  const list = async (c: TestCluster) => (await c.api("admin", "GET", SETTINGS)).body.agentModels as any[];
  const ids = async (c: TestCluster) => (await list(c)).map((m) => m.id);

  it("are a list, to which one is added at the end, and of which any can be changed, moved and removed", async () => {
    const c = testCluster();
    const added = await c.api("admin", "POST", MODELS, openai);
    expect(added).toMatchObject({ status: 201, body: { agentModels: [{ id: 1, provider: "openai", apiKeyHint: "****abcd" }] } });
    await addModel(c, { ...claude, baseURL: "http://localhost:1234/v1" });
    await addModel(c, plan);
    expect(await list(c)).toEqual([
      { id: 1, provider: "openai", apiKeyHint: "****abcd" },
      { id: 2, provider: "anthropic", model: "some-claude-model", baseURL: "http://localhost:1234/v1", apiKeyHint: "****wxyz" },
      { id: 3, provider: "chatgpt", apiKeyHint: null },
    ]);

    expect((await c.api("admin", "PUT", MODELS, { ids: [3, 1, 2] })).body.agentModels.map((m: any) => m.id)).toEqual([3, 1, 2]);
    expect((await c.api("admin", "PUT", `${MODELS}/1`, { provider: "openai", model: "other" })).body.agentModels[1]).toEqual({ id: 1, provider: "openai", model: "other", apiKeyHint: "****abcd" });
    // All fields are replaced: what is not given is unset, but for the key.
    expect((await c.api("admin", "PUT", `${MODELS}/1`, { provider: "openai" })).body.agentModels[1]).toEqual({ id: 1, provider: "openai", apiKeyHint: "****abcd" });
    expect((await c.api("admin", "DELETE", `${MODELS}/3`)).body.agentModels.map((m: any) => m.id)).toEqual([1, 2]);

    await c.slaim.stop();
    expect(await ids(testCluster({ dataDir: c.dataDir }))).toEqual([1, 2]);
  });

  it("have IDs that are not used again, so that a page from before a change reaches no other model", async () => {
    const c = testCluster();
    await addModel(c, openai);
    await addModel(c, claude);
    await c.api("admin", "DELETE", `${MODELS}/2`);
    expect(await addModel(c, openai)).toBe(3);
    for (const [method, path, body] of [["PUT", "/2", claude], ["DELETE", "/2", undefined], ["POST", "/2/test", undefined], ["DELETE", "/x", undefined]] as const) {
      expect(await c.api("admin", method, `${MODELS}${path}`, body), `${method} ${path}`).toMatchObject({ status: 404, body: { error: expect.stringContaining("no such model any more") } });
    }
    for (const stale of [[1, 2], [1], [1, 3, 2], [1, 1], [3, 1, 1], []]) expect((await c.api("admin", "PUT", MODELS, { ids: stale })).status, String(stale)).toBe(409);
    expect((await c.api("admin", "PUT", MODELS, { ids: ["1", "3"] })).status).toBe(400);
    expect(await ids(c)).toEqual([1, 3]);
  });

  it("are validated, and a refused one changes nothing", async () => {
    const c = testCluster();
    await addModel(c, openai);
    await addModel(c, plan);
    const before = c.slaim.settings.agentModels();
    const refused = [
      {}, { apiKey: KEY }, { provider: "acme", apiKey: KEY },
      { provider: "openai", apiKey: "" }, { ...openai, model: "" }, { ...openai, baseURL: "not a url" }, { ...openai, maxSteps: 5 }, { ...openai, id: 7 },
      { provider: "anthropic", apiKey: KEY }, // needs a model
      { ...plan, apiKey: KEY }, { ...plan, baseURL: "https://proxy.test/v1" }, // the plan has neither
    ];
    for (const body of refused) {
      expect((await c.api("admin", "POST", MODELS, body)).status, JSON.stringify(body)).toBe(400);
      expect((await c.api("admin", "PUT", `${MODELS}/2`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await c.api("admin", "POST", MODELS, { provider: "openai" })).body.error).toContain("an API key is needed");
    expect(c.slaim.settings.agentModels()).toEqual(before);
  });

  it("lose nothing when two admins change the list at once", async () => {
    const c = testCluster();
    c.slaim.store.upsertUser("carol", true);
    await addModel(c, openai);
    await Promise.all([
      c.api("admin", "POST", MODELS, claude), c.api("carol", "POST", MODELS, plan),
      c.api("admin", "PUT", `${MODELS}/1`, { provider: "openai", model: "other" }), c.api("carol", "PUT", `${SETTINGS}/agent`, { maxSteps: 7 }),
    ]);
    expect((await list(c)).map((m) => m.model ?? m.provider).sort()).toEqual(["chatgpt", "other", "some-claude-model"]);
    expect(new Set(await ids(c)).size).toBe(3);
    expect(c.slaim.settings.get("agent").maxSteps).toBe(7);
  });

  it("are in the audit log: added, changed field by field, moved and removed, without a key", async () => {
    const c = testCluster();
    c.slaim.store.upsertUser("carol", true);
    await addModel(c, { ...openai, model: "some-model" });
    await addModel(c, plan);
    await c.api("carol", "PUT", `${MODELS}/1`, { provider: "openai", model: "other", apiKey: "sk-other-0123456789wxyz" });
    await c.api("carol", "PUT", `${MODELS}/2`, plan); // no change
    await c.api("carol", "PUT", MODELS, { ids: [2, 1] });
    await c.api("carol", "PUT", MODELS, { ids: [2, 1] }); // no change
    await c.api("admin", "DELETE", `${MODELS}/1`);
    const log = (await c.api("admin", "GET", "/api/admin/audit")).body;
    expect(log.map((e: any) => [e.user, e.key, e.oldValue, e.newValue]).reverse()).toEqual([
      ["admin", "agentModels.1", "(not set)", '{"provider":"openai","model":"some-model","apiKey":"****abcd"}'],
      ["admin", "agentModels.2", "(not set)", '{"provider":"chatgpt"}'],
      ["carol", "agentModels.1 (openai some-model).model", '"some-model"', '"other"'],
      ["carol", "agentModels.1 (openai some-model).apiKey", "****abcd", "****wxyz"],
      ["carol", "agentModels", "1 (openai other), 2 (chatgpt)", "2 (chatgpt), 1 (openai other)"],
      ["admin", "agentModels.1", '{"provider":"openai","model":"other","apiKey":"****wxyz"}', "(not set)"],
    ]);
  });

  it("turn the agent on while there is one that is set up, without a restart", async () => {
    const c = testCluster();
    const enabled = async () => (await c.api(null, "GET", "/api/info")).body.agentEnabled;
    expect(await enabled()).toBe(false);
    await addModel(c, plan); // nobody is signed in
    expect(await enabled()).toBe(false);
    await addModel(c, openai);
    expect(await enabled()).toBe(true);
    expect(c.slaim.policy.enabled).toBe(true);
    await c.api("admin", "DELETE", `${MODELS}/2`);
    expect(await enabled()).toBe(false);
  });

  it("can each be tested with one call, which is not a run", async () => {
    const good = new MockLanguageModelV4({ doGenerate: async () => answer });
    const asked: string[] = [];
    const c = testCluster({
      agentModel: (m) => (m.provider !== "anthropic" ? good : new MockLanguageModelV4({ doGenerate: async () => (asked.push(m.apiKey), Promise.reject(new Error(`no access for ${m.apiKey}, nor for ${KEY}`))) })),
    });
    await addModel(c, openai);
    await addModel(c, claude);
    const test = async (id: number) => (await c.api("admin", "POST", `${MODELS}/${id}/test`)).body;
    expect(await test(1)).toEqual({ ok: true });
    expect(good.doGenerateCalls).toHaveLength(1);
    expect(await test(2)).toEqual({ ok: false, error: "no access for [API key], nor for [API key]" });
    expect(asked).toEqual([claude.apiKey]);
    expect(c.slaim.store.listAgentRuns({ limit: 10 })).toEqual([]);
  });
});

describe("the API key of a model", () => {
  const change = (c: TestCluster, body: unknown) => c.api("admin", "PUT", `${MODELS}/1`, body);

  it("is never returned: only how it ends", async () => {
    const c = testCluster();
    const saved = await c.api("admin", "POST", MODELS, { provider: "openai", apiKey: KEY });
    expect(saved.body.agentModels).toEqual([{ id: 1, provider: "openai", apiKeyHint: "****abcd" }]);
    for (const [user, path] of [["admin", SETTINGS], ["admin", "/api/admin/audit"], ["alice", "/api/info"], ["alice", "/api/params"]] as const) {
      expect(JSON.stringify((await c.api(user, "GET", path)).body)).not.toContain(KEY);
    }
    expect(JSON.stringify(saved.body)).not.toContain(KEY);
    // The head itself has it.
    expect(c.slaim.settings.agentModels()).toEqual([{ id: 1, provider: "openai", apiKey: KEY }]);
    // A short key shows nothing of itself.
    expect((await change(c, { provider: "openai", apiKey: "shortish" })).body.agentModels[0].apiKeyHint).toBe("****");
  });

  it("must be one that can be found again in any text, else it is refused without repeating it", async () => {
    const c = testCluster();
    const add = (apiKey: string) => c.api("admin", "POST", MODELS, { provider: "openai", apiKey });
    for (const bad of ["shorter", "with a space", "sk-0123456789\n", "tab\t456789", 'double"quote', "single'quote", "back\\slash", "schlüssel-123", "del\x7f456789"]) {
      const refused = await add(bad);
      expect(refused.status, bad).toBe(400);
      expect(refused.body.error).toContain("an API key has at least 8 characters, all of them ASCII and none a space, a quote or a backslash");
      expect(refused.body.error).not.toContain(bad);
    }
    const allowed = Array.from({ length: 94 }, (_, i) => String.fromCharCode(33 + i)).filter((x) => !`"'\\`.includes(x)).join("");
    expect(JSON.stringify(allowed)).toBe(`"${allowed}"`);
    expect((await add(allowed)).status).toBe(201);
  });

  it("must be entered again when the provider or the server changes, so that it never goes to another one", async () => {
    const c = testCluster();
    await addModel(c, { provider: "openai", apiKey: KEY });
    for (const elsewhere of [{ provider: "anthropic", model: "some-claude-model" }, { provider: "openai", baseURL: "http://elsewhere.test/v1" }]) {
      expect(await change(c, elsewhere)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/an API key is needed, and again with every change of the provider or base URL/) } });
    }
    expect(c.slaim.settings.agentModels()).toEqual([{ id: 1, provider: "openai", apiKey: KEY }]);
    expect((await change(c, { provider: "openai", model: "other" })).status).toBe(200); // the same server: the key stays
    expect(c.slaim.settings.agentModels()).toEqual([{ id: 1, provider: "openai", model: "other", apiKey: KEY }]);
    expect((await change(c, { provider: "openai", baseURL: "http://elsewhere.test/v1", apiKey: "sk-else-0123456789" })).status).toBe(200);
    expect((await change(c, { provider: "openai" })).status).toBe(400); // nor does it go from there to the provider itself
    expect((await change(c, { provider: "chatgpt" })).status).toBe(200); // which takes no key: it is forgotten
    expect(JSON.stringify(c.slaim.store.getParam("agentModels"))).not.toContain("sk-");
    expect((await change(c, { provider: "openai", baseURL: "http://elsewhere.test/v1" })).status).toBe(400);
  });

  it("answers the sessions that came in while the agent was off, once it is set", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        { ...answer, content: [{ type: "tool-call" as const, toolCallId: "c", toolName: "resolve_session", input: JSON.stringify({ sessionId: 1, status: "declined", reason: "cannot do that" }) }], finishReason: { unified: "tool-calls" as const, raw: undefined } },
        answer,
      ],
    });
    const c = testCluster({ agentModel: () => model });
    await c.api("alice", "POST", "/api/sessions", { text: "while the agent was off" });
    await c.slaim.policy.idle();
    expect(model.doGenerateCalls).toHaveLength(0);
    expect((await c.api("alice", "GET", "/api/sessions/1")).body.status).toBe("open");

    await turnAgent(c, true);
    await c.slaim.policy.idle();
    expect((await c.api("alice", "GET", "/api/sessions/1")).body).toMatchObject({ status: "declined", resolution: "cannot do that" });
  });

  it("applies from the next run: a run in progress finishes, and its sessions get no second run", async () => {
    const resolve = (sessionId: number) => ({
      ...answer,
      content: [{ type: "tool-call" as const, toolCallId: "c", toolName: "resolve_session", input: JSON.stringify({ sessionId, status: "done", reason: "ok" }) }],
      finishReason: { unified: "tool-calls" as const, raw: undefined },
    });
    let release!: () => void;
    const thinking = new Promise<void>((r) => (release = r));
    const steps = [resolve(1), answer, resolve(2), answer];
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (steps.length === 4) await thinking; // the first run is held at its first step
        return steps.shift()!;
      },
    });
    const c = testCluster({ agentModel: () => model });
    await turnAgent(c, true);
    await c.api("alice", "POST", "/api/sessions", { text: "first" });
    await new Promise((r) => setTimeout(r, 10));
    expect(model.doGenerateCalls).toHaveLength(1); // the run is under way

    // Only turning the agent off would stop it.
    await change(c, { provider: "openai", apiKey: "sk-another-0123456789" });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { maxSteps: 7 });
    await c.api("alice", "POST", "/api/sessions", { text: "second" });
    release();
    await c.slaim.policy.idle();

    // The run in progress finished; one more run answered the other session.
    expect((await c.api("alice", "GET", "/api/sessions/1")).body.status).toBe("done");
    expect((await c.api("alice", "GET", "/api/sessions/2")).body.status).toBe("done");
    const runs = c.slaim.store.listAgentRuns({ limit: 10 }).reverse();
    expect(runs.map((r) => (r.events as { sessionId: number }[]).map((e) => e.sessionId))).toEqual([[1], [2]]);
    expect(runs.every((r) => r.error === null)).toBe(true);
    expect(model.doGenerateCalls).toHaveLength(4);
  });

  it("hands a queued session to the next run once, however often the agent was turned off and on meanwhile", async () => {
    const resolve = (...sessionIds: number[]) => ({
      ...answer,
      content: sessionIds.map((sessionId) => ({ type: "tool-call" as const, toolCallId: `c${sessionId}`, toolName: "resolve_session", input: JSON.stringify({ sessionId, status: "done", reason: "ok" }) })),
      finishReason: { unified: "tool-calls" as const, raw: undefined },
    });
    let release!: () => void;
    const thinking = new Promise<void>((r) => (release = r));
    const steps = [resolve(1), resolve(1, 2), answer];
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        if (steps.length === 3) await thinking;
        return steps.shift()!;
      },
    });
    const c = testCluster({ agentModel: () => model });
    await turnAgent(c, true);
    await c.api("alice", "POST", "/api/sessions", { text: "first" });
    await new Promise((r) => setTimeout(r, 10)); // the run on session 1 is held
    await c.api("alice", "POST", "/api/sessions", { text: "second" }); // queued behind it
    await turnAgent(c, false);
    await turnAgent(c, true); // both open sessions are handed over again
    release();
    await c.slaim.policy.idle();

    const runs = c.slaim.store.listAgentRuns({ limit: 10 }).reverse();
    expect(runs.map((r) => (r.events as { sessionId: number }[]).map((e) => e.sessionId))).toEqual([[1], [1, 2]]); // the first was stopped
    expect(JSON.stringify(model.doGenerateCalls[1]!.prompt).match(/"type\\":\\"session_started\\"/g)).toHaveLength(2);
    expect(runs[1]!.error).toBeNull();
  });
});

describe("where the policy agent's key can end up", () => {
  it("is taken out of a provider's error before that is returned, stored or logged", async () => {
    const logged: unknown[] = [];
    for (const method of ["error", "warn", "log"] as const) vi.spyOn(console, method).mockImplementation((...args) => void logged.push(...args));
    const failing = new MockLanguageModelV4({
      doGenerate: async () => {
        throw new Error(`Incorrect API key provided: ${KEY}. You sent "Bearer ${KEY}". ${"x".repeat(5000)}`);
      },
    });
    const c = testCluster({ agentModel: () => failing });
    await addModel(c, { provider: "openai", apiKey: KEY });

    const tested = (await c.api("admin", "POST", `${MODELS}/1/test`)).body;
    expect(tested.ok).toBe(false);
    expect(tested.error).toContain('Incorrect API key provided: [API key]. You sent "Bearer [API key]".');
    expect(tested.error.length).toBeLessThan(600); // and it is kept short

    await c.api("alice", "POST", "/api/sessions", { text: "anything" });
    await c.slaim.policy.idle();
    const [run] = c.slaim.store.listAgentRuns({ limit: 10 });
    expect(run!.error).toContain("Incorrect API key provided: [API key]");
    // Any user can read the runs.
    const seen = JSON.stringify([tested, run, (await c.api("alice", "GET", "/api/agent/runs")).body, (await c.api("alice", "GET", "/api/sessions/1")).body, logged.map(String)]);
    expect(seen).not.toContain(KEY);
  });

  it.each([["replaced", "PUT", { provider: "openai", apiKey: "sk-new-0123456789" }], ["removed", "DELETE", undefined]])("is taken out of a test's error also when it was %s during the test", async (_, method, body) => {
    let fail!: () => void;
    const hanging = new Promise<void>((r) => (fail = r));
    const model = new MockLanguageModelV4({
      doGenerate: async () => {
        await hanging;
        throw new Error(`Incorrect API key provided: ${KEY}`);
      },
    });
    const c = testCluster({ agentModel: () => model });
    await addModel(c, { provider: "openai", apiKey: KEY });
    const test = c.api("admin", "POST", `${MODELS}/1/test`);
    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    expect((await c.api("admin", method, `${MODELS}/1`, body)).status).toBe(200);
    fail();
    expect((await test).body).toEqual({ ok: false, error: "Incorrect API key provided: [API key]" });
  });

  it.each([
    ["openai", "OPENAI_BASE_URL", "https://api.openai.com/v1/"],
    ["anthropic", "ANTHROPIC_BASE_URL", "https://api.anthropic.com/v1/"],
  ] as const)("goes to %s's own endpoint unless a base URL is set, whatever the environment says", async (provider, variable, official) => {
    const urls: string[] = [];
    const fetch = async (input: RequestInfo | URL) => (urls.push(String(input)), new Response("{}", { status: 401 }));
    const redact = redactor([KEY]);
    process.env[variable] = "https://elsewhere.test/v1";
    try {
      const c = testCluster();
      const settings = { provider, model: "some-model", apiKey: KEY };
      await testModel(agentModel(settings, c.slaim.chatgpt, fetch)!, redact);
      expect(urls).toHaveLength(1);
      expect(urls[0]).toMatch(new RegExp(`^${official}`));

      // A base URL from the settings is used.
      await testModel(agentModel({ ...settings, baseURL: "https://proxy.test/v1" }, c.slaim.chatgpt, fetch)!, redact);
      expect(urls[1]).toMatch(/^https:\/\/proxy\.test\/v1\//);
    } finally {
      delete process.env[variable];
    }
  });
});

describe("settings that apply while the head runs", () => {
  it("polls at the new interval at once", async () => {
    const c = testCluster({ monitor: { pollIntervalSeconds: 3600 } });
    await c.addMachine("m1");
    let polls = 0;
    const realPoll = c.executor.poll.bind(c.executor);
    c.executor.poll = (...args) => (polls++, realPoll(...args));
    c.slaim.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(polls).toBe(1); // the first tick; the next is an hour away

    await c.api("admin", "PUT", `${SETTINGS}/monitor`, { pollIntervalSeconds: 0.01 });
    await new Promise((r) => setTimeout(r, 200));
    expect(polls).toBeGreaterThan(3);
    await c.slaim.stop();
  });

  it("uses the new number of failed polls for the next failure", async () => {
    const c = testCluster({ monitor: { unreachableAfterPolls: 5 } });
    await c.addMachine("m1");
    c.executor.workers.get("m1")!.reachable = false;
    await c.tick();
    expect(c.slaim.store.getMachine("m1")!.status).toBe("ready");
    await c.api("admin", "PUT", `${SETTINGS}/monitor`, { unreachableAfterPolls: 2 });
    await c.tick();
    expect(c.slaim.store.getMachine("m1")!.status).toBe("unreachable");
  });

  it("gives new machines the SSH defaults of the moment, and the join script its account", async () => {
    const c = testCluster();
    await c.addMachine("before");
    await c.api("admin", "PUT", `${SETTINGS}/ssh`, { user: "runner", workDir: "work/slaim" });
    await c.addMachine("after");
    await c.addMachine("own", {}, { sshUser: "special", workDir: "x" });
    const machines = (await c.api("alice", "GET", "/api/machines")).body.map((m: any) => [m.name, m.sshUser, m.workDir]);
    expect(machines).toEqual([["after", "runner", "work/slaim"], ["before", "slaim", "slaim"], ["own", "special", "x"]]);
    expect((await c.api("admin", "GET", "/api/admin/join")).body).toMatchObject({ sshUser: "runner", workDir: "work/slaim" });
    expect((await c.api(null, "GET", "/join.sh")).body).toContain("account='runner'");
  });

  it("adds the extra ssh arguments of the moment to every ssh command", () => {
    let extraArgs = ["-v"];
    const executor = new ShownExecutor({ keyPath: "/dev/null", hostKeysDir: tempDir(), extraArgs: () => extraArgs });
    expect(executor.line("m1").join(" ")).toContain(" -v -l slaim m1 sh");
    extraArgs = ["-o", "ProxyJump=gate"];
    expect(executor.line("m1").join(" ")).toContain(" -o ProxyJump=gate -l slaim m1 sh");
  });

  it("accepts only the trusted host key of an address that has one, whatever the extra arguments say", () => {
    const hostKeysDir = join(tempDir(), "a dir with 100%");
    let extraArgs: string[] = [];
    const executor = new ShownExecutor({ keyPath: "/dev/null", hostKeysDir, extraArgs: () => extraArgs });
    /** What the real ssh makes of such an option. */
    const option = (name: string, ...target: Parameters<ShownExecutor["line"]>) => {
      const [command, ...args] = executor.line(...target);
      const lines = execFileSync(command!, ["-G", "-F", "/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n");
      return lines.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1);
    };
    const usual = option("userknownhostsfile", "m1");
    expect(usual).toContain(".ssh/known_hosts");

    executor.trustHostKey({ host: "m1", port: null }, "ssh-ed25519 OLD");
    executor.trustHostKey({ host: "m1", port: 2222 }, "ssh-ed25519 OTHER");
    executor.trustHostKey({ host: "M1", port: 22 }, "ssh-ed25519 NEW");
    expect(readFileSync(join(hostKeysDir, "m1:22"), "utf8")).toBe("* ssh-ed25519 NEW\n");
    expect(statSync(hostKeysDir).mode & 0o777).toBe(0o700);
    expect(option("userknownhostsfile", "m1")).toBe(join(hostKeysDir, "m1:22"));
    expect(option("userknownhostsfile", "m1", 2222)).toBe(join(hostKeysDir, "m1:2222"));
    expect(option("hostkeyalgorithms", "m1")).toBe("ssh-ed25519");
    expect(option("controlmaster", "m1")).toBe("auto");
    expect(option("userknownhostsfile", "m2")).toBe(usual);
    expect(option("hostkeyalgorithms", "m2")).toContain(",");

    expect(option("stricthostkeychecking", "m1")).toBe("true");
    expect(option("updatehostkeys", "m1")).toBe("false");
    expect(option("verifyhostkeydns", "m1")).toBe("false");
    expect(option("stricthostkeychecking", "m2")).toBe("accept-new");
    expect(option("globalknownhostsfile", "m1")).toBe("/dev/null");

    // While a new key is checked, over a connection of its own.
    expect(option("userknownhostsfile", "m1", null, join(hostKeysDir, "m1:2222"))).toBe(join(hostKeysDir, "m1:2222"));
    expect(option("controlpath", "m1", null, join(hostKeysDir, "m1:2222")) ?? "none").toBe("none");

    const names = ["userknownhostsfile", "stricthostkeychecking", "hostkeyalgorithms", "globalknownhostsfile", "updatehostkeys", "verifyhostkeydns", "controlpath"];
    const options = (...target: Parameters<ShownExecutor["line"]>) => names.map((name) => option(name, ...target));
    const pinned = options("m1");
    const checked = options("m1", null, join(hostKeysDir, "m1:22"));
    extraArgs = [
      "UserKnownHostsFile=/dev/null", "StrictHostKeyChecking=no", "HostKeyAlgorithms=ecdsa-sha2-nistp256", "GlobalKnownHostsFile=/x",
      "UpdateHostKeys=yes", "VerifyHostKeyDNS=yes", "ControlPath=/x",
    ].flatMap((o) => ["-o", o]);
    extraArgs.push("-S", "/x"); // wins over any ControlPath
    expect(options("m1")).toEqual(pinned);
    expect(options("m1", null, join(hostKeysDir, "m1:22"))).toEqual(checked);
    expect(option("userknownhostsfile", "m2")).toBe("/dev/null");
    expect(option("controlpath", "m2")).toBe("/x");
  });

  it("fails rather than trust any host key when the one on record cannot be read", () => {
    const hostKeysDir = tempDir();
    mkdirSync(join(hostKeysDir, "m1:22"));
    const executor = new ShownExecutor({ keyPath: "/dev/null", hostKeysDir });
    expect(() => executor.line("m1")).toThrow(/EISDIR/);
  });

  it("shares a connection only among commands with the same host key on record, and closes them all at the end", async () => {
    const log = join(tempDir(), "log");
    /** Notes the control path and the command of each ssh, and runs none. */
    class LoggedExecutor extends SshExecutor {
      protected override argv(...args: Parameters<SshExecutor["argv"]>): string[] {
        const line = super.argv(...args);
        const path = line.includes("-S") ? line[line.lastIndexOf("-S") + 1] : line.find((a) => a.startsWith("ControlPath="))!.slice("ControlPath=".length);
        return ["sh", "-c", 'echo "$0" >> "$1"', `${line.includes("-O") ? "close" : "run"} ${path}`, log];
      }
    }
    const executor = new LoggedExecutor({ keyPath: "/dev/null", hostKeysDir: tempDir() });
    const target = { host: "m1", port: null, user: "slaim", workDir: "slaim" };
    const probe = (hostKey?: string) => executor.probe(target, hostKey).catch(() => {}); // there is no answer
    await probe();
    for (const key of ["ssh-ed25519 A", "ssh-ed25519 B", "ssh-ed25519 A"]) {
      executor.trustHostKey(target, key);
      await probe();
    }
    await probe("ssh-ed25519 C");
    const ran = readFileSync(log, "utf8").trim().split("\n").map((l) => l.replace("run ", ""));
    expect(ran).toHaveLength(5);
    expect(ran[3]).toBe(ran[1]);
    expect(ran[4]).toBe("none");
    const shared = [...new Set(ran.slice(0, 4))];
    expect(shared).toHaveLength(3);
    // %C becomes 40 characters, and ssh adds 17 while it opens a connection; macOS allows 103.
    for (const path of shared) expect(path.replace("%C", "C".repeat(40)).length + 17).toBeLessThan(104);

    writeFileSync(log, "");
    await executor.close();
    expect(readFileSync(log, "utf8").trim().split("\n").sort()).toEqual(shared.map((p) => `close ${p}`).sort());
  });
});

describe("a machine's SSH settings", () => {
  it("change only while nothing runs there, and the machine is probed anew", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    const edit = (body: unknown) => c.api("admin", "POST", "/api/admin/machines/m1/ssh", body);

    const refused = await edit({ sshUser: "runner", workDir: "elsewhere" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/m1 still has 1 tasks running or waiting to be killed\. Drain it/);
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ sshUser: "slaim", workDir: "slaim", status: "ready" });

    // Cancelled, but not yet killed on the worker: still not idle.
    await c.api("admin", "POST", "/api/admin/machines/m1/drain", {});
    c.executor.workers.get("m1")!.reachable = false;
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await c.tick();
    expect(c.slaim.store.pendingKills("m1")).toEqual([dir("1-0")]);
    expect((await edit({ workDir: "elsewhere" })).status).toBe(409);
    c.executor.workers.get("m1")!.reachable = true;
    await c.tick();

    expect((await edit({ workDir: "../escape" })).status).toBe(400);
    expect((await edit({ host: "other" })).status).toBe(400);
    expect((await c.api("admin", "POST", "/api/admin/machines/nope/ssh", {})).status).toBe(404);

    const saved = await edit({ sshUser: "runner", workDir: "elsewhere" });
    expect(saved).toMatchObject({ status: 200, body: { name: "m1", sshUser: "runner", workDir: "elsewhere", status: "ready", draining: true } });

    // Tasks go where the machine's settings say.
    const targets: unknown[] = [];
    const realStart = c.executor.startTask.bind(c.executor);
    c.executor.startTask = (target, ...rest) => (targets.push(target), realStart(target, ...rest));
    await c.api("admin", "POST", "/api/admin/machines/m1/drain", { draining: false });
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(2, "m1");
    await c.slaim.dispatcher.settled();
    expect(targets).toEqual([{ host: "m1", port: null, user: "runner", workDir: "elsewhere" }]);
  });

  it("are changed one request at a time: overlapping edits of two fields both hold", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const edit = (body: unknown) => c.api("admin", "POST", "/api/admin/machines/m1/ssh", body);
    const [first, second] = await Promise.all([edit({ sshUser: "runner" }), edit({ workDir: "elsewhere" })]);
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ sshUser: "runner", workDir: "elsewhere", status: "ready" });
    expect(c.slaim.store.listAudit(10).map((e) => [e.key, e.oldValue, e.newValue])).toEqual([
      ["machines.m1.workDir", '"slaim"', '"elsewhere"'],
      ["machines.m1.sshUser", '"slaim"', '"runner"'],
    ]);
  });

  it("make late answers to probes and polls of the old account worthless", async () => {
    const c = testCluster({ monitor: { unreachableAfterPolls: 1 } });
    await c.addMachine("m1");
    const users: string[] = [];
    let answerOld!: () => void;
    const held = new Promise<void>((resolve) => (answerOld = resolve));
    const realProbe = c.executor.probe.bind(c.executor);
    const realPoll = c.executor.poll.bind(c.executor);
    // The old account answers late; the new one does not exist on the machine.
    c.executor.probe = async (target) => {
      users.push(`probe ${target.user}`);
      if (target.user !== "slaim") throw new Error("Permission denied");
      await held;
      return realProbe(target);
    };
    c.executor.poll = async (target, ...rest) => {
      users.push(`poll ${target.user}`);
      await held;
      return realPoll(target, ...rest);
    };

    const oldProbe = c.api("admin", "POST", "/api/admin/machines/m1/probe");
    const oldPoll = c.slaim.monitor.requestTick();
    await new Promise((r) => setTimeout(r, 10));
    const edited = await c.api("admin", "POST", "/api/admin/machines/m1/ssh", { sshUser: "nobody" });
    expect(edited.body).toMatchObject({ sshUser: "nobody", status: "unprobed", error: "Permission denied" });
    expect(users).toEqual(["probe slaim", "poll slaim", "probe nobody"]);
    const afterEdit = c.slaim.store.getMachine("m1");

    answerOld();
    expect((await oldProbe).status).toBe(409); // "ready" for the old account is not said of the new one
    await oldPoll;
    expect(c.slaim.store.getMachine("m1")).toEqual(afterEdit);
  });

  it("make a late answer worthless also when the old values have been set again", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    let answerOld!: () => void;
    const held = new Promise<void>((resolve) => (answerOld = resolve));
    const realProbe = c.executor.probe.bind(c.executor);
    let probes = 0;
    // Only the first probe, of the first account, gets an answer, and late; the machine is down after it.
    c.executor.probe = async (target) => {
      if (probes++ > 0) throw new Error("connection refused");
      await held;
      return realProbe(target);
    };
    const edit = (sshUser: string) => c.api("admin", "POST", "/api/admin/machines/m1/ssh", { sshUser });
    const oldProbe = c.api("admin", "POST", "/api/admin/machines/m1/probe");
    await new Promise((r) => setTimeout(r, 10));
    expect((await edit("other")).body.status).toBe("unprobed");
    expect((await edit("slaim")).body).toMatchObject({ sshUser: "slaim", status: "unprobed", error: "connection refused" });

    answerOld();
    expect((await oldProbe).status).toBe(409);
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ sshUser: "slaim", status: "unprobed", error: "connection refused" });
  });

  it("make a late failure of a poll of the old account count for nothing", async () => {
    const c = testCluster({ monitor: { unreachableAfterPolls: 1 } });
    await c.addMachine("m1");
    let failOld!: () => void;
    const held = new Promise<void>((resolve) => (failOld = resolve));
    const realPoll = c.executor.poll.bind(c.executor);
    c.executor.poll = async (target, ...rest) => {
      if (target.user !== "slaim") return realPoll(target, ...rest);
      await held;
      throw new Error("connection lost");
    };
    const oldPoll = c.slaim.monitor.requestTick();
    await new Promise((r) => setTimeout(r, 10));
    await c.api("admin", "POST", "/api/admin/machines/m1/ssh", { sshUser: "runner" });
    failOld();
    await oldPoll;
    expect(c.slaim.store.getMachine("m1")).toMatchObject({ sshUser: "runner", status: "ready", error: null });
  });

  it("leave the machine out of use if the probe with the new values fails", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    c.executor.workers.get("m1")!.reachable = false;
    const saved = await c.api("admin", "POST", "/api/admin/machines/m1/ssh", { sshUser: "nobody" });
    expect(saved.body).toMatchObject({ sshUser: "nobody", status: "unprobed", error: "cannot reach m1" });
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body).toMatchObject({ state: "pending", machine: "m1" });
  });
});

describe("audit log", () => {
  it("records who changed which setting, from what to what, newest first", async () => {
    const c = testCluster({ monitor: {} });
    await c.addMachine("m1");
    c.slaim.store.upsertUser("carol", true);
    await c.api("admin", "PUT", `${SETTINGS}/monitor`, { pollIntervalSeconds: 30, reprobeMinutes: 5 }); // the second is no change
    await c.api("carol", "PUT", `${SETTINGS}/ssh`, { extraArgs: ["-o", "LogLevel=ERROR"] });
    await c.api("admin", "PUT", `${SETTINGS}/agent`, { maxSteps: 7 });
    await c.api("admin", "PUT", "/api/admin/params", { memoryMargin: 1.5 });
    await c.api("carol", "POST", "/api/admin/machines/m1/ssh", { workDir: "elsewhere" });
    await c.api("admin", "PUT", `${SETTINGS}/monitor`, { pollIntervalSeconds: -1 }); // refused: not logged

    const log = (await c.api("admin", "GET", "/api/admin/audit")).body;
    expect(log.map((e: any) => [e.user, e.key, e.oldValue, e.newValue])).toEqual([
      ["carol", "machines.m1.workDir", '"slaim"', '"elsewhere"'],
      ["admin", "scheduler.memoryMargin", "1.2", "1.5"],
      ["admin", "agent.maxSteps", "20", "7"],
      ["carol", "ssh.extraArgs", "[]", '["-o","LogLevel=ERROR"]'],
      ["admin", "monitor.pollIntervalSeconds", "10", "30"],
    ]);
    expect(log.every((e: any) => Math.abs(e.at - Date.now()) < 60_000)).toBe(true);
    expect((await c.api("admin", "GET", "/api/admin/audit?limit=2")).body).toHaveLength(2);
  });

  it("logs each of two overlapping changes of scheduler parameters once", async () => {
    const c = testCluster();
    const put = (body: unknown) => c.api("admin", "PUT", "/api/admin/params", body);
    await Promise.all([put({ memoryMargin: 1.5 }), put({ slowStartTasks: 7 })]);
    expect(c.slaim.store.getParams()).toMatchObject({ memoryMargin: 1.5, slowStartTasks: 7 });
    expect(c.slaim.store.listAudit(10).map((e) => [e.key, e.oldValue, e.newValue]).sort()).toEqual([
      ["scheduler.memoryMargin", "1.2", "1.5"],
      ["scheduler.slowStartTasks", expect.any(String), "7"],
    ]);
  });
});
