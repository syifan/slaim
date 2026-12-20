import { once } from "node:events";
import { serve } from "@hono/node-server";
import type { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_MESSAGES } from "../src/api.ts";
import { job, testCluster, type TestCluster } from "./helpers.ts";
import { call, release, say, scripted, type Answer } from "./model.ts";

/** What users and the policy agent say to each other, the notes on machines, and pausing them. */

const at = (time: string) => vi.setSystemTime(new Date(time));
// Only the date is faked: it stands still unless a test sets it.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

/** No second attempt within a test; `settingsChanged` ends the pause. */
const NEVER = { pausesMs: [1e9, 1e9], roundPauseMs: 1e9 };
type Call = [tool: string, input: unknown];

const settle = async (c: TestCluster) => (await c.slaim.policy.idle(), await c.slaim.dispatcher.settled());
/** Posts as a user on the website and waits for what the agent makes of it. */
const post = async (c: TestCluster, path: string, body: unknown, user = "alice") => {
  const res = await c.api(user, "POST", path, body);
  await settle(c);
  return res;
};
const submit = (c: TestCluster, body: unknown = job(1), user = "alice") => post(c, "/api/jobs", body, user);
const ask = (c: TestCluster, text: string, user = "alice") => post(c, "/api/requests", { text }, user);
const write = (c: TestCluster, to: string, text: string, user = "alice") => post(c, `/api/${to}/messages`, { text }, user);
const get = async (c: TestCluster, path: string) => (await c.api("bob", "GET", path)).body;
const texts = async (c: TestCluster, query: string) => (await get(c, `/api/messages?${query}`)).map((m: any) => m.text);
const places = (c: TestCluster, jobId = 1) => c.slaim.store.listTasks({ jobId, limit: 100 }).map((t) => (t.state === "running" ? t.machine : t.state));
const run = (c: TestCluster, n: number) => c.slaim.store.getAgentRun(n)!;
/** The outputs of the tool calls in the first step of a run. */
const outputs = (c: TestCluster, n: number) => run(c, n).steps[0]!.toolCalls.map((x) => x.output as any);
const state = (c: TestCluster, n: number) => JSON.parse(run(c, n).prompt.split("## Cluster state\n")[1]!);
const question = (to: { jobId: number } | { requestId: number }, text = "Which one?"): Call => ["send_message", { ...to, text, question: true }];
const note = (to: { jobId: number } | { requestId: number }, text: string): Call => ["send_message", { ...to, text, question: false }];
const resolve = (requestId: number, status: string, reason: string, more = {}): Call => ["resolve_request", { requestId, status, reason, ...more }];

/** An API token of the user's and calls with it. */
async function withToken(c: TestCluster, user = "alice", name = "my agent") {
  const { token } = (await c.api(user, "POST", "/api/tokens", { name })).body;
  return (method: string, path: string, body?: unknown) => c.api(null, method, path, body, { authorization: `Bearer ${token}` });
}

describe("messages", () => {
  it("are written by a job's or request's owner and admins, and read by everybody, with who wrote them and how", async () => {
    const c = testCluster();
    const agent = await withToken(c);
    await submit(c, job(1, { intent: "soon" }));
    await ask(c, "keep off m1");
    const sent = await agent("POST", "/api/jobs/1/messages", { text: "or tomorrow" });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ id: 1, jobId: 1, requestId: null, author: "alice", token: "my agent", text: "or tomorrow", question: false, runId: null });
    expect((await write(c, "requests/1", "at night only")).body).toMatchObject({ id: 2, jobId: null, requestId: 1, author: "alice", token: null });
    expect((await write(c, "jobs/1", "fine", "admin")).body).toMatchObject({ author: "admin" });
    for (const to of ["jobs/1", "requests/1"]) {
      expect((await write(c, to, "me too", "bob")).status).toBe(403);
      for (const text of ["", "x".repeat(4001)]) expect((await write(c, to, text)).status).toBe(400);
    }
    for (const to of ["jobs/9", "requests/9"]) expect((await write(c, to, "hello")).status).toBe(404);
    expect(await texts(c, "job=1")).toEqual(["or tomorrow", "fine"]); // the intent is not copied
    expect(await get(c, "/api/jobs/1")).toMatchObject({ intent: "soon", messages: 2, awaitingReply: false });
    expect(await get(c, "/api/requests/1")).toMatchObject({ text: "keep off m1", messages: 1, awaitingReply: false });
  });

  it("can be listed by job, request and user, from one on, oldest first", async () => {
    const c = testCluster();
    await submit(c);
    await ask(c, "x", "bob");
    await write(c, "jobs/1", "one");
    await write(c, "requests/1", "two", "bob");
    await write(c, "requests/1", "three", "admin");
    expect(await texts(c, "")).toEqual(["one", "two", "three"]);
    expect(await texts(c, "limit=2")).toEqual(["one", "two"]);
    expect(await texts(c, "after=1")).toEqual(["two", "three"]);
    expect(await texts(c, "request=1&after=2")).toEqual(["three"]);
    expect(await texts(c, "user=BOB")).toEqual(["two", "three"]); // in bob's conversations, whoever wrote
    expect(await texts(c, "user=admin")).toEqual([]);
    for (const bad of ["wait=61", "wait=-1", "after=x", "job=x"]) expect((await c.api("bob", "GET", `/api/messages?${bad}`)).status).toBe(400);
  });

  it("are refused about a finished job or a request that is over", async () => {
    const c = testCluster();
    await submit(c);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    const refused = await write(c, "jobs/1", "again please");
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("submit a request")]);
    await ask(c, "x");
    await c.api("alice", "POST", "/api/requests/1/withdraw");
    expect((await write(c, "requests/1", "after all")).status).toBe(409);
    c.slaim.store.addRequest("alice", "y");
    c.slaim.store.resolveRequest(2, "lasting", "ok", 1);
    c.slaim.store.endRequest(2, "ended", "over");
    expect((await write(c, "requests/2", "after all")).status).toBe(409);
    expect(await texts(c, "")).toEqual([]);
  });

  it("are recorded together with their event, or neither is", async () => {
    const c = testCluster({ model: scripted(call(resolve(1, "done", "Done.")), say("Done.")) });
    await ask(c, "x");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    c.slaim.store.addAgentEvent = () => {
      throw new Error("database is full");
    };
    expect((await write(c, "requests/1", "and more")).status).toBe(500);
    logged.mockRestore();
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "done", messages: 1 }); // the answer only
  });

  it("sent with tokens end after a while, until someone writes on the website", async () => {
    const c = testCluster();
    const [agent, other] = [await withToken(c), await withToken(c, "admin", "ops")];
    await submit(c);
    await ask(c, "x");
    for (let i = 0; i < TOKEN_MESSAGES; i++) expect((await (i % 2 ? agent : other)("POST", "/api/jobs/1/messages", { text: `${i}` })).status).toBe(201);
    const refused = await agent("POST", "/api/jobs/1/messages", { text: "more" });
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("http://head.test/jobs/1")]);
    // What slaim's agent writes does not count as a person.
    c.slaim.store.addMessage({ jobId: 1 }, { text: "hello" });
    expect((await agent("POST", "/api/jobs/1/messages", { text: "more" })).status).toBe(409);
    expect((await agent("POST", "/api/requests/1/messages", { text: "elsewhere" })).status).toBe(201);
    expect((await write(c, "jobs/1", "go on")).status).toBe(201);
    expect((await agent("POST", "/api/jobs/1/messages", { text: "more" })).status).toBe(201);
  });
});

describe("waiting for messages", () => {
  it("ends as soon as one comes, or with an empty list when the time is up", async () => {
    const c = testCluster();
    await submit(c);
    await write(c, "jobs/1", "one");
    expect(await texts(c, "job=1&wait=60")).toEqual(["one"]); // there already
    const waiting = texts(c, "job=1&after=1&wait=60");
    await write(c, "jobs/1", "two");
    expect(await waiting).toEqual(["two"]);
    expect(await texts(c, "job=1&after=2&wait=0.05")).toEqual([]);
  });

  it("stops when the client goes away, and does not hold up the head's shutdown", async () => {
    const c = testCluster();
    const { token } = (await c.api("alice", "POST", "/api/tokens", { name: "t" })).body;
    const server = serve({ fetch: c.slaim.app.fetch, port: 0 });
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/messages?wait=60&user=`;
    const headers = { authorization: `Bearer ${token}` };
    const list = vi.spyOn(c.slaim.store, "listMessages");
    const looks = (user: string) => list.mock.calls.filter(([filter]) => filter.user === user).length;

    const client = new AbortController();
    const left = fetch(`${url}alice`, { headers, signal: client.signal }).catch((e) => e.name);
    await vi.waitFor(() => expect(looks("alice")).toBe(1));
    client.abort();
    expect(await left).toBe("AbortError");
    const waiting = fetch(`${url}bob`, { headers });
    await vi.waitFor(() => expect(looks("bob")).toBe(2), { timeout: 10_000 });
    expect(looks("alice")).toBe(1); // it began to wait earlier, and would have looked again before

    c.slaim.closing();
    const closed = new Promise((r) => server.close(r));
    expect(await (await waiting).json()).toEqual([]);
    const from = performance.now();
    await closed;
    expect(performance.now() - from).toBeLessThan(2000);
    await c.slaim.stop();
  });
});

describe("the agent and a conversation", () => {
  it("sees what is said about requests and, in a run about a job, about that job; the latest only, if it is long", async () => {
    const c = testCluster({ model: scripted(release(1), say("Ok."), say("Seen."), say("Seen."), call(["query_job", { jobId: 1 }]), say("Seen.")) });
    await submit(c, job(1, { intent: "soon" }));
    await ask(c, "keep off m1");
    for (let i = 1; i <= 24; i++) c.slaim.store.addMessage({ requestId: 1 }, { author: "alice", text: `part ${i}` });
    at("2027-03-01T06:00:00Z");
    await write(c, "jobs/1", "or tomorrow", "admin"); // 25
    expect(run(c, 3).events).toEqual([{ type: "message_posted", messageId: 25, user: "alice", jobId: 1 }]); // without the text
    expect(state(c, 3).activeJobs[0]).toMatchObject({
      intent: "soon", messages: 1, awaitingReply: false, conversation: [{ id: 25, from: "admin", at: "2027-03-01T06:00:00.000Z", text: "or tomorrow" }],
    });
    const [request] = state(c, 3).openRequests;
    expect(request).toMatchObject({ text: "keep off m1", awaitingReply: false, earlierMessagesNotShown: 4 });
    expect(request.conversation.map((m: any) => m.text)).toEqual(Array.from({ length: 20 }, (_, i) => `part ${i + 5}`));
    await post(c, "/api/admin/policies", { text: "p" }, "admin"); // not about the job: only how much there is
    expect(state(c, 4).activeJobs[0]).toMatchObject({ messages: 1 });
    expect(state(c, 4).activeJobs[0]).not.toHaveProperty("conversation");
    expect(outputs(c, 4)[0].conversation).toMatchObject([{ text: "or tomorrow" }]);
  });

  it("asks, and waits for the reply: it can neither ask again nor cancel before that", async () => {
    const c = testCluster({
      model: scripted(
        call(["release_jobs", { jobIds: [1], reason: "x" }], question({ jobId: 1 })), say("Asked."),
        call(question({ jobId: 1 }), note({ jobId: 1 }, "by the way"), ["cancel_job", { jobId: 1, because: { policyId: 1 }, reason: "policy 1" }]), say("Waiting."),
        call(["cancel_job", { jobId: 1, because: { messageId: 1 }, reason: "x" }], ["cancel_job", { jobId: 1, because: { messageId: 2 }, reason: "message 2" }], question({ jobId: 1 }), note({ jobId: 1 }, "Cancelled.")), say("Cancelled."),
      ),
    });
    await submit(c);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ messages: 1, awaitingReply: true });
    expect(await get(c, "/api/messages")).toMatchObject([{ author: null, token: null, question: true, runId: 1, text: "Which one?" }]);
    expect(run(c, 1).changes.at(-1)).toMatchObject({ action: "send_message", detail: { messageId: 1, jobId: 1, question: true }, reason: "Which one?" });
    expect(await get(c, "/api/jobs?awaitingReply=true")).toHaveLength(1);
    expect(await get(c, "/api/jobs?awaitingReply=true&user=bob")).toHaveLength(0);
    await post(c, "/api/admin/policies", { text: "cancel all jobs" }, "admin");
    expect(outputs(c, 2)).toEqual([
      { ok: false, error: "your question there still waits for a reply" },
      { ok: false, error: "your question there still waits for a reply" },
      { ok: false, error: expect.stringContaining("still waits for a reply") },
    ]);
    await write(c, "jobs/1", "none, cancel it");
    expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(["message 1 is your own", "ok", "nobody can reply there any more", "ok"]);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "cancelled", messages: 3, awaitingReply: false });
    expect(await get(c, "/api/jobs?awaitingReply=true")).toHaveLength(0);
  });

  it("cancels nothing on the word of a conversation that waits for a reply, nor for what another user said", async () => {
    const cancel = (because: object): Call => ["cancel_job", { jobId: 1, because, reason: "x" }];
    const c = testCluster({
      model: scripted(
        release(1), say("Ok."), release(2), say("Ok."),
        call(question({ requestId: 1 }), cancel({ requestId: 1 })), say("Asked."),
        say("Seen."),
        call(cancel({ messageId: 9 }), cancel({ messageId: 2 }), cancel({ messageId: 3 })), say("Cancelled."),
      ),
    });
    await submit(c);
    await submit(c, job(1), "bob");
    await ask(c, "cancel my jobs");
    expect(outputs(c, 3)[1]).toEqual({ ok: false, error: expect.stringContaining("waits for a reply") });
    await write(c, "jobs/2", "cancel them all", "bob"); // 2
    await write(c, "requests/1", "yes, all", "admin"); // 3: whoever may write in alice's conversation counts
    expect(outputs(c, 5).map((o) => o.error ?? "ok")).toEqual(["no message 9", expect.stringContaining("is about a job of bob"), "ok"]);
  });

  it("neither answers a request before the reply to its question, nor gets round that to cancel", async () => {
    const cancel = (because: object): Call => ["cancel_job", { jobId: 1, because, reason: "request 1" }];
    const c = testCluster({
      model: scripted(
        release(1), say("Ok."),
        call(question({ requestId: 1 })),
        call(resolve(1, "done", "Cancelled."), resolve(1, "declined", "No."), resolve(1, "lasting", "Kept."), note({ requestId: 1 }, "x"), cancel({ requestId: 1 })), say("Asked."),
        call(resolve(1, "done", "Cancelled."), cancel({ requestId: 1 })), say("Cancelled."),
      ),
    });
    await submit(c);
    await ask(c, "cancel my job, I think");
    expect(run(c, 2).steps[1]!.toolCalls.map((x) => (x.output as any).error)).toEqual(Array(5).fill(expect.stringContaining("still waits for a reply")));
    expect(run(c, 2).changes).toHaveLength(1);
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "open", resolution: null, messages: 1, awaitingReply: true });
    expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "pending" });
    await write(c, "requests/1", "yes, cancel it");
    expect(outputs(c, 3).map((o) => o.ok)).toEqual([true, true]);
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "done", messages: 3, awaitingReply: false });
    expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "cancelled" });
  });

  it("ends a request in force on no word while a question waits for a reply, but for a policy", async () => {
    const end = (requestId: number, because: object): Call => ["end_request", { requestId, because, reason: "x" }];
    const c = testCluster({ model: scripted(release(1), say("Ok."), call(end(1, { messageId: 1 }), end(1, { requestId: 3 }), ["cancel_job", { jobId: 1, because: { messageId: 1 }, reason: "x" }], end(2, { policyId: 1 })), say("Ended.")) });
    await submit(c);
    const { store } = c.slaim;
    for (const id of [1, 2]) {
      store.addRequest("alice", "keep off m1");
      store.resolveRequest(id, "lasting", "Kept.", 1);
      const { id: messageId } = store.addMessage({ requestId: id }, { author: "alice", text: "perhaps no longer" });
      store.addAgentEvent({ type: "message_posted", messageId, user: "alice", requestId: id });
      store.addMessage({ requestId: id }, { text: "Shall I end it?", question: true, runId: 1 });
    }
    store.addRequest("alice", "forget request 1");
    await post(c, "/api/admin/policies", { text: "no requests" }, "admin");
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual(["your question there still waits for a reply", "your question there still waits for a reply", "your question there still waits for a reply", "ok"]);
  });

  describe("a message that comes during a run", () => {
    const NEWER = expect.stringContaining("that this run was not given");
    const cancel = (because: object, jobId = 1): Call => ["cancel_job", { jobId, because, reason: "x" }];
    /** Gives the answers in turn; a function is called first, while the model thinks. */
    const interrupted = (...answers: (Answer | (() => Promise<Answer>))[]) => {
      const model = scripted();
      model.doGenerate = async () => {
        const next = answers.shift()!;
        return typeof next === "function" ? next() : next;
      };
      return model;
    };

    it.each<[string, object, Call[]]>([
      ["the job's intent", { intent: true }, []],
      ["the job's intent, after a question to which it is the reply", { intent: true }, [question({ jobId: 1 })]],
      ["a policy", { policyId: 1 }, []],
    ])("keeps that run from cancelling the job on %s; the next run may", async (_, because, before) => {
      const c: TestCluster = testCluster({
        model: interrupted(
          call(["release_jobs", { jobIds: [1], reason: "x" }], ...before),
          async () => ((await c.api("alice", "POST", "/api/jobs/1/messages", { text: "keep the job" })), call(cancel(because), cancel({ messageId: before.length + 1 }), ["set_job_priority", { jobId: 1, priority: 3, reason: "x" }])),
          say("Left to the next run."),
          call(cancel(because)), say("Cancelled."),
        ),
      });
      c.slaim.store.addPolicy("cancel what is old", "admin");
      await submit(c, job(1, { intent: "cancel it if m1 is busy" }));
      expect(run(c, 1).steps[1]!.toolCalls.map((x) => x.output)).toMatchObject([{ ok: false, error: NEWER }, { ok: false, error: NEWER }, { ok: true }]);
      expect(run(c, 2).events).toMatchObject([{ type: "message_posted", messageId: before.length + 1 }]);
      expect(state(c, 2).activeJobs[0].conversation.at(-1)).toMatchObject({ text: "keep the job" });
      expect(outputs(c, 2)).toMatchObject([{ ok: true }]);
    });

    it("keeps that run from cancelling on the word of a request or message in that conversation", async () => {
      const c: TestCluster = testCluster({
        model: interrupted(
          release(1), say("Ok."), say("Seen."), say("Seen."),
          async () => ((await c.api("alice", "POST", "/api/requests/1/messages", { text: "no, keep them" })), call(cancel({ requestId: 1 }), cancel({ messageId: 1 }))), say("Left."),
          call(cancel({ requestId: 1 })), say("Cancelled."),
        ),
      });
      await submit(c);
      await ask(c, "cancel my jobs");
      await write(c, "requests/1", "all of them"); // 1
      await post(c, "/api/admin/policies", { text: "p" }, "admin");
      expect(outputs(c, 4).map((o) => o.error)).toEqual([NEWER, NEWER]);
      expect(outputs(c, 5)).toMatchObject([{ ok: true }]);
    });

    it("keeps that run from ending the request, whatever the ground", async () => {
      const end = (because: object): Call => ["end_request", { requestId: 1, because, reason: "x" }];
      const c: TestCluster = testCluster({
        model: interrupted(
          call(resolve(1, "lasting", "Kept.")), say("Kept."), say("Seen."), // 1
          async () => ((await c.api("alice", "POST", "/api/requests/1/messages", { text: "after all, keep it" })), call(end({ messageId: 2 }), end({ requestId: 2 }), end({ policyId: 1 }))), say("Left."),
          call(end({ policyId: 1 })), say("Ended."), say("Undone."),
        ),
      });
      await ask(c, "keep off m1");
      await write(c, "requests/1", "no longer"); // 2
      c.slaim.store.addRequest("alice", "forget request 1");
      await post(c, "/api/admin/policies", { text: "p" }, "admin");
      expect(outputs(c, 3).map((o) => o.error)).toEqual([NEWER, NEWER, NEWER]);
      expect(outputs(c, 4)).toMatchObject([{ ok: true }]);
    });

    it("cannot be hidden by a question of the same run, which is refused there too", async () => {
      const end = (because: object): Call => ["end_request", { requestId: 1, because, reason: "x" }];
      const c: TestCluster = testCluster({
        model: interrupted(
          release(1), say("Ok."), call(resolve(1, "lasting", "Kept.")), say("Kept."), // 1
          async () => {
            await c.api("alice", "POST", "/api/requests/1/messages", { text: "keep it, whatever comes" }); // 2
            await c.api("alice", "POST", "/api/jobs/1/messages", { text: "keep the job" }); // 3
            return call(end({ policyId: 1 }), question({ requestId: 1 }), end({ policyId: 1 }), end({ messageId: 2 }), question({ jobId: 1 }), cancel({ policyId: 1 }), cancel({ intent: true }), cancel({ messageId: 3 }));
          },
          call(end({ policyId: 1 })), say("Left."),
          call(end({ messageId: 2 }), end({ policyId: 1 }), cancel({ policyId: 1 })), say("Ended."), say("Undone."),
        ),
      });
      await submit(c, job(1, { intent: "cancel it if m1 is busy" }));
      await ask(c, "keep off m1");
      await post(c, "/api/admin/policies", { text: "no requests" }, "admin");
      expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(Array(8).fill(NEWER));
      expect(run(c, 3).steps[1]!.toolCalls[0]!.output).toEqual({ ok: false, error: NEWER });
      // The next run has read them.
      expect(run(c, 4).events).toMatchObject([{ messageId: 2 }, { messageId: 3 }]);
      expect(outputs(c, 4).map((o) => o.error ?? "ok")).toEqual(["ok", "no lasting request 1", "ok"]);
    });
  });

  describe("a message that was never read", () => {
    const cancel = (jobId: number, because: object): Call => ["cancel_job", { jobId, because, reason: "x" }];
    const KEY = "/api/admin/settings/agent";

    it("keeps a run from cancelling when its event is beyond what the run is given; the run that has it may", async () => {
      const model = scripted(
        call(["release_jobs", { jobIds: [1], reason: "x" }], question({ jobId: 1 }, "Cancel it?")), say("Asked."),
        call(cancel(1, { intent: true }), cancel(1, { messageId: 102 })), say("Left."),
        call(cancel(1, { messageId: 102 })), say("Cancelled."),
      );
      const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null), agentRetry: NEVER });
      await c.api("admin", "PUT", KEY, { apiKey: "sk-test-0123456789" });
      await submit(c, job(1, { intent: "cancel it if m1 is busy" })); // the question is message 1
      await c.api("admin", "PUT", KEY, { apiKey: null });
      c.slaim.store.addRequest("bob", "x");
      for (let i = 2; i <= 101; i++) await write(c, "requests/1", `part ${i}`, "bob");
      await write(c, "jobs/1", "yes, cancel it"); // 102
      expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: false });
      await c.api("admin", "PUT", KEY, { apiKey: "sk-test-0123456789" });
      await vi.waitFor(() => expect(run(c, 3)).toMatchObject({ summary: "Cancelled." }));
      expect(run(c, 2).events).toHaveLength(100);
      expect(JSON.stringify(run(c, 2).events)).not.toContain('"messageId":102');
      expect(outputs(c, 2)).toEqual(Array(2).fill({ ok: false, error: expect.stringContaining("leave this to a later run") }));
      expect(JSON.stringify(run(c, 3).events)).toContain('"messageId":102');
      expect(outputs(c, 3)).toMatchObject([{ ok: true }]);
    });

    /** One more attempt at once. */
    const again = async (c: TestCluster, n: number) => {
      c.slaim.policy.settingsChanged();
      await vi.waitFor(() => expect(run(c, n)?.finishedAt).toBeTruthy());
      await settle(c);
    };
    const down = async (): Promise<Answer> => {
      throw new Error("down");
    };
    const thinking = (...answers: (Answer | typeof down)[]) => {
      const model = scripted();
      model.doGenerate = async () => {
        const next = answers.shift()!;
        return typeof next === "function" ? next() : next;
      };
      return model;
    };

    it("is also one that was left out of the prompt after a failed attempt; a request that is shown again counts", async () => {
      const c = testCluster({
        model: thinking(
          release(1), say("Ok."), release(2), say("Ok."),
          down, // the request is still open: the next attempt is shown it
          call(resolve(1, "done", "Cancelled."), cancel(1, { requestId: 1 })), down, // answered: left out from here on
          call(cancel(2, { requestId: 1 })), say("Left."),
        ),
        agentRetry: NEVER,
      });
      await submit(c);
      await submit(c);
      await ask(c, "cancel my jobs");
      await again(c, 4);
      expect(outputs(c, 4)).toMatchObject([{ ok: true }, { ok: true }]);
      await again(c, 5);
      expect(state(c, 5).answeredRequests).toEqual([{ id: 1, user: "alice", status: "done", text: "(left out after a failed attempt)" }]);
      expect(outputs(c, 5)).toEqual([{ ok: false, error: expect.stringContaining("left out of your prompt") }]);
    });

    it("is also one that only a failed attempt was given, when its job was cancelled since", async () => {
      const c = testCluster({ model: thinking(release(1), say("Ok."), release(2), say("Ok."), down, call(cancel(2, { messageId: 1 })), say("Left.")), agentRetry: NEVER });
      await submit(c);
      await submit(c);
      await write(c, "jobs/1", "cancel all my jobs");
      await c.api("alice", "POST", "/api/jobs/1/cancel");
      await post(c, "/api/admin/policies", { text: "p" }, "admin");
      await again(c, 4);
      expect(run(c, 4).events).toEqual([{ type: "policy_changed" }]);
      expect(outputs(c, 4)).toEqual([{ ok: false, error: expect.stringContaining("job 1 was cancelled before you had read") }]);
    });
  });

  it("does not let a later run act on an intent or a request that a message it was not shown may have changed", async () => {
    const queryJob: Call = ["query_job", { jobId: 1 }];
    const c = testCluster({
      model: scripted(
        release(1), say("Ok."), // 1: the job
        say("Kept in mind."), // 2: the correction
        say("Ok."), // 3: the request; its conversation is shown
        // 4: about neither; reads them, then decides
        call(["cancel_job", { jobId: 1, because: { intent: true }, reason: "its intent" }], ["cancel_job", { jobId: 1, because: { requestId: 1 }, reason: "request 1" }]),
        call(queryJob, ["query_request", { requestId: 1 }]),
        call(["cancel_job", { jobId: 1, because: { requestId: 1 }, reason: "request 1" }]), say("Cancelled."),
      ),
    });
    await submit(c, job(1, { intent: "cancel it at once if m1 is busy" }));
    await write(c, "jobs/1", "no longer: keep it in any case"); // 1
    c.slaim.store.addRequest("alice", "cancel my jobs");
    c.slaim.store.resolveRequest(1, "done", "Noted.", 3);
    for (const text of ["only the old ones", ...Array.from({ length: 20 }, (_, i) => `part ${i}`)]) c.slaim.store.addMessage({ requestId: 1 }, { author: "admin", text });
    c.slaim.store.addPolicy("p", "admin");
    // Their events were handled long ago.
    c.slaim.store.transaction(() => {
      for (const m of c.slaim.store.listMessages({ request: 1, limit: 100 })) c.slaim.store.addAgentEvent({ type: "message_posted", messageId: m.id, user: "alice", requestId: 1 });
    });
    await post(c, "/api/admin/policies", { text: "q" }, "admin");
    expect(c.slaim.store.countAgentRuns({})).toBe(3);
    await post(c, "/api/admin/policies", { text: "r" }, "admin");
    expect(state(c, 4).activeJobs[0]).not.toHaveProperty("conversation");
    expect(outputs(c, 4).map((o) => o.error)).toEqual([
      expect.stringContaining("all that was said about job 1 in this run, which may have changed it: call query_job first"),
      expect.stringContaining("call query_job first"),
    ]);
    const [job1, request1] = run(c, 4).steps[1]!.toolCalls.map((x) => x.output as any);
    expect(job1.conversation).toMatchObject([{ text: "no longer: keep it in any case" }]);
    expect(request1).toMatchObject({ status: "done", text: "cancel my jobs" });
    expect(request1.conversation).toHaveLength(21);
    expect(request1).not.toHaveProperty("earlierMessagesNotShown");
    expect(run(c, 4).steps[2]!.toolCalls[0]!.output).toMatchObject({ ok: true }); // the model has it in hand now
  });

  it("cancels on the intent of a job not listed, without messages, only from the step after one that gave it", async () => {
    const cancel = (jobId: number): Call => ["cancel_job", { jobId, because: { intent: true }, reason: "its intent" }];
    const c = testCluster({
      model: scripted(
        call(cancel(1), cancel(2)),
        call(["list_jobs", {}], ["query_job", { jobId: 2 }], cancel(1), cancel(2)),
        call(cancel(1), cancel(2)), say("Cancelled."),
      ),
    });
    // Behind the agent's back: no event is about them, and the state lists the newest 200.
    for (let i = 1; i <= 202; i++) {
      c.slaim.store.createJob({
        user: "alice", name: `j${i}`, intent: i <= 2 ? "cancel it today" : "", priority: 0, os: null, arch: null, labels: [], token: `t${i}`, held: true, acceptsTasks: false,
        tasks: [{ command: "x", env: {}, fingerprint: "x", cores: 1, memoryMb: 1, gpus: 0, diskMb: 0 }],
      });
    }
    await post(c, "/api/admin/policies", { text: "p" }, "admin");
    expect(state(c, 1)).toMatchObject({ unfinishedJobsNotListed: 2 });
    const notShown = (id: number) => ({ ok: false, error: expect.stringContaining(`you have not been shown all that was said about job ${id}`) });
    const [first, second, third] = run(c, 1).steps.map((s) => s.toolCalls.map((x) => x.output as any));
    expect(first).toEqual([notShown(1), notShown(2)]);
    expect(second!.slice(2)).toEqual([notShown(1), notShown(2)]); // given in this step: not yet seen
    expect(third).toMatchObject([{ ok: true }, { ok: true }]);
  });

  it("counts what a tool shows only from the next step, when the model has seen it", async () => {
    const queryJob: Call = ["query_job", { jobId: 1 }];
    const cancel: Call = ["cancel_job", { jobId: 1, because: { intent: true }, reason: "its intent" }];
    const c = testCluster({ model: scripted(release(1), say("Ok."), say("Seen."), call(queryJob, cancel), call(cancel), say("Cancelled.")) });
    await submit(c, job(1, { intent: "cancel it at once if m1 is busy" }));
    await write(c, "jobs/1", "still so");
    await post(c, "/api/admin/policies", { text: "p" }, "admin");
    const [first, second] = run(c, 3).steps.map((s) => s.toolCalls.map((x) => x.output as any));
    expect(first![1]).toEqual({ ok: false, error: expect.stringContaining("call query_job first") });
    expect(second).toMatchObject([{ ok: true }]);
  });

  it("writes nothing into a conversation with a message that the run was not given", async () => {
    const answers: (Answer | (() => Promise<Answer>))[] = [
      call(question({ requestId: 1 }, "Which machine?")),
      async () => (await c.api("alice", "POST", "/api/requests/1/messages", { text: "m1" }), call(resolve(1, "done", "Kept off m1."), question({ requestId: 1 }, "Sure?"), note({ requestId: 1 }, "Ok."))),
      say("Asked."),
      call(resolve(1, "lasting", "Kept off m1.")), say("Kept."),
    ];
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      return typeof next === "function" ? next() : next;
    };
    const c: TestCluster = testCluster({ model });
    await ask(c, "keep my jobs off the slow machine");
    expect(run(c, 1).steps[1]!.toolCalls.map((x) => (x.output as any).error)).toEqual(Array(3).fill(expect.stringContaining("that this run was not given")));
    expect(outputs(c, 2)).toMatchObject([{ ok: true, status: "lasting" }]);
    expect(await texts(c, "request=1")).toEqual(["Which machine?", "m1", "Kept off m1."]);
  });

  it("is given every message that the events name, however many came after them; none once the job is finished and an attempt failed", async () => {
    const model = scripted();
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null), agentRetry: NEVER });
    const { store } = c.slaim;
    await submit(c); // without a machine: its task waits
    await ask(c, "x");
    for (let i = 1; i <= 5; i++) store.addMessage({ jobId: 1 }, { author: "alice", text: `handled long ago ${i}` }); // 1 to 5
    await write(c, "jobs/1", "never on m1"); // 6
    store.addMessage({ jobId: 1 }, { text: "Noted." }); // 7
    await write(c, "requests/1", "elsewhere"); // 8
    for (let i = 9; i <= 32; i++) await write(c, "jobs/1", `part ${i}`);
    model.doGenerate = async () => {
      throw new Error("down");
    };
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: "sk-test-0123456789" });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ error: "down" }));
    const named = run(c, 1).events.flatMap((e) => (e.type === "message_posted" ? e.messageId : []));
    expect(named).toEqual([6, ...Array.from({ length: 25 }, (_, i) => i + 8)]);
    const [shownJob] = state(c, 1).activeJobs;
    expect(shownJob.conversation.map((m: any) => m.id)).toEqual(named.filter((id) => id !== 8)); // once each, in order
    expect(shownJob.conversation[0]).toMatchObject({ text: "never on m1" });
    expect(shownJob).toMatchObject({ messages: 31, earlierMessagesNotShown: 6 }); // 1 to 5, and 7
    expect(state(c, 1).openRequests[0].conversation.map((m: any) => m.id)).toEqual([8]);

    store.cancelTask(1);
    c.slaim.policy.settingsChanged();
    await vi.waitFor(() => expect(run(c, 2)).toMatchObject({ error: "down" }));
    expect(run(c, 2).prompt).not.toMatch(/never on m1|part 32/);
  });

  it("takes no word from a finished job's conversation whose question was never answered", async () => {
    const c = testCluster({ model: scripted(release(1), say("Ok."), release(2), say("Ok."), call(note({ jobId: 1 }, "never mind"), ["cancel_job", { jobId: 2, because: { messageId: 1 }, reason: "x" }]), say("Seen."))});
    await submit(c);
    await submit(c);
    c.slaim.store.addMessage({ jobId: 1 }, { author: "alice", text: "cancel them all" });
    c.slaim.store.addMessage({ jobId: 1 }, { text: "Both?", question: true, runId: 1 });
    c.slaim.store.cancelTask(1);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: false });
    await post(c, "/api/admin/policies", { text: "p" }, "admin");
    expect(outputs(c, 3).map((o) => o.error)).toEqual(Array(2).fill(expect.stringContaining("still waits for a reply")));
  });

  it("is given an open request that the events are about, however many newer ones there are, and once", async () => {
    const c = testCluster({ model: scripted(say("Seen."), say("Seen.")) });
    for (let i = 1; i <= 101; i++) c.slaim.store.addRequest("alice", `wish ${i}`);
    await write(c, "requests/1", "still wanted");
    const ids = () => state(c, c.slaim.store.countAgentRuns({})).openRequests.map((r: any) => r.id);
    expect(ids()).toEqual([...Array.from({ length: 100 }, (_, i) => 101 - i), 1]);
    expect(state(c, 1).openRequests.at(-1)).toMatchObject({ text: "wish 1", conversation: [{ text: "still wanted" }] });
    await write(c, "requests/101", "this one, too");
    expect(ids()).toEqual(Array.from({ length: 100 }, (_, i) => 101 - i));
  });

  it("opens an answered request again with a message, and answers it anew; one in force stays in force", async () => {
    const c = testCluster({
      model: scripted(
        call(resolve(1, "done", "Nothing to do.")), say("Done."),
        call(resolve(1, "lasting", "Kept until Friday.", { endsAt: "2027-03-05T00:00:00Z" })), say("Kept."),
        call(resolve(1, "done", "x"), resolve(1, "lasting", "Also on m2.")), say("Extended."),
        call(resolve(1, "lasting", "No end.", { endsAt: null })), say("Extended."),
      ),
    });
    at("2027-03-01T06:00:00Z");
    await ask(c, "keep off m1");
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "done", resolution: "Nothing to do.", messages: 1 });
    await write(c, "requests/1", "until Friday");
    expect(state(c, 2).openRequests).toMatchObject([{ id: 1, conversation: [{ from: "you", text: "Nothing to do." }, { text: "until Friday" }] }]);
    expect(state(c, 2)).not.toHaveProperty("answeredRequests");
    const end = Date.parse("2027-03-05T00:00:00Z");
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "lasting", endsAt: end, runId: 2 });
    await write(c, "requests/1", "m2, too");
    expect(outputs(c, 3)).toMatchObject([{ error: expect.stringContaining("end_request") }, { ok: true }]);
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "lasting", endsAt: end, resolution: "Also on m2.", runId: 3 }); // its end stays
    await write(c, "requests/1", "for good");
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "lasting", endsAt: null });
    expect(await texts(c, "request=1")).toEqual(["Nothing to do.", "until Friday", "Kept until Friday.", "m2, too", "Also on m2.", "for good", "No end."]);
  });

  it("is open, without its old answer, from the message on", async () => {
    const c = testCluster({ agentModel: () => null });
    c.slaim.store.addRequest("alice", "x");
    c.slaim.store.resolveRequest(1, "declined", "no", 1);
    await write(c, "requests/1", "please");
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "open", resolution: null, runId: null, resolvedAt: null, endsAt: null });
  });

  it("is given a message that came after its answer, in the same run, with the request open again, and answers again", async () => {
    const answers: Answer[] = [call(resolve(1, "done", "Done.")), say("Done."), call(resolve(1, "declined", "That I cannot.")), say("Declined.")];
    const model = scripted();
    const c = testCluster({ model });
    model.doGenerate = async () => {
      // After the answer, before the run ends.
      if (answers.length === 3) await c.api("alice", "POST", "/api/requests/1/messages", { text: "and the moon" });
      return answers.shift()!;
    };
    await ask(c, "x");
    expect(run(c, 2).events).toMatchObject([{ type: "message_posted", messageId: 2 }]);
    expect(state(c, 2).openRequests).toMatchObject([{ id: 1, conversation: [{ text: "Done." }, { text: "and the moon" }] }]);
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "declined", resolution: "That I cannot." });
  });

  it("ends a request in force for a message only if that came after the answer", async () => {
    const end = (messageId: number): Call => ["end_request", { requestId: 1, because: { messageId }, reason: `message ${messageId}` }];
    const c = testCluster({
      model: scripted(call(question({ requestId: 1 })), say("Asked."), call(resolve(1, "lasting", "Kept.")), say("Kept."), call(end(2), end(1), end(4)), say("Ended."), say("Undone.")),
    });
    await ask(c, "keep off m1");
    await write(c, "requests/1", "for good"); // 2; the answer is 3
    await write(c, "requests/1", "no longer"); // 4
    expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(["message 2 is from before your answer", "message 1 is your own", "ok"]);
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "ended" });
    await vi.waitFor(() => expect(run(c, 4)).toMatchObject({ summary: "Undone.", events: [{ type: "request_ended" }] }));
    expect(run(c, 4).prompt).toMatch(/no longer in force[^]*"conversation":\[.*"text":"no longer"/);
  });

  it("is not handed an open request again that awaits a reply, but the reply, also one from while it was off", async () => {
    const model = scripted(call(question({ requestId: 1 })), say("Asked."), say("Seen."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    const key = (apiKey: string | null) => c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey });
    await key("sk-test-0123456789");
    await ask(c, "x");
    expect(await get(c, "/api/requests?awaitingReply=true")).toMatchObject([{ id: 1, status: "open", awaitingReply: true }]);
    await key(null);
    await key("sk-test-0123456789");
    await settle(c);
    expect(c.slaim.store.countAgentRuns({})).toBe(1);
    await key(null);
    await write(c, "requests/1", "that one");
    expect(await get(c, "/api/requests?awaitingReply=true")).toEqual([]);
    await key("sk-test-0123456789");
    await vi.waitFor(() => expect(run(c, 2)).toMatchObject({ summary: "Seen." }));
    expect(run(c, 2).events).toMatchObject([{ type: "message_posted", messageId: 2 }, { type: "request_submitted", requestId: 1 }]);
    expect(c.slaim.store.countAgentRuns({ request: 1 })).toBe(2);
    expect(c.slaim.store.countAgentRuns({ user: "alice" })).toBe(2);
  });

  it("leaves nothing to undo if it only asked, when the request is withdrawn", async () => {
    const c = testCluster({ model: scripted(call(question({ requestId: 1 })), say("Asked.")) });
    await ask(c, "x");
    await post(c, "/api/requests/1/withdraw", undefined);
    expect(c.slaim.store.countAgentRuns({})).toBe(1);
    expect(await get(c, "/api/requests/1")).toMatchObject({ status: "withdrawn", awaitingReply: false });
    expect(await get(c, "/api/requests?awaitingReply=true")).toEqual([]);
  });

  it("names either a job or a request", async () => {
    const c = testCluster({ model: scripted(call(["send_message", { text: "x", question: false }], ["send_message", { jobId: 1, requestId: 1, text: "x", question: false }], note({ jobId: 7 }, "x")), say("Hm.")) });
    await ask(c, "x");
    expect(outputs(c, 1).map((o) => o.error)).toEqual(["name either a job or a request", "name either a job or a request", "no job 7"]);
  });
});

describe("a message that the provider refuses", () => {
  /** Refuses every prompt with the word; otherwise gives the answers in turn. */
  const squeamish = (answers: (Answer | Error)[], from = 0): MockLanguageModelV4 => {
    const model = scripted();
    let calls = 0;
    model.doGenerate = async (options) => {
      if (calls++ >= from && JSON.stringify(options.prompt).includes("forbidden")) throw new Error("content policy");
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    return model;
  };
  /** Another attempt at once. */
  const again = async (c: TestCluster) => {
    const n = c.slaim.store.countAgentRuns({});
    c.slaim.policy.settingsChanged();
    await vi.waitFor(() => expect(run(c, n + 1)?.finishedAt).toBeTruthy());
    await settle(c);
  };

  it("leaves the prompt once its request is withdrawn or its job cancelled", async () => {
    const c = testCluster({ model: squeamish([release(1), say("Ok."), say("Seen."), say("Seen."), say("Seen.")]), agentRetry: NEVER });
    await submit(c);
    await ask(c, "x");
    await write(c, "requests/1", "forbidden");
    await again(c);
    expect(run(c, 4)).toMatchObject({ error: "content policy" }); // its user can still take it back: not left out
    await c.api("alice", "POST", "/api/requests/1/withdraw");
    await post(c, "/api/admin/policies", { text: "p" }, "admin");
    await again(c);
    expect(run(c, 5)).toMatchObject({ summary: "Seen." });
    await write(c, "jobs/1", "forbidden");
    await again(c);
    expect(run(c, 7)).toMatchObject({ error: "content policy" });
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await post(c, "/api/admin/policies", { text: "q" }, "admin");
    await again(c);
    expect(run(c, 8)).toMatchObject({ summary: "Seen.", events: [{ type: "policy_changed" }] });
  });

  it("leaves it after a failed attempt if the job is finished by then, with its name and intent", async () => {
    const c = testCluster({ model: squeamish([release(1), say("Ok."), say("Seen.")], 2), agentRetry: NEVER });
    await c.addMachine("m1");
    await submit(c, job(1, { name: "forbidden name", intent: "forbidden intent" }));
    await write(c, "jobs/1", "forbidden");
    expect(run(c, 2)).toMatchObject({ error: "content policy" });
    c.slaim.store.cancelTask(1); // finished, but the job itself was not cancelled
    await again(c);
    expect(run(c, 3)).toMatchObject({ summary: "Seen.", events: [{ messageId: 1 }] });
    expect(state(c, 3).activeJobs).toMatchObject([{ id: 1, name: "(left out after a failed attempt)", intent: "(left out after a failed attempt)" }]);
    expect(await texts(c, "job=1")).toEqual(["forbidden"]); // on record
  });

  it("leaves it after a failed attempt that answered the request, also where the agent repeated it", async () => {
    const answers = [
      call(["set_machine_note", { machine: "m1", replaces: null, note: "forbidden", because: { requestId: 1 }, reason: "forbidden" }], ["set_machine_note", { machine: "m1", replaces: "forbidden", note: null, because: { requestId: 1 }, reason: "forbidden" }]),
      call(resolve(1, "done", "What is forbidden is done.")), new Error("down"),
      call(["query_request", { requestId: 1 }]), say("Seen."),
    ];
    const c = testCluster({ model: squeamish(answers, 3), agentRetry: NEVER });
    await c.addMachine("m1");
    await ask(c, "forbidden", "admin");
    expect(run(c, 1)).toMatchObject({ error: "down", changes: [{ detail: { note: "forbidden" } }, { detail: { noteBefore: "forbidden" } }, {}] });
    await again(c);
    expect(run(c, 2)).toMatchObject({ summary: "Seen." });
    expect(run(c, 2).prompt).toMatch(/set_machine_note[^]*resolve_request/); // what was changed is told
    expect(state(c, 2).answeredRequests).toEqual([{ id: 1, user: "admin", status: "done", text: "(left out after a failed attempt)" }]);
    expect(outputs(c, 2)).toEqual([expect.objectContaining({ id: 1, status: "done", text: "(left out after a failed attempt)" })]);
    expect(JSON.stringify(run(c, 2).steps)).not.toContain("forbidden");
  });

  it("leaves it once its request, in force until then, has ended", async () => {
    const answers = [call(resolve(1, "lasting", "Kept.")), say("Kept."), call(["end_request", { requestId: 1, because: { messageId: 2 }, reason: "forbidden" }]), new Error("down"), call(["query_request", { requestId: 1 }]), say("Undone.")];
    const c = testCluster({ model: squeamish(answers, 4), agentRetry: NEVER });
    await ask(c, "x");
    await write(c, "requests/1", "forbidden");
    expect(run(c, 2)).toMatchObject({ error: "down" });
    await again(c);
    expect(run(c, 3)).toMatchObject({ error: "content policy", events: [{ type: "request_ended" }] }); // given once, to undo it
    await again(c);
    expect(run(c, 4)).toMatchObject({ summary: "Undone." });
    expect(outputs(c, 4)).toEqual([{ id: 1, user: "alice", status: "ended", submittedAt: expect.any(String), endsAt: null, text: expect.stringContaining("left out") }]);
    expect(JSON.stringify(run(c, 4))).not.toMatch(/forbidden|Kept/);
  });
});

describe("a machine's note", () => {
  it("is the admins' to change, on record; everybody sees it, and the agent is woken", async () => {
    const c = testCluster({ model: scripted(say("Seen.")) });
    await c.addMachine("m1");
    const put = (text: unknown, user = "admin") => c.api(user, "PUT", "/api/admin/machines/m1/note", { note: text });
    expect((await put("x", "alice")).status).toBe(403);
    expect((await put("x".repeat(4001))).status).toBe(400);
    expect((await c.api("admin", "PUT", "/api/admin/machines/m9/note", { note: "x" })).status).toBe(404);
    expect((await put("only from 8 pm")).body).toMatchObject({ name: "m1", note: "only from 8 pm" });
    await put("only from 8 pm"); // no change
    await settle(c);
    expect((await get(c, "/api/machines"))[0]).toMatchObject({ note: "only from 8 pm", paused: null });
    // An editor that opened the note before this change cannot overwrite it.
    const stale = await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: "free", expected: "" });
    expect([stale.status, stale.body.error]).toEqual([409, expect.stringContaining("was changed meanwhile")]);
    expect((await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: "only from 8 pm", expected: "only from 8 pm" })).status).toBe(200);
    expect((await c.api("admin", "GET", "/api/admin/audit")).body).toMatchObject([{ user: "admin", key: "machines.m1.note", oldValue: '""', newValue: '"only from 8 pm"' }]);
    expect(c.slaim.store.countAgentRuns({})).toBe(1);
    expect(run(c, 1).events).toEqual([{ type: "machine_note_changed", machine: "m1" }]);
    expect(state(c, 1).machines[0]).toMatchObject({ name: "m1", note: "only from 8 pm" });
  });

  it("waits for the agent if it is changed while that is off", async () => {
    const model = scripted(say("Seen."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    await c.addMachine("m1");
    await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: "x" });
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: "sk-test-0123456789" });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ summary: "Seen.", events: [{ type: "machine_note_changed" }] }));
  });

  it("is written by the agent on the word of admins only, and wakes nobody", async () => {
    const set = (because: object, note: string | null = "only from 8 pm", machine = "m1"): Call => ["set_machine_note", { machine, replaces: note ? null : "only from 8 pm", note, because, reason: "as said" }];
    const c = testCluster({
      model: scripted(
        call(set({ requestId: 1 }), set({ requestId: 9 })), say("No."),
        call(set({ messageId: 1 }), set({ requestId: 1 }), set({ messageId: 1 }, null, "m9")), say("Noted."),
        call(set({ policyId: 9 }), set({ policyId: 1 }, null)), say("Removed."),
      ),
    });
    await c.addMachine("m1");
    await ask(c, "m1 is only for me");
    expect(outputs(c, 1).map((o) => o.error)).toEqual([expect.stringContaining("alice is not an admin"), "no request 9"]);
    await write(c, "requests/1", "m1 is usable from 8 pm", "admin"); // an admin's word in alice's conversation
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual(["ok", expect.stringContaining("alice is not an admin"), "no machine m9"]);
    expect((await get(c, "/api/machines"))[0].note).toBe("only from 8 pm");
    expect(run(c, 2).changes).toMatchObject([{ action: "set_machine_note", detail: { machine: "m1", note: "only from 8 pm", noteBefore: "", because: { messageId: 1 } }, reason: "as said" }]);
    await post(c, "/api/admin/policies", { text: "m1 is free" }, "admin");
    expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(["no policy 9", "ok"]);
    expect((await get(c, "/api/machines"))[0].note).toBe("");
    expect(c.slaim.store.countAgentRuns({})).toBe(3);
  });
});

describe("a machine's note changed by an admin while the model thinks", () => {
  it("is not overwritten by the agent", async () => {
    const set = (replaces: string | null): Call => ["set_machine_note", { machine: "m1", replaces, note: "only at night", because: { policyId: 1 }, reason: "policy 1" }];
    const answers: (Answer | (() => Promise<Answer>))[] = [
      async () => (await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: "out of service" }), call(set(null))),
      call(set("out of service")), say("Noted."), say("Seen."),
    ];
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      return typeof next === "function" ? next() : next;
    };
    const c: TestCluster = testCluster({ model });
    await c.addMachine("m1");
    await post(c, "/api/admin/policies", { text: "m1 only at night" }, "admin");
    expect(run(c, 1).steps.map((s) => s.toolCalls.map((x) => x.output))).toEqual([
      [{ ok: false, error: "the note was changed meanwhile: look at it again" }],
      [expect.objectContaining({ ok: true, noteBefore: "out of service", note: "only at night" })],
      [],
    ]);
    expect((await get(c, "/api/machines"))[0].note).toBe("only at night");
  });
});

describe("a machine's earlier note", () => {
  it("is on record without a key that it held", async () => {
    const KEY = "sk-test-0123456789";
    const model = scripted(call(["set_machine_note", { machine: "m1", replaces: "use [API key] here", note: null, because: { policyId: 1 }, reason: "policy 1" }]), say("Removed."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    await c.addMachine("m1");
    await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: `use ${KEY} here` });
    await c.api("admin", "POST", "/api/admin/policies", { text: "no notes" });
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: KEY });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ summary: "Removed." }));
    expect(run(c, 1).changes).toMatchObject([{ action: "set_machine_note", detail: { noteBefore: "use [API key] here" } }]);
    expect(JSON.stringify(run(c, 1))).not.toContain(KEY);
    expect(JSON.stringify(await get(c, "/api/agent/runs/1"))).not.toContain(KEY);
  });
});

describe("a paused machine", () => {
  const pause: Call = ["pause_machine", { machine: "m1", reason: "note of m1" }];
  const resume: Call = ["resume_machine", { machine: "m1", reason: "note of m1" }];

  it("starts no new tasks for anybody until it is resumed; running ones finish", async () => {
    const c = testCluster({ model: scripted(release(1), say("Ok."), call(pause), say("Paused."), release(2), say("Ok."), call(resume, resume, ["pause_machine", { machine: "m9", reason: "x" }]), say("Resumed.")) });
    await c.addMachine("m1");
    await submit(c);
    expect(places(c)).toEqual(["m1"]);
    const note = async (text: string) => (await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: text }), await settle(c));
    at("2027-03-01T08:00:00Z");
    await note("only from 8 pm");
    await submit(c, job(1), "admin");
    await c.tick();
    expect([places(c), places(c, 2)]).toEqual([["m1"], ["pending"]]);
    const [m1] = await get(c, "/api/machines");
    expect(m1).toMatchObject({ draining: false, status: "ready", paused: { since: Date.parse("2027-03-01T08:00:00Z"), reason: "note of m1" } });
    expect(m1).not.toHaveProperty("pauseReason");
    expect(state(c, 3).machines[0]).toMatchObject({ paused: { since: "2027-03-01T08:00:00.000Z", reason: "note of m1" } });
    expect((await get(c, "/api/cluster/summary")).machines).toMatchObject({ total: 1, ready: 0, draining: 0 });
    await note("");
    expect(outputs(c, 4).map((o) => o.error ?? "ok")).toEqual(["ok", "you have not paused a machine m1", "no machine m9"]);
    expect(places(c, 2)).toEqual(["m1"]);
  });

  it("takes tasks while the agent is off, and is paused again when it is on", async () => {
    const model = scripted(call(pause), say("Paused."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    const key = (apiKey: string | null) => c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey });
    await c.addMachine("m1");
    await key("sk-test-0123456789");
    await post(c, "/api/admin/policies", { text: "p" }, "admin");
    expect((await get(c, "/api/machines"))[0].paused).not.toBeNull();
    await key(null);
    expect((await get(c, "/api/machines"))[0].paused).toBeNull();
    await submit(c);
    expect(places(c)).toEqual(["m1"]);
    await key("sk-test-0123456789");
    expect((await get(c, "/api/machines"))[0].paused).not.toBeNull();
  });
});

describe("a job with an unclear intent", () => {
  it("is asked about and limited meanwhile; the owner's own agent waits for the question, answers, and it is carried out", async () => {
    const limit = (machines: string[] | null, reason: string): Call => ["set_job_machines", { jobId: 1, machines, reason }];
    const c = testCluster({
      model: scripted(
        call(limit(["m2"], "intent of job 1"), question({ jobId: 1 }, "Which is the slow machine? Until you reply I use only m2.")),
        release(1), say("Asked which machine is meant."),
        call(limit(["m1"], "message 2")), call(note({ jobId: 1 }, "It now runs on m1 only.")), say("Moved to m1."),
      ),
    });
    await c.addMachine("m1", { cores: 1 }, { preference: 5 });
    await c.addMachine("m2", { cores: 1 });
    const agent = await withToken(c);
    const submitted = (await agent("POST", "/api/jobs", job(2, { intent: "not on the slow machine" }))).body;
    const asked = (await agent("GET", `/api/messages?job=${submitted.id}&after=0&wait=60`)).body;
    expect(asked).toMatchObject([{ id: 1, author: null, question: true, text: expect.stringContaining("Which is the slow machine?") }]);
    await settle(c);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: true, agentHold: null, machines: ["m2"] });
    expect(places(c)).toEqual(["m2", "pending"]);

    const reply = (await agent("POST", "/api/jobs/1/messages", { text: "m2 is the slow one" })).body;
    expect(reply).toMatchObject({ id: 2, token: "my agent" });
    expect((await agent("GET", "/api/messages?user=alice&after=2&wait=60")).body).toMatchObject([{ id: 3, author: null, question: false, text: "It now runs on m1 only." }]);
    await settle(c);
    expect(state(c, 2).activeJobs[0].conversation.map((m: any) => [m.from, m.question ?? false])).toEqual([["you", true], ["alice", false]]);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: false, machines: ["m1"], messages: 3 });
    expect(places(c)).toEqual(["m2", "m1"]);
  });
});
