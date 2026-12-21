import { once } from "node:events";
import { serve } from "@hono/node-server";
import type { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOKEN_MESSAGES } from "../src/api.ts";
import { job, putGlobalNote, putMachineNote, testCluster, type TestCluster } from "./helpers.ts";
import { call, release, say, scripted, type Answer } from "./model.ts";

/** What users and the policy agent say to each other in sessions, the global note, the notes on machines, and pausing them. */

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
/** Starts a standalone session. */
const ask = (c: TestCluster, text: string, user = "alice") => post(c, "/api/sessions", { text }, user);
const write = (c: TestCluster, sessionId: number, text: string, user = "alice") => post(c, `/api/sessions/${sessionId}/messages`, { text }, user);
/** An admin changes the global note on the website, which wakes the agent. */
const globalNote = async (c: TestCluster, note: string) => {
  const res = await putGlobalNote(c, note);
  await settle(c);
  return res;
};
const get = async (c: TestCluster, path: string) => (await c.api("bob", "GET", path)).body;
const texts = async (c: TestCluster, query: string) => (await get(c, `/api/messages?${query}`)).map((m: any) => m.text);
const places = (c: TestCluster, jobId = 1) => c.slaim.store.listTasks({ jobId, limit: 100 }).map((t) => (t.state === "running" ? t.machine : t.state));
const run = (c: TestCluster, n: number) => c.slaim.store.getAgentRun(n)!;
/** The outputs of the tool calls in the first step of a run. */
const outputs = (c: TestCluster, n: number) => run(c, n).steps[0]!.toolCalls.map((x) => x.output as any);
const state = (c: TestCluster, n: number) => JSON.parse(run(c, n).prompt.split("## Cluster state\n")[1]!);
const question = (sessionId: number, text = "Which one?"): Call => ["send_message", { sessionId, text, question: true }];
const tell = (sessionId: number, text: string): Call => ["send_message", { sessionId, text, question: false }];
const resolve = (sessionId: number, status: string, reason: string, more = {}): Call => ["resolve_session", { sessionId, status, reason, ...more }];

/** An API token of the user's and calls with it. */
async function withToken(c: TestCluster, user = "alice", name = "my agent") {
  const { token } = (await c.api(user, "POST", "/api/tokens", { name })).body;
  return (method: string, path: string, body?: unknown) => c.api(null, method, path, body, { authorization: `Bearer ${token}` });
}

describe("sessions", () => {
  it("are one for every job, opened by its intent, which is its first message; an empty one for a job without", async () => {
    const c = testCluster();
    const agent = await withToken(c);
    const submitted = (await c.api("alice", "POST", "/api/jobs", job(1, { intent: "soon" }))).body;
    expect(submitted).toMatchObject({ id: 1, sessionId: 1, intent: "soon", messages: 1 });
    expect(await get(c, "/api/sessions/1")).toMatchObject({ id: 1, user: "alice", jobId: 1, text: "soon", status: null, resolution: null, messages: 1, awaitingReply: false });
    expect(await get(c, "/api/messages?session=1")).toMatchObject([{ id: 1, sessionId: 1, author: "alice", token: null, text: "soon", question: false, runId: null }]);
    // Submitted with a token: so is its first message.
    const viaToken = (await agent("POST", "/api/jobs", job(1, { intent: "later" }))).body;
    expect(await get(c, `/api/messages?session=${viaToken.sessionId}`)).toMatchObject([{ author: "alice", token: "my agent", text: "later" }]);
    const without = (await c.api("bob", "POST", "/api/jobs", job(1))).body;
    expect(without).toMatchObject({ id: 3, sessionId: 3, intent: "", messages: 0 });
    expect(await get(c, "/api/sessions/3")).toMatchObject({ jobId: 3, text: "", messages: 0 });
    expect((await get(c, "/api/sessions?kind=job")).map((s: any) => s.id)).toEqual([3, 2, 1]);
    // What is said later is not its intent, also where it has none.
    await write(c, 3, "cancel it if it is slow", "bob");
    expect(await get(c, "/api/jobs/3")).toMatchObject({ intent: "", messages: 1 });
    expect(await get(c, "/api/sessions/3")).toMatchObject({ text: "", messages: 1 });
  });

  it("are started by users on their own, with their first message, and can be withdrawn by them and admins", async () => {
    const c = testCluster();
    await submit(c);
    const { status, body: started } = await c.api("alice", "POST", "/api/sessions", { text: "keep off m1" });
    expect([status, started]).toMatchObject([201, { id: 2, user: "alice", jobId: null, text: "keep off m1", status: "open", messages: 1, awaitingReply: false }]);
    for (const text of ["", "x".repeat(4001)]) expect((await c.api("alice", "POST", "/api/sessions", { text })).status).toBe(400);
    expect((await get(c, "/api/sessions?kind=standalone")).map((s: any) => s.id)).toEqual([2]);
    expect((await get(c, "/api/sessions?status=open")).map((s: any) => s.id)).toEqual([2]);
    const withdraw = (user: string, id = 2) => c.api(user, "POST", `/api/sessions/${id}/withdraw`);
    expect((await withdraw("bob")).status).toBe(403);
    expect((await withdraw("alice", 9)).status).toBe(404);
    const jobs = await withdraw("alice", 1);
    expect([jobs.status, jobs.body.error]).toEqual([409, expect.stringContaining("cancel the job")]);
    expect((await withdraw("alice")).body).toMatchObject({ id: 2, status: "withdrawn", endReason: "withdrawn by alice", endedAt: expect.any(Number) });
    expect((await withdraw("admin")).status).toBe(409);
    await c.api("alice", "POST", "/api/sessions", { text: "another" });
    expect((await withdraw("admin", 3)).body).toMatchObject({ status: "withdrawn", endReason: "withdrawn by admin" });
  });
});

describe("messages", () => {
  it("are written by a session's user and admins, and read by everybody, with who wrote them and how", async () => {
    const c = testCluster();
    const agent = await withToken(c);
    await submit(c, job(1, { intent: "soon" })); // session 1; its intent is message 1
    await ask(c, "keep off m1"); // 2
    const sent = await agent("POST", "/api/sessions/1/messages", { text: "or tomorrow" });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ id: 3, sessionId: 1, author: "alice", token: "my agent", text: "or tomorrow", question: false, runId: null });
    expect((await write(c, 2, "at night only")).body).toMatchObject({ id: 4, sessionId: 2, author: "alice", token: null });
    expect((await write(c, 1, "fine", "admin")).body).toMatchObject({ author: "admin" });
    for (const to of [1, 2]) {
      expect((await write(c, to, "me too", "bob")).status).toBe(403);
      for (const text of ["", "x".repeat(4001)]) expect((await write(c, to, text)).status).toBe(400);
    }
    expect((await write(c, 9, "hello")).status).toBe(404);
    expect((await c.api("alice", "POST", "/api/jobs/1/messages", { text: "old way" })).status).toBe(404);
    expect(await texts(c, "session=1")).toEqual(["soon", "or tomorrow", "fine"]);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ intent: "soon", sessionId: 1, messages: 3, awaitingReply: false });
    expect(await get(c, "/api/sessions/2")).toMatchObject({ text: "keep off m1", messages: 2, awaitingReply: false });
  });

  it("can be listed by session and user, from one on, oldest first", async () => {
    const c = testCluster();
    await submit(c); // session 1, without messages
    await ask(c, "x", "bob"); // 2; its first message is 1
    await write(c, 1, "one");
    await write(c, 2, "two", "bob");
    await write(c, 2, "three", "admin");
    expect(await texts(c, "")).toEqual(["x", "one", "two", "three"]);
    expect(await texts(c, "limit=2")).toEqual(["x", "one"]);
    expect(await texts(c, "after=1")).toEqual(["one", "two", "three"]);
    expect(await texts(c, "session=2&after=3")).toEqual(["three"]);
    expect(await texts(c, "user=BOB")).toEqual(["x", "two", "three"]); // in bob's sessions, whoever wrote
    expect(await texts(c, "user=admin")).toEqual([]);
    for (const bad of ["wait=61", "wait=-1", "after=x", "session=x"]) expect((await c.api("bob", "GET", `/api/messages?${bad}`)).status).toBe(400);
  });

  it("are refused in a finished job's session or a session that is over", async () => {
    const c = testCluster();
    await submit(c);
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    const refused = await write(c, 1, "again please");
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("start a session")]);
    await ask(c, "x");
    await c.api("alice", "POST", "/api/sessions/2/withdraw");
    expect((await write(c, 2, "after all")).status).toBe(409);
    c.slaim.store.startSession("alice", { text: "y", token: null });
    c.slaim.store.resolveSession(3, "lasting", "ok", 1);
    c.slaim.store.endSession(3, "ended", "over");
    expect((await write(c, 3, "after all")).status).toBe(409);
    expect(await texts(c, "")).toEqual(["x", "y"]);
  });

  it("are recorded together with their event, or neither is", async () => {
    const c = testCluster({ model: scripted(call(resolve(1, "done", "Done.")), say("Done.")) });
    await ask(c, "x");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    c.slaim.store.addAgentEvent = () => {
      throw new Error("database is full");
    };
    expect((await write(c, 1, "and more")).status).toBe(500);
    logged.mockRestore();
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "done", messages: 2 }); // its first and the answer
  });

  it("sent with tokens end after a while, until someone writes on the website", async () => {
    const c = testCluster();
    const [agent, other] = [await withToken(c), await withToken(c, "admin", "ops")];
    await submit(c); // session 1
    await ask(c, "x"); // 2
    for (let i = 0; i < TOKEN_MESSAGES; i++) expect((await (i % 2 ? agent : other)("POST", "/api/sessions/1/messages", { text: `${i}` })).status).toBe(201);
    const refused = await agent("POST", "/api/sessions/1/messages", { text: "more" });
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("http://head.test/jobs/1")]);
    // What slaim's agent writes does not count as a person.
    c.slaim.store.addMessage(1, { text: "hello" });
    expect((await agent("POST", "/api/sessions/1/messages", { text: "more" })).status).toBe(409);
    expect((await agent("POST", "/api/sessions/2/messages", { text: "elsewhere" })).status).toBe(201);
    expect((await write(c, 1, "go on")).status).toBe(201);
    expect((await agent("POST", "/api/sessions/1/messages", { text: "more" })).status).toBe(201);
  });

  it("sent with tokens count from a session's first, whether it opens a job or not", async () => {
    const c = testCluster();
    const agent = await withToken(c);
    const { sessionId } = (await agent("POST", "/api/jobs", job(1, { intent: "first" }))).body;
    const { id } = (await agent("POST", "/api/sessions", { text: "first" })).body;
    for (const to of [sessionId, id]) {
      for (let i = 1; i < TOKEN_MESSAGES; i++) expect((await agent("POST", `/api/sessions/${to}/messages`, { text: `${i}` })).status).toBe(201);
    }
    const refused = await agent("POST", `/api/sessions/${id}/messages`, { text: "more" });
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining(`http://head.test/agent/sessions/${id}`)]);
    expect((await agent("POST", `/api/sessions/${sessionId}/messages`, { text: "more" })).status).toBe(409);
  });
});

describe("waiting for messages", () => {
  it("ends as soon as one comes, or with an empty list when the time is up", async () => {
    const c = testCluster();
    await submit(c);
    await write(c, 1, "one");
    expect(await texts(c, "session=1&wait=60")).toEqual(["one"]); // there already
    const waiting = texts(c, "session=1&after=1&wait=60");
    await write(c, 1, "two");
    expect(await waiting).toEqual(["two"]);
    expect(await texts(c, "session=1&after=2&wait=0.05")).toEqual([]);
    const byUser = texts(c, "user=alice&after=2&wait=60");
    await ask(c, "three");
    expect(await byUser).toEqual(["three"]);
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

describe("the agent and a session", () => {
  it("sees what is said in standalone sessions and, in a run about a job, in the job's; the first and the latest, if it is long", async () => {
    const c = testCluster({ model: scripted(release(1), say("Ok."), say("Seen."), say("Seen."), call(["query_job", { jobId: 1 }]), say("Seen.")) });
    await submit(c, job(1, { intent: "soon" })); // session 1, message 1
    await ask(c, "keep off m1"); // session 2, message 2
    for (let i = 1; i <= 24; i++) c.slaim.store.addMessage(2, { author: "alice", text: `part ${i}` }); // 3 to 26
    at("2027-03-01T06:00:00Z");
    await write(c, 1, "or tomorrow", "admin"); // 27
    expect(run(c, 3).events).toEqual([{ type: "message_posted", messageId: 27, user: "alice", sessionId: 1, jobId: 1 }]); // without the text
    const [concerned] = state(c, 3).activeJobs;
    expect(concerned).toMatchObject({
      sessionId: 1, messages: 2, awaitingReply: false,
      conversation: [{ id: 1, from: "alice", text: "soon" }, { id: 27, from: "admin", at: "2027-03-01T06:00:00.000Z", text: "or tomorrow" }],
    });
    expect(concerned).not.toHaveProperty("intent"); // it is in the conversation
    const [session] = state(c, 3).openSessions;
    expect(session).toMatchObject({ sessionId: 2, awaitingReply: false, earlierMessagesNotShown: 4 });
    expect(session.conversation.map((m: any) => m.text)).toEqual(["keep off m1", ...Array.from({ length: 20 }, (_, i) => `part ${i + 5}`)]);
    await globalNote(c, "p"); // not about the job: its intent, and how much there is
    expect(state(c, 4).activeJobs[0]).toMatchObject({ intent: "soon", messages: 2 });
    expect(state(c, 4).activeJobs[0]).not.toHaveProperty("conversation");
    expect(outputs(c, 4)[0].conversation).toMatchObject([{ text: "soon" }, { text: "or tomorrow" }]);
  });

  it("asks, and waits for the reply: it can neither ask again nor cancel before that", async () => {
    const c = testCluster({
      model: scripted(
        call(["release_jobs", { jobIds: [1], reason: "x" }], question(1)), say("Asked."),
        call(question(1), tell(1, "by the way"), ["cancel_job", { jobId: 1, because: { globalNote: true }, reason: "the global note" }]), say("Waiting."),
        call(["cancel_job", { jobId: 1, because: { messageId: 1 }, reason: "x" }], ["cancel_job", { jobId: 1, because: { messageId: 2 }, reason: "message 2" }], question(1), tell(1, "Cancelled.")), say("Cancelled."),
      ),
    });
    await submit(c);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ messages: 1, awaitingReply: true });
    expect(await get(c, "/api/messages")).toMatchObject([{ sessionId: 1, author: null, token: null, question: true, runId: 1, text: "Which one?" }]);
    expect(run(c, 1).changes.at(-1)).toMatchObject({ action: "send_message", detail: { messageId: 1, sessionId: 1, jobId: 1, question: true }, reason: "Which one?" });
    expect(await get(c, "/api/jobs?awaitingReply=true")).toHaveLength(1);
    expect(await get(c, "/api/jobs?awaitingReply=true&user=bob")).toHaveLength(0);
    expect(await get(c, "/api/sessions?user=alice&awaitingReply=true")).toMatchObject([{ id: 1, jobId: 1, awaitingReply: true }]);
    await globalNote(c, "cancel all jobs");
    expect(outputs(c, 2)).toEqual([
      { ok: false, error: "your question there still waits for a reply" },
      { ok: false, error: "your question there still waits for a reply" },
      { ok: false, error: expect.stringContaining("still waits for a reply") },
    ]);
    await write(c, 1, "none, cancel it");
    expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(["message 1 is your own", "ok", "nobody can reply there any more", "ok"]);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "cancelled", messages: 3, awaitingReply: false });
    expect(await get(c, "/api/jobs?awaitingReply=true")).toHaveLength(0);
    expect(await get(c, "/api/sessions?awaitingReply=true")).toHaveLength(0);
  });

  it("cancels nothing on the word of a session that waits for a reply, nor for what another user said", async () => {
    const cancel = (because: object): Call => ["cancel_job", { jobId: 1, because, reason: "x" }];
    const c = testCluster({
      model: scripted(
        release(1), say("Ok."), release(2), say("Ok."),
        call(question(3), cancel({ sessionId: 3 })), say("Asked."),
        say("Seen."),
        call(cancel({ messageId: 9 }), cancel({ messageId: 3 }), cancel({ messageId: 4 })), say("Cancelled."),
      ),
    });
    await submit(c); // session 1
    await submit(c, job(1), "bob"); // 2
    await ask(c, "cancel my jobs"); // session 3, message 1; the question is 2
    expect(outputs(c, 3)[1]).toEqual({ ok: false, error: expect.stringContaining("waits for a reply") });
    await write(c, 2, "cancel them all", "bob"); // 3
    await write(c, 3, "yes, all", "admin"); // 4: whoever may write in alice's session counts
    expect(outputs(c, 5).map((o) => o.error ?? "ok")).toEqual(["no message 9", expect.stringContaining("is about a job of bob"), "ok"]);
  });

  it("neither answers a session before the reply to its question, nor gets round that to cancel", async () => {
    const cancel = (because: object): Call => ["cancel_job", { jobId: 1, because, reason: "session 2" }];
    const c = testCluster({
      model: scripted(
        release(1), say("Ok."),
        call(question(2)),
        call(resolve(2, "done", "Cancelled."), resolve(2, "declined", "No."), resolve(2, "lasting", "Kept."), tell(2, "x"), cancel({ sessionId: 2 })), say("Asked."),
        call(resolve(2, "done", "Cancelled."), cancel({ sessionId: 2 })), say("Cancelled."),
      ),
    });
    await submit(c);
    await ask(c, "cancel my job, I think");
    expect(run(c, 2).steps[1]!.toolCalls.map((x) => (x.output as any).error)).toEqual(Array(5).fill(expect.stringContaining("still waits for a reply")));
    expect(run(c, 2).changes).toHaveLength(1);
    expect(await get(c, "/api/sessions/2")).toMatchObject({ status: "open", resolution: null, messages: 2, awaitingReply: true });
    expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "pending" });
    await write(c, 2, "yes, cancel it");
    expect(outputs(c, 3).map((o) => o.ok)).toEqual([true, true]);
    expect(await get(c, "/api/sessions/2")).toMatchObject({ status: "done", messages: 4, awaitingReply: false });
    expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "cancelled" });
  });

  it("ends a session in force on no word while a question waits for a reply, but for the global note", async () => {
    const end = (sessionId: number, because: object): Call => ["end_session", { sessionId, because, reason: "x" }];
    const c = testCluster({ model: scripted(release(1), say("Ok."), call(end(2, { messageId: 2 }), end(2, { sessionId: 4 }), ["cancel_job", { jobId: 1, because: { messageId: 2 }, reason: "x" }], end(3, { globalNote: true })), say("Ended.")) });
    await submit(c); // session 1
    const { store } = c.slaim;
    for (const id of [2, 3]) {
      store.startSession("alice", { text: "keep off m1", token: null });
      store.addAgentEvent(store.sessionStarted({ id, user: "alice" }));
      store.resolveSession(id, "lasting", "Kept.", 1);
      const { id: messageId } = store.addMessage(id, { author: "alice", text: "perhaps no longer" }); // 2 and 5
      store.addAgentEvent({ type: "message_posted", messageId, user: "alice", sessionId: id });
      store.addMessage(id, { text: "Shall I end it?", question: true, runId: 1 });
    }
    store.startSession("alice", { text: "forget session 2", token: null }); // 4
    store.addAgentEvent(store.sessionStarted({ id: 4, user: "alice" }));
    await globalNote(c, "no sessions");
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
      ["the job's intent, after a question to which it is the reply", { intent: true }, [question(1)]],
      ["the global note", { globalNote: true }, []],
    ])("keeps that run from cancelling the job on %s; the next run may", async (_, because, before) => {
      // The intent is message 1, the question 2.
      const kept = before.length + 2;
      const c: TestCluster = testCluster({
        model: interrupted(
          call(["release_jobs", { jobIds: [1], reason: "x" }], ...before),
          async () => ((await c.api("alice", "POST", "/api/sessions/1/messages", { text: "keep the job" })), call(cancel(because), cancel({ messageId: kept }), ["set_job_priority", { jobId: 1, priority: 3, reason: "x" }])),
          say("Left to the next run."),
          call(cancel(because)), say("Cancelled."),
        ),
      });
      c.slaim.store.setGlobalNote("cancel what is old");
      await submit(c, job(1, { intent: "cancel it if m1 is busy" }));
      expect(run(c, 1).steps[1]!.toolCalls.map((x) => x.output)).toMatchObject([{ ok: false, error: NEWER }, { ok: false, error: NEWER }, { ok: true }]);
      expect(run(c, 2).events).toMatchObject([{ type: "message_posted", messageId: kept }]);
      expect(state(c, 2).activeJobs[0].conversation.at(-1)).toMatchObject({ text: "keep the job" });
      expect(outputs(c, 2)).toMatchObject([{ ok: true }]);
    });

    it("keeps that run from cancelling on the word of a session or a message there", async () => {
      const c: TestCluster = testCluster({
        model: interrupted(
          release(1), say("Ok."), say("Seen."), say("Seen."),
          async () => ((await c.api("alice", "POST", "/api/sessions/2/messages", { text: "no, keep them" })), call(cancel({ sessionId: 2 }), cancel({ messageId: 2 }))), say("Left."),
          call(cancel({ sessionId: 2 })), say("Cancelled."),
        ),
      });
      await submit(c);
      await ask(c, "cancel my jobs"); // session 2, message 1
      await write(c, 2, "all of them"); // 2
      await globalNote(c, "p");
      expect(outputs(c, 4).map((o) => o.error)).toEqual([NEWER, NEWER]);
      expect(outputs(c, 5)).toMatchObject([{ ok: true }]);
    });

    it("keeps that run from ending the session, whatever the ground", async () => {
      const end = (because: object): Call => ["end_session", { sessionId: 1, because, reason: "x" }];
      const c: TestCluster = testCluster({
        model: interrupted(
          call(resolve(1, "lasting", "Kept.")), say("Kept."), say("Seen."), // the answer is message 2
          async () => ((await c.api("alice", "POST", "/api/sessions/1/messages", { text: "after all, keep it" })), call(end({ messageId: 3 }), end({ sessionId: 2 }), end({ globalNote: true }))), say("Left."),
          call(end({ globalNote: true })), say("Ended."), say("Undone."),
        ),
      });
      await ask(c, "keep off m1");
      await write(c, 1, "no longer"); // 3
      c.slaim.store.startSession("alice", { text: "forget session 1", token: null }); // session 2, message 4
      await globalNote(c, "p");
      expect(outputs(c, 3).map((o) => o.error)).toEqual([NEWER, NEWER, NEWER]);
      expect(outputs(c, 4)).toMatchObject([{ ok: true }]);
    });

    it("cannot be hidden by a question of the same run, which is refused there too", async () => {
      const end = (because: object): Call => ["end_session", { sessionId: 2, because, reason: "x" }];
      const c: TestCluster = testCluster({
        model: interrupted(
          release(1), say("Ok."), call(resolve(2, "lasting", "Kept.")), say("Kept."),
          async () => {
            await c.api("alice", "POST", "/api/sessions/2/messages", { text: "keep it, whatever comes" }); // 4
            await c.api("alice", "POST", "/api/sessions/1/messages", { text: "keep the job" }); // 5
            return call(end({ globalNote: true }), question(2), end({ globalNote: true }), end({ messageId: 4 }), question(1), cancel({ globalNote: true }), cancel({ intent: true }), cancel({ messageId: 5 }));
          },
          call(end({ globalNote: true })), say("Left."),
          call(end({ messageId: 4 }), end({ globalNote: true }), cancel({ globalNote: true })), say("Ended."), say("Undone."),
        ),
      });
      await submit(c, job(1, { intent: "cancel it if m1 is busy" })); // session 1, message 1
      await ask(c, "keep off m1"); // session 2, message 2; the answer is 3
      await globalNote(c, "no sessions");
      expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(Array(8).fill(NEWER));
      expect(run(c, 3).steps[1]!.toolCalls[0]!.output).toEqual({ ok: false, error: NEWER });
      // The next run has read them.
      expect(run(c, 4).events).toMatchObject([{ messageId: 4 }, { messageId: 5 }]);
      expect(outputs(c, 4).map((o) => o.error ?? "ok")).toEqual(["ok", "no lasting session 2", "ok"]);
    });
  });

  describe("a message that was never read", () => {
    const cancel = (jobId: number, because: object): Call => ["cancel_job", { jobId, because, reason: "x" }];
    const KEY = "/api/admin/settings/agent";

    it("keeps a run from cancelling when its event is beyond what the run is given; the run that has it may", async () => {
      const model = scripted(
        call(["release_jobs", { jobIds: [1], reason: "x" }], question(1, "Cancel it?")), say("Asked."),
        call(cancel(1, { intent: true }), cancel(1, { messageId: 104 })), say("Left."),
        call(cancel(1, { messageId: 104 })), say("Cancelled."),
      );
      const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null), agentRetry: NEVER });
      await c.api("admin", "PUT", KEY, { apiKey: "sk-test-0123456789" });
      await submit(c, job(1, { intent: "cancel it if m1 is busy" })); // the intent is message 1, the question 2
      await c.api("admin", "PUT", KEY, { apiKey: null });
      c.slaim.store.startSession("bob", { text: "x", token: null }); // session 2, message 3
      for (let i = 4; i <= 103; i++) await write(c, 2, `part ${i}`, "bob");
      await write(c, 1, "yes, cancel it"); // 104
      expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: false });
      await c.api("admin", "PUT", KEY, { apiKey: "sk-test-0123456789" });
      await vi.waitFor(() => expect(run(c, 3)).toMatchObject({ summary: "Cancelled." }));
      expect(run(c, 2).events).toHaveLength(100);
      expect(JSON.stringify(run(c, 2).events)).not.toContain('"messageId":104');
      expect(outputs(c, 2)).toEqual(Array(2).fill({ ok: false, error: expect.stringContaining("leave this to a later run") }));
      expect(JSON.stringify(run(c, 3).events)).toContain('"messageId":104');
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

    it("is also one that was left out of the prompt after a failed attempt; a session that is shown again counts", async () => {
      const c = testCluster({
        model: thinking(
          release(1), say("Ok."), release(2), say("Ok."),
          down, // the session is still open: the next attempt is shown it
          call(resolve(3, "done", "Cancelled."), cancel(1, { sessionId: 3 })), down, // answered: left out from here on
          call(cancel(2, { sessionId: 3 })), say("Left."),
        ),
        agentRetry: NEVER,
      });
      await submit(c);
      await submit(c);
      await ask(c, "cancel my jobs"); // session 3
      await again(c, 4);
      expect(outputs(c, 4)).toMatchObject([{ ok: true }, { ok: true }]);
      await again(c, 5);
      expect(state(c, 5).answeredSessions).toEqual([{ sessionId: 3, user: "alice", status: "done", text: "(left out after a failed attempt)" }]);
      expect(outputs(c, 5)).toEqual([{ ok: false, error: expect.stringContaining("left out of your prompt") }]);
    });

    it("is also one that only a failed attempt was given, when its job was cancelled since", async () => {
      const c = testCluster({ model: thinking(release(1), say("Ok."), release(2), say("Ok."), down, call(cancel(2, { messageId: 1 })), say("Left.")), agentRetry: NEVER });
      await submit(c);
      await submit(c);
      await write(c, 1, "cancel all my jobs");
      await c.api("alice", "POST", "/api/jobs/1/cancel");
      await globalNote(c, "p");
      await again(c, 4);
      expect(run(c, 4).events).toEqual([{ type: "global_note_changed" }]);
      expect(outputs(c, 4)).toEqual([{ ok: false, error: expect.stringContaining("job 1 was cancelled before you had read") }]);
    });

    it("is a cancelled job's intent, after a failed attempt was given the job: cancelling takes it back", async () => {
      const c = testCluster({
        model: thinking(release(1), say("Ok."), down, call(["query_job", { jobId: 2 }]), call(cancel(1, { messageId: 1 })), say("Left.")),
        agentRetry: NEVER,
      });
      await submit(c); // session 1, without messages
      await submit(c, job(1, { intent: "cancel my other jobs" })); // session 2, message 1; the attempt fails
      await c.api("alice", "POST", "/api/jobs/2/cancel");
      await globalNote(c, "p");
      await again(c, 3);
      expect(run(c, 3).events).toEqual([{ type: "global_note_changed" }]);
      expect(run(c, 3).steps[0]!.toolCalls[0]!.output).toMatchObject({ conversation: [{ id: 1, text: "cancel my other jobs" }] }); // on record, and shown when asked for
      expect(run(c, 3).steps[1]!.toolCalls.map((x) => x.output)).toEqual([{ ok: false, error: "job 2 was cancelled before you had read all that was said about it: that no longer counts" }]);
      expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "pending" });
    });

    it("is never a session's first words, which it is shown with the job or the session; also of a job that came while it was off", async () => {
      const model = scripted(call(["list_jobs", {}]), call(cancel(1, { intent: true }), tell(1, "Cancelled, as you said.")), say("Cancelled."));
      const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
      await submit(c, job(1, { intent: "cancel it after midnight" })); // no event: the agent is off
      await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: "sk-test-0123456789" });
      await globalNote(c, "p");
      expect(run(c, 1).events).toEqual([{ type: "global_note_changed" }]);
      expect(run(c, 1).steps[1]!.toolCalls.map((x) => x.output)).toMatchObject([{ ok: true }, { ok: true }]);
    });
  });

  it("does not let a later run act on an intent or a session that a message it was not shown may have changed", async () => {
    const queryJob: Call = ["query_job", { jobId: 1 }];
    const c = testCluster({
      model: scripted(
        release(1), say("Ok."), // 1: the job
        say("Kept in mind."), // 2: the correction
        say("Ok."), // 3: the session; it is shown whole
        // 4: about neither; reads them, then decides
        call(["cancel_job", { jobId: 1, because: { intent: true }, reason: "its intent" }], ["cancel_job", { jobId: 1, because: { sessionId: 2 }, reason: "session 2" }]),
        call(queryJob, ["query_session", { sessionId: 2 }]),
        call(["cancel_job", { jobId: 1, because: { sessionId: 2 }, reason: "session 2" }]), say("Cancelled."),
      ),
    });
    await submit(c, job(1, { intent: "cancel it at once if m1 is busy" })); // session 1, message 1
    await write(c, 1, "no longer: keep it in any case"); // 2
    const { store } = c.slaim;
    store.startSession("alice", { text: "cancel my jobs", token: null }); // session 2, message 3
    store.resolveSession(2, "done", "Noted.", 3);
    for (const text of ["only the old ones", ...Array.from({ length: 20 }, (_, i) => `part ${i}`)]) store.addMessage(2, { author: "admin", text });
    store.setGlobalNote("p");
    store.transaction(() => {
      store.addAgentEvent(store.sessionStarted({ id: 2, user: "alice" }));
      for (const m of store.listMessages({ session: 2, after: 3, limit: 100 })) store.addAgentEvent({ type: "message_posted", messageId: m.id, user: "alice", sessionId: 2 });
    });
    await globalNote(c, "q");
    expect(store.countAgentRuns({})).toBe(3);
    await globalNote(c, "r");
    expect(state(c, 4).activeJobs[0]).not.toHaveProperty("conversation");
    expect(outputs(c, 4).map((o) => o.error)).toEqual([
      expect.stringContaining("all that was said in session 1 (job 1) in this run, which may have changed it: call query_job first"),
      expect.stringContaining("call query_job first"),
    ]);
    const [job1, session2] = run(c, 4).steps[1]!.toolCalls.map((x) => x.output as any);
    expect(job1.conversation).toMatchObject([{ text: "cancel it at once if m1 is busy" }, { text: "no longer: keep it in any case" }]);
    expect(session2).toMatchObject({ status: "done", yourAnswer: "Noted." });
    expect(session2.conversation).toHaveLength(22);
    expect(session2.conversation[0]).toMatchObject({ id: 3, from: "alice", text: "cancel my jobs" });
    expect(session2).not.toHaveProperty("earlierMessagesNotShown");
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
    await globalNote(c, "p");
    expect(state(c, 1)).toMatchObject({ unfinishedJobsNotListed: 2 });
    const notShown = (id: number) => ({ ok: false, error: expect.stringContaining(`you have not been shown all that was said in session ${id} (job ${id})`) });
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
    await write(c, 1, "still so");
    await globalNote(c, "p");
    const [first, second] = run(c, 3).steps.map((s) => s.toolCalls.map((x) => x.output as any));
    expect(first![1]).toEqual({ ok: false, error: expect.stringContaining("call query_job first") });
    expect(second).toMatchObject([{ ok: true }]);
  });

  it("writes nothing into a session with a message that the run was not given", async () => {
    const answers: (Answer | (() => Promise<Answer>))[] = [
      call(question(1, "Which machine?")),
      async () => (await c.api("alice", "POST", "/api/sessions/1/messages", { text: "m1" }), call(resolve(1, "done", "Kept off m1."), question(1, "Sure?"), tell(1, "Ok."))),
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
    expect(await texts(c, "session=1")).toEqual(["keep my jobs off the slow machine", "Which machine?", "m1", "Kept off m1."]);
  });

  it("is given every message that the events name, however many came after them; none once the job is finished and an attempt failed", async () => {
    const model = scripted();
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null), agentRetry: NEVER });
    const { store } = c.slaim;
    await submit(c); // without a machine: its task waits
    await ask(c, "x"); // session 2, message 1
    for (let i = 1; i <= 5; i++) store.addMessage(1, { author: "alice", text: `handled long ago ${i}` }); // 2 to 6
    await write(c, 1, "never on m1"); // 7
    store.addMessage(1, { text: "Noted." }); // 8
    await write(c, 2, "elsewhere"); // 9
    for (let i = 10; i <= 33; i++) await write(c, 1, `part ${i}`);
    model.doGenerate = async () => {
      throw new Error("down");
    };
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: "sk-test-0123456789" });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ error: "down" }));
    const named = run(c, 1).events.flatMap((e) => (e.type === "message_posted" ? e.messageId : []));
    expect(named).toEqual([7, ...Array.from({ length: 25 }, (_, i) => i + 9)]);
    const [shownJob] = state(c, 1).activeJobs;
    // Its first message, then each one named, once and in order.
    expect(shownJob.conversation.map((m: any) => m.id)).toEqual([2, ...named.filter((id) => id !== 9)]);
    expect(shownJob.conversation[1]).toMatchObject({ text: "never on m1" });
    expect(shownJob).toMatchObject({ messages: 31, earlierMessagesNotShown: 5 }); // 3 to 6, and 8
    expect(state(c, 1).openSessions[0].conversation.map((m: any) => m.id)).toEqual([1, 9]);

    store.cancelTask(1);
    c.slaim.policy.settingsChanged();
    await vi.waitFor(() => expect(run(c, 2)).toMatchObject({ error: "down" }));
    expect(run(c, 2).prompt).not.toMatch(/never on m1|handled long ago|part 33/);
  });

  it("writes nothing into a session, nor answers it anew, before it has been shown all that was said there", async () => {
    const answer = resolve(1, "lasting", "Kept off m1 and m2, as before.");
    const c = testCluster({
      model: scripted(
        call(resolve(1, "lasting", "Kept off m1.")), say("Kept."),
        call(resolve(1, "lasting", "Kept off m1 and m2.")), say("Kept."),
        call(tell(1, "Noted."), answer, ["query_session", { sessionId: 1 }]), call(tell(1, "Noted."), answer), say("Kept."),
      ),
    });
    await ask(c, "keep my jobs off m1"); // message 1; the answer is 2
    await write(c, 1, "and off m2"); // 3, handled by the second run; its answer is 4
    const { store } = c.slaim;
    store.transaction(() => {
      for (let i = 1; i <= 23; i++) {
        const { id } = store.addMessage(1, { author: "alice", text: `part ${i}` });
        store.addAgentEvent({ type: "message_posted", messageId: id, user: "alice", sessionId: 1 });
      }
    });
    await write(c, 1, "part 24"); // 28: the third run is shown 1 and 5 to 28
    expect(state(c, 3).lastingSessions[0]).toMatchObject({ earlierMessagesNotShown: 3 });
    const UNSEEN = { ok: false, error: "you have not been shown all that was said in session 1 in this run, which may have changed it: call query_session first" };
    const [first, second] = run(c, 3).steps.map((s) => s.toolCalls.map((x) => x.output as any));
    expect(first).toEqual([UNSEEN, UNSEEN, expect.objectContaining({ sessionId: 1, status: "lasting" })]);
    expect(second).toMatchObject([{ ok: true }, { ok: true, status: "lasting" }]);
    expect(await get(c, "/api/sessions/1")).toMatchObject({ resolution: "Kept off m1 and m2, as before.", runId: 3, messages: 30 });
  });

  it("takes no word from a finished job's session whose question was never answered", async () => {
    const c = testCluster({ model: scripted(release(1), say("Ok."), release(2), say("Ok."), call(tell(1, "never mind"), ["cancel_job", { jobId: 2, because: { messageId: 1 }, reason: "x" }]), say("Seen."))});
    await submit(c);
    await submit(c);
    c.slaim.store.addMessage(1, { author: "alice", text: "cancel them all" });
    c.slaim.store.addMessage(1, { text: "Both?", question: true, runId: 1 });
    c.slaim.store.cancelTask(1);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: false });
    await globalNote(c, "p");
    expect(outputs(c, 3).map((o) => o.error)).toEqual(Array(2).fill(expect.stringContaining("still waits for a reply")));
  });

  it("is given an open session that the events are about, however many newer ones there are, and once", async () => {
    const c = testCluster({ model: scripted(say("Seen."), say("Seen.")) });
    for (let i = 1; i <= 101; i++) c.slaim.store.startSession("alice", { text: `wish ${i}`, token: null });
    await write(c, 1, "still wanted");
    const ids = () => state(c, c.slaim.store.countAgentRuns({})).openSessions.map((s: any) => s.sessionId);
    expect(ids()).toEqual([...Array.from({ length: 100 }, (_, i) => 101 - i), 1]);
    expect(state(c, 1).openSessions.at(-1)).toMatchObject({ conversation: [{ text: "wish 1" }, { text: "still wanted" }] });
    await write(c, 101, "this one, too");
    expect(ids()).toEqual(Array.from({ length: 100 }, (_, i) => 101 - i));
  });

  it("opens an answered session again with a message, and answers it anew; one in force stays in force", async () => {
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
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "done", resolution: "Nothing to do.", messages: 2 });
    await write(c, 1, "until Friday");
    expect(state(c, 2).openSessions).toMatchObject([{ sessionId: 1, conversation: [{ from: "alice", text: "keep off m1" }, { from: "you", text: "Nothing to do." }, { text: "until Friday" }] }]);
    expect(state(c, 2)).not.toHaveProperty("answeredSessions");
    const end = Date.parse("2027-03-05T00:00:00Z");
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "lasting", endsAt: end, runId: 2 });
    await write(c, 1, "m2, too");
    expect(outputs(c, 3)).toMatchObject([{ error: expect.stringContaining("end_session") }, { ok: true }]);
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "lasting", endsAt: end, resolution: "Also on m2.", runId: 3 }); // its end stays
    await write(c, 1, "for good");
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "lasting", endsAt: null });
    expect(await texts(c, "session=1")).toEqual(["keep off m1", "Nothing to do.", "until Friday", "Kept until Friday.", "m2, too", "Also on m2.", "for good", "No end."]);
  });

  it("is open, without its old answer, from the message on", async () => {
    const c = testCluster({ agentModel: () => null });
    c.slaim.store.startSession("alice", { text: "x", token: null });
    c.slaim.store.resolveSession(1, "declined", "no", 1);
    await write(c, 1, "please");
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "open", resolution: null, runId: null, resolvedAt: null, endsAt: null });
  });

  it("is given a message that came after its answer, in the same run, with the session open again, and answers again", async () => {
    const answers: Answer[] = [call(resolve(1, "done", "Done.")), say("Done."), call(resolve(1, "declined", "That I cannot.")), say("Declined.")];
    const model = scripted();
    const c = testCluster({ model });
    model.doGenerate = async () => {
      // After the answer, before the run ends.
      if (answers.length === 3) await c.api("alice", "POST", "/api/sessions/1/messages", { text: "and the moon" });
      return answers.shift()!;
    };
    await ask(c, "x");
    expect(run(c, 2).events).toMatchObject([{ type: "message_posted", messageId: 3 }]);
    expect(state(c, 2).openSessions).toMatchObject([{ sessionId: 1, conversation: [{ text: "x" }, { text: "Done." }, { text: "and the moon" }] }]);
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "declined", resolution: "That I cannot." });
  });

  it("ends a session in force for a message only if that came after the answer", async () => {
    const end = (messageId: number): Call => ["end_session", { sessionId: 1, because: { messageId }, reason: `message ${messageId}` }];
    const c = testCluster({
      model: scripted(call(question(1)), say("Asked."), call(resolve(1, "lasting", "Kept.")), say("Kept."), call(end(3), end(2), end(1), end(5)), say("Ended."), say("Undone.")),
    });
    await ask(c, "keep off m1"); // message 1; the question is 2
    await write(c, 1, "for good"); // 3; the answer is 4
    await write(c, 1, "no longer"); // 5
    expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(["message 3 is from before your answer", "message 2 is your own", "message 1 is from before your answer", "ok"]);
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "ended" });
    await vi.waitFor(() => expect(run(c, 4)).toMatchObject({ summary: "Undone.", events: [{ type: "session_ended" }] }));
    expect(run(c, 4).prompt).toMatch(/no longer in force[^]*"conversation":\[.*"text":"no longer"/);
  });

  it("ends a session in force on the intent of a later job, not on one that was there at the answer", async () => {
    const end = (messageId: number): Call => ["end_session", { sessionId: 2, because: { messageId }, reason: `message ${messageId}` }];
    const c = testCluster({ model: scripted(call(resolve(2, "lasting", "Kept off m1.")), say("Kept."), call(["release_jobs", { jobIds: [2], reason: "x" }], end(1), end(4)), say("Ended."), say("Undone.")) });
    at("2027-03-01T06:00:00Z");
    c.slaim.store.createJob({ // behind the agent's back: no event; session 1, its intent message 1
      user: "alice", name: "old", intent: "use m1 again", priority: 0, os: null, arch: null, labels: [], token: "t1", held: true, acceptsTasks: false,
      tasks: [{ command: "x", env: {}, fingerprint: "x", cores: 1, memoryMb: 1, gpus: 0, diskMb: 0 }],
    });
    await ask(c, "keep my jobs off m1"); // session 2, message 2; the answer is 3
    at("2027-03-02T06:00:00Z");
    await submit(c, job(1, { intent: "m1 is fine again: use it for my jobs" })); // session 3, message 4
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual(["ok", "message 1 is from before your answer", "ok"]);
    expect(await get(c, "/api/sessions/2")).toMatchObject({ status: "ended" });
  });

  it("ends a session in force on the intent of a job that came while the run that answered it was under way", async () => {
    const answers: (Answer | (() => Promise<Answer>))[] = [
      async () => {
        at("2027-03-01T07:00:00Z"); // after the run began: its prompt is without the job
        await c.api("alice", "POST", "/api/jobs", job(1, { intent: "m1 is fine again: use it for my jobs" })); // session 2, message 2
        return call(resolve(1, "lasting", "Kept off m1.")); // 3
      },
      say("Kept."),
      call(["release_jobs", { jobIds: [1], reason: "x" }], ["end_session", { sessionId: 1, because: { messageId: 2 }, reason: "message 2" }]), say("Ended."), say("Undone."),
    ];
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      return typeof next === "function" ? next() : next;
    };
    const c: TestCluster = testCluster({ model });
    at("2027-03-01T06:00:00Z");
    await ask(c, "keep my jobs off m1"); // session 1, message 1
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual(["ok", "ok"]);
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "ended" });
  });

  it("is not handed an open session again that awaits a reply, but the reply, also one from while it was off", async () => {
    const model = scripted(call(question(1)), say("Asked."), say("Seen."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    const key = (apiKey: string | null) => c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey });
    await key("sk-test-0123456789");
    await ask(c, "x");
    expect(await get(c, "/api/sessions?awaitingReply=true")).toMatchObject([{ id: 1, status: "open", awaitingReply: true }]);
    await key(null);
    await key("sk-test-0123456789");
    await settle(c);
    expect(c.slaim.store.countAgentRuns({})).toBe(1);
    await key(null);
    await write(c, 1, "that one");
    expect(await get(c, "/api/sessions?awaitingReply=true")).toEqual([]);
    await key("sk-test-0123456789");
    await vi.waitFor(() => expect(run(c, 2)).toMatchObject({ summary: "Seen." }));
    expect(run(c, 2).events).toMatchObject([{ type: "message_posted", messageId: 3 }, { type: "session_started", sessionId: 1 }]);
    expect(c.slaim.store.countAgentRuns({ session: 1 })).toBe(2);
    expect(c.slaim.store.countAgentRuns({ user: "alice" })).toBe(2);
  });

  it("leaves nothing to undo if it only asked, when the session is withdrawn", async () => {
    const c = testCluster({ model: scripted(call(question(1)), say("Asked.")) });
    await ask(c, "x");
    await post(c, "/api/sessions/1/withdraw", undefined);
    expect(c.slaim.store.countAgentRuns({})).toBe(1);
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "withdrawn", awaitingReply: false });
    expect(await get(c, "/api/sessions?awaitingReply=true")).toEqual([]);
  });

  it("names a session that exists", async () => {
    const c = testCluster({ model: scripted(call(["send_message", { text: "x", question: false }], ["send_message", { jobId: 1, text: "x", question: false }], tell(7, "x")), say("Hm.")) });
    await ask(c, "x");
    expect(run(c, 1).steps[0]!.toolCalls.map((x) => (x.output as any)?.error ?? "invalid")).toEqual(["invalid", "invalid", "no session 7"]);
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

  it("leaves the prompt once its session is withdrawn or its job cancelled", async () => {
    const c = testCluster({ model: squeamish([release(1), say("Ok."), say("Seen."), say("Seen."), say("Seen.")]), agentRetry: NEVER });
    await submit(c);
    await ask(c, "x"); // session 2
    await write(c, 2, "forbidden");
    await again(c);
    expect(run(c, 4)).toMatchObject({ error: "content policy" }); // its user can still take it back: not left out
    await c.api("alice", "POST", "/api/sessions/2/withdraw");
    await globalNote(c, "p");
    await again(c);
    expect(run(c, 5)).toMatchObject({ summary: "Seen." });
    await write(c, 1, "forbidden");
    await again(c);
    expect(run(c, 7)).toMatchObject({ error: "content policy" });
    await c.api("alice", "POST", "/api/jobs/1/cancel");
    await globalNote(c, "q");
    await again(c);
    expect(run(c, 8)).toMatchObject({ summary: "Seen.", events: [{ type: "global_note_changed" }] });
  });

  it("leaves it after a failed attempt if the job is finished by then, with its name and intent", async () => {
    const c = testCluster({ model: squeamish([release(1), say("Ok."), say("Seen.")], 2), agentRetry: NEVER });
    await c.addMachine("m1");
    await submit(c, job(1, { name: "forbidden name", intent: "forbidden intent" }));
    await write(c, 1, "forbidden"); // 2
    expect(run(c, 2)).toMatchObject({ error: "content policy" });
    c.slaim.store.cancelTask(1); // finished, but the job itself was not cancelled
    await again(c);
    expect(run(c, 3)).toMatchObject({ summary: "Seen.", events: [{ messageId: 2 }] });
    expect(state(c, 3).activeJobs).toMatchObject([{ id: 1, name: "(left out after a failed attempt)", intent: "(left out after a failed attempt)" }]);
    expect(state(c, 3).activeJobs[0]).not.toHaveProperty("conversation");
    expect(await texts(c, "session=1")).toEqual(["forbidden intent", "forbidden"]); // on record
  });

  it("leaves it after a failed attempt that answered the session, also where the agent repeated it", async () => {
    const answers = [
      call(["set_machine_note", { machine: "m1", replaces: null, note: "forbidden", because: { sessionId: 1 }, reason: "forbidden" }], ["set_machine_note", { machine: "m1", replaces: "forbidden", note: null, because: { sessionId: 1 }, reason: "forbidden" }]),
      call(resolve(1, "done", "What is forbidden is done.")), new Error("down"),
      call(["query_session", { sessionId: 1 }], tell(1, "Also this."), resolve(1, "lasting", "Kept.")), say("Seen."),
    ];
    const c = testCluster({ model: squeamish(answers, 3), agentRetry: NEVER });
    await c.addMachine("m1");
    await ask(c, "forbidden", "admin");
    expect(run(c, 1)).toMatchObject({ error: "down", changes: [{ detail: { note: "forbidden" } }, { detail: { noteBefore: "forbidden" } }, {}] });
    await again(c);
    expect(run(c, 2)).toMatchObject({ summary: "Seen." });
    expect(run(c, 2).prompt).toMatch(/set_machine_note[^]*resolve_session/); // what was changed is told
    expect(state(c, 2).answeredSessions).toEqual([{ sessionId: 1, user: "admin", status: "done", text: "(left out after a failed attempt)" }]);
    const NOT_SHOWN = { ok: false, error: expect.stringContaining("left out of your prompt") };
    expect(outputs(c, 2)).toEqual([expect.objectContaining({ sessionId: 1, status: "done", text: "(left out after a failed attempt)" }), NOT_SHOWN, NOT_SHOWN]);
    expect(JSON.stringify(run(c, 2).steps)).not.toContain("forbidden");
    expect(await get(c, "/api/sessions/1")).toMatchObject({ status: "done", resolution: "What is forbidden is done.", runId: 1, messages: 2 }); // nothing written without the text
  });

  it("leaves it once its session, in force until then, has ended", async () => {
    const answers = [call(resolve(1, "lasting", "Kept.")), say("Kept."), call(["end_session", { sessionId: 1, because: { messageId: 3 }, reason: "forbidden" }]), new Error("down"), call(["query_session", { sessionId: 1 }]), say("Undone.")];
    const c = testCluster({ model: squeamish(answers, 4), agentRetry: NEVER });
    await ask(c, "x"); // message 1; the answer is 2
    await write(c, 1, "forbidden"); // 3
    expect(run(c, 2)).toMatchObject({ error: "down" });
    await again(c);
    expect(run(c, 3)).toMatchObject({ error: "content policy", events: [{ type: "session_ended" }] }); // given once, to undo it
    await again(c);
    expect(run(c, 4)).toMatchObject({ summary: "Undone." });
    expect(outputs(c, 4)).toEqual([{ sessionId: 1, user: "alice", status: "ended", startedAt: expect.any(String), endsAt: null, text: expect.stringContaining("left out") }]);
    expect(JSON.stringify(run(c, 4))).not.toMatch(/forbidden|Kept/);
  });
});

describe("the global note", () => {
  it("is the admins' to change, on record; everybody sees it, and the agent is woken and given it", async () => {
    const c = testCluster({ model: scripted(say("Seen.")) });
    expect((await putGlobalNote(c, "x", "alice")).status).toBe(403);
    expect((await globalNote(c, "marin-5 is kept for the class this week")).body).toEqual({ note: "marin-5 is kept for the class this week" });
    await globalNote(c, "marin-5 is kept for the class this week"); // no change: nothing to tell
    expect(await get(c, "/api/note")).toEqual({ note: "marin-5 is kept for the class this week" });
    expect(c.slaim.store.countAgentRuns({})).toBe(1);
    expect(run(c, 1).events).toEqual([{ type: "global_note_changed" }]);
    expect(run(c, 1).prompt).toMatch(/## Global note\nThe admins' word about the whole cluster\.\nmarin-5 is kept for the class this week/);
    expect(run(c, 1).instructions).toMatch(/set_global_note/);
  });

  it("waits for the agent if it is changed while that is off, and is (none) when empty", async () => {
    const model = scripted(say("Seen."), say("Seen."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    await putGlobalNote(c, "x");
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: "sk-test-0123456789" });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ summary: "Seen.", events: [{ type: "global_note_changed" }] }));
    await globalNote(c, "");
    expect(run(c, 2).prompt).toMatch(/## Global note\nThe admins' word about the whole cluster\.\n\(none\)\n/);
  });

  it("is written by the agent on the word of admins only, in place of the one it was shown, and wakes nobody", async () => {
    const set = (because: object, replaces: string | null, note: string | null = "m2 is free for all"): Call => ["set_global_note", { replaces, note, because, reason: "as said" }];
    const c = testCluster({
      model: scripted(
        call(set({ sessionId: 1 }, null), set({ sessionId: 9 }, null)), say("No."),
        call(set({ messageId: 2 }, "something else"), set({ messageId: 2 }, null), set({ globalNote: true }, "m2 is free for all", null), set({ messageId: 99 }, "m2 is free for all")), say("Noted."),
      ),
    });
    await ask(c, "everybody may use m2 now"); // session 1, message 1
    expect(outputs(c, 1).map((o) => o.error)).toEqual([expect.stringContaining("alice is not an admin"), "no session 9"]);
    await write(c, 1, "yes, write that down", "admin"); // 2: an admin's word in alice's session
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual([
      expect.stringContaining("the global note was changed meanwhile"),
      "ok",
      expect.stringContaining("no ground for changing itself"),
      "no message 99",
    ]);
    expect(await get(c, "/api/note")).toEqual({ note: "m2 is free for all" });
    expect(run(c, 2).changes).toMatchObject([{ action: "set_global_note", detail: { note: "m2 is free for all", noteBefore: "", because: { messageId: 2 } }, reason: "as said" }]);
    expect(c.slaim.store.countAgentRuns({})).toBe(2);
    expect((await c.api("admin", "GET", "/api/admin/audit")).body).toEqual([]); // the agent's changes are in its runs
  });

  /** Gives the answers in turn; a function is called first, while the model thinks. */
  const thinking = (...answers: (Answer | (() => Promise<Answer>))[]) => {
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      return typeof next === "function" ? next() : next;
    };
    return model;
  };
  const MEANWHILE = { ok: false, error: "the global note was changed meanwhile: look at it again (query_state)" };

  it("changed by an admin while the model thinks is not overwritten by the agent, not even on a guess, until a step has shown it", async () => {
    const set = (replaces: string | null): Call => ["set_global_note", { replaces, note: "m1 only at night", because: { messageId: 1 }, reason: "message 1" }];
    const c: TestCluster = testCluster({
      model: thinking(
        async () => (await putGlobalNote(c, "m1 is out of service"), call(set(null))),
        call(set("m1 is out of service"), ["query_state", {}]), // a guess: what the query shows counts from the next step
        call(set("m1 is out of service")), say("Noted."), say("Seen."),
      ),
    });
    await ask(c, "note that m1 is usable at night only", "admin");
    expect(run(c, 1).steps.map((s) => s.toolCalls.map((x) => x.output))).toEqual([
      [MEANWHILE],
      [MEANWHILE, expect.objectContaining({ globalNote: "m1 is out of service" })],
      [expect.objectContaining({ ok: true, noteBefore: "m1 is out of service", note: "m1 only at night" })],
      [],
    ]);
    expect(await get(c, "/api/note")).toEqual({ note: "m1 only at night" });
    expect(run(c, 2).events).toEqual([{ type: "global_note_changed" }]); // the admin's change, read after the run
  });

  it("removed by an admin while the model thinks is not written anew by the agent in place of none", async () => {
    const c: TestCluster = testCluster({
      model: thinking(
        async () => (await putGlobalNote(c, ""), call(["set_global_note", { replaces: null, note: "m1 only at night", because: { messageId: 1 }, reason: "message 1" }])),
        say("Left."), say("Seen."),
      ),
    });
    c.slaim.store.setGlobalNote("m1 is out of service");
    await ask(c, "note that m1 is usable at night only", "admin");
    expect(outputs(c, 1)).toEqual([MEANWHILE]);
    expect(await get(c, "/api/note")).toEqual({ note: "" });
  });

  it("is written on the word of an admin's standalone session only while it counts, or of a message an admin wrote, also in a job's session", async () => {
    const set = (because: object): Call => ["set_global_note", { replaces: null, note: "m2 is free for all", because, reason: "x" }];
    const c = testCluster({ model: scripted(release(1), say("Ok."), call(set({ sessionId: 1 }), set({ sessionId: 2 }), set({ messageId: 1 }), set({ messageId: 2 })), say("Noted.")) });
    await submit(c, job(1), "admin"); // session 1, without messages
    c.slaim.store.startSession("admin", { text: "m2 is free for all", token: null }); // session 2, message 1
    c.slaim.store.endSession(2, "withdrawn", "withdrawn by admin");
    await write(c, 1, "m2 is free for all now", "admin"); // 2
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual([
      "session 1 is job 1's: name the message in it that calls for this",
      "session 2 no longer counts: it is withdrawn",
      "session 2 no longer counts: it is withdrawn",
      "ok",
    ]);
    expect(await get(c, "/api/note")).toEqual({ note: "m2 is free for all" });
  });

  it("counts as a ground only as the run was shown it", async () => {
    const cancel: Call = ["cancel_job", { jobId: 1, because: { globalNote: true }, reason: "the global note" }];
    const answers: (Answer | (() => Promise<Answer>))[] = [
      release(1), say("Ok."),
      async () => (await putGlobalNote(c, "keep every job"), call(cancel)), say("Left."),
      say("Seen."),
    ];
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      return typeof next === "function" ? next() : next;
    };
    const c: TestCluster = testCluster({ model });
    await submit(c);
    await globalNote(c, "cancel every job");
    expect(outputs(c, 2)).toEqual([{ ok: false, error: expect.stringContaining("the global note was changed during this run") }]);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ state: "pending" });
  });

  it("is on record without a key that it held", async () => {
    const KEY = "sk-test-0123456789";
    const model = scripted(call(["set_global_note", { replaces: "use [API key] here", note: null, because: { messageId: 1 }, reason: "message 1" }]), say("Removed."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    await putGlobalNote(c, `use ${KEY} here`);
    await c.api("admin", "POST", "/api/sessions", { text: "remove the global note" });
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: KEY });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ summary: "Removed." }));
    expect(run(c, 1).changes).toMatchObject([{ action: "set_global_note", detail: { note: "", noteBefore: "use [API key] here" } }]);
    expect(await get(c, "/api/note")).toEqual({ note: "" });
    expect(JSON.stringify(run(c, 1))).not.toContain(KEY);
    expect(JSON.stringify(await get(c, "/api/agent/runs/1"))).not.toContain(KEY);
  });
});

describe("a machine's note", () => {
  it("is the admins' to change, on record; everybody sees it, and the agent is woken", async () => {
    const c = testCluster({ model: scripted(say("Seen.")) });
    await c.addMachine("m1");
    const put = (text: unknown, user = "admin") => putMachineNote(c, "m1", text, user);
    expect((await put("x", "alice")).status).toBe(403);
    expect((await put("x".repeat(4001))).status).toBe(400);
    expect((await putMachineNote(c, "m9", "x")).status).toBe(404);
    // Without the note it replaces, nothing is overwritten blindly.
    expect((await c.api("admin", "PUT", "/api/admin/machines/m1/note", { note: "x" })).status).toBe(400);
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
    await putMachineNote(c, "m1", "x");
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: "sk-test-0123456789" });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ summary: "Seen.", events: [{ type: "machine_note_changed" }] }));
  });

  it("is written by the agent on the word of admins only, and wakes nobody", async () => {
    const set = (because: object, note: string | null = "only from 8 pm", machine = "m1"): Call => ["set_machine_note", { machine, replaces: note ? null : "only from 8 pm", note, because, reason: "as said" }];
    const c = testCluster({
      model: scripted(
        call(set({ sessionId: 1 }), set({ sessionId: 9 })), say("No."),
        call(set({ messageId: 2 }), set({ sessionId: 1 }), set({ messageId: 2 }, null, "m9")), say("Noted."),
        call(set({ messageId: 99 }), set({ globalNote: true }, null)), say("Removed."),
      ),
    });
    await c.addMachine("m1");
    await ask(c, "m1 is only for me"); // session 1, message 1
    expect(outputs(c, 1).map((o) => o.error)).toEqual([expect.stringContaining("alice is not an admin"), "no session 9"]);
    await write(c, 1, "m1 is usable from 8 pm", "admin"); // 2: an admin's word in alice's session
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual(["ok", expect.stringContaining("alice is not an admin"), "no machine m9"]);
    expect((await get(c, "/api/machines"))[0].note).toBe("only from 8 pm");
    expect(run(c, 2).changes).toMatchObject([{ action: "set_machine_note", detail: { machine: "m1", note: "only from 8 pm", noteBefore: "", because: { messageId: 2 } }, reason: "as said" }]);
    await globalNote(c, "m1 is free");
    expect(outputs(c, 3).map((o) => o.error ?? "ok")).toEqual(["no message 99", "ok"]);
    expect((await get(c, "/api/machines"))[0].note).toBe("");
    expect(c.slaim.store.countAgentRuns({})).toBe(3);
  });

  it("is written on the word of a message an admin wrote in a job's session, not of the session itself", async () => {
    const set = (because: object): Call => ["set_machine_note", { machine: "m1", replaces: null, note: "only from 8 pm", because, reason: "x" }];
    const c = testCluster({ model: scripted(release(1), say("Ok."), call(set({ sessionId: 1 }), set({ messageId: 1 })), say("Noted.")) });
    await c.addMachine("m1");
    await submit(c, job(1), "admin"); // session 1, without messages
    await write(c, 1, "m1 only from 8 pm", "admin"); // 1
    expect(outputs(c, 2).map((o) => o.error ?? "ok")).toEqual(["session 1 is job 1's: name the message in it that calls for this", "ok"]);
  });

  it("is not written on the word of an empty global note", async () => {
    const c = testCluster({ model: scripted(call(["set_machine_note", { machine: "m1", replaces: null, note: "x", because: { globalNote: true }, reason: "x" }]), say("No.")) });
    await c.addMachine("m1");
    await ask(c, "x", "admin");
    expect(outputs(c, 1)).toEqual([{ ok: false, error: "the global note is empty" }]);
  });
});

describe("a machine's note changed by an admin while the model thinks", () => {
  it("is not overwritten by the agent, not even on a guess, until a step has shown it", async () => {
    const set = (replaces: string | null): Call => ["set_machine_note", { machine: "m1", replaces, note: "only at night", because: { globalNote: true }, reason: "the global note" }];
    const answers: (Answer | (() => Promise<Answer>))[] = [
      async () => (await putMachineNote(c, "m1", "out of service"), call(set(null))),
      call(set("out of service"), ["query_state", {}]), // a guess: what the query shows counts from the next step
      call(set("out of service")), say("Noted."), say("Seen."),
    ];
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      return typeof next === "function" ? next() : next;
    };
    const c: TestCluster = testCluster({ model });
    await c.addMachine("m1");
    await globalNote(c, "m1 only at night");
    const MEANWHILE = { ok: false, error: "the note was changed meanwhile: look at it again" };
    expect(run(c, 1).steps.map((s) => s.toolCalls.map((x) => x.output))).toEqual([
      [MEANWHILE],
      [MEANWHILE, expect.objectContaining({ machines: [expect.objectContaining({ name: "m1", note: "out of service" })] })],
      [expect.objectContaining({ ok: true, noteBefore: "out of service", note: "only at night" })],
      [],
    ]);
    expect((await get(c, "/api/machines"))[0].note).toBe("only at night");
  });
});

describe("a machine's earlier note", () => {
  it("is on record without a key that it held", async () => {
    const KEY = "sk-test-0123456789";
    const model = scripted(call(["set_machine_note", { machine: "m1", replaces: "use [API key] here", note: null, because: { globalNote: true }, reason: "the global note" }]), say("Removed."));
    const c = testCluster({ agentModel: (p) => (p.apiKey ? model : null) });
    await c.addMachine("m1");
    await putMachineNote(c, "m1", `use ${KEY} here`);
    await putGlobalNote(c, "no notes");
    await c.api("admin", "PUT", "/api/admin/settings/agent", { apiKey: KEY });
    await vi.waitFor(() => expect(run(c, 1)).toMatchObject({ summary: "Removed." }));
    expect(run(c, 1).changes).toMatchObject([{ action: "set_machine_note", detail: { noteBefore: "use [API key] here" } }]);
    expect(JSON.stringify(run(c, 1))).not.toContain(KEY);
    expect(JSON.stringify(await get(c, "/api/agent/runs/1"))).not.toContain(KEY);
  });
});

describe("a note that the agent writes on an admin's word", () => {
  const setMachine = (because: object, note = "only at night"): Call => ["set_machine_note", { machine: "m1", replaces: null, note, because, reason: "x" }];
  const setGlobal = (because: object, note = "m1 only at night", replaces: string | null = null): Call => ["set_global_note", { replaces, note, because, reason: "x" }];
  const NEWER = expect.stringContaining("that this run was not given");

  it("is not written if the admin said more there while the model thought, though the note is as it was", async () => {
    const answers: (Answer | (() => Promise<Answer>))[] = [
      async () => (await c.api("admin", "POST", "/api/sessions/1/messages", { text: "no, forget it: m1 is fine all day" }), call(setMachine({ messageId: 1 }), setGlobal({ sessionId: 1 }))),
      say("Left."), say("Seen."),
    ];
    const model = scripted();
    model.doGenerate = async () => {
      const next = answers.shift()!;
      return typeof next === "function" ? next() : next;
    };
    const c: TestCluster = testCluster({ model });
    await c.addMachine("m1");
    await ask(c, "m1 is usable at night only", "admin"); // session 1, message 1; the correction is 2
    expect(outputs(c, 1)).toEqual([{ ok: false, error: NEWER }, { ok: false, error: NEWER }]);
    expect([(await get(c, "/api/machines"))[0].note, (await get(c, "/api/note")).note]).toEqual(["", ""]);
    expect(run(c, 2).events).toMatchObject([{ type: "message_posted", messageId: 2 }]);
  });

  it("is not written while a question of the agent's waits there, but on the global note's word", async () => {
    const c = testCluster({
      model: scripted(
        call(question(1, "From when?")), call(setMachine({ messageId: 1 }), setGlobal({ messageId: 1 }), setMachine({ globalNote: true }, "for the class")), say("Asked."),
        call(setGlobal({ messageId: 3 }, "m1 only from 8 pm", "m1 is for the class")), say("Noted."),
      ),
    });
    await c.addMachine("m1");
    c.slaim.store.setGlobalNote("m1 is for the class");
    await ask(c, "m1 is usable at night only", "admin"); // session 1, message 1; the question is 2
    const WAITS = { ok: false, error: "your question there still waits for a reply" };
    expect(run(c, 1).steps[1]!.toolCalls.map((x) => x.output)).toEqual([WAITS, WAITS, expect.objectContaining({ ok: true, note: "for the class" })]);
    await write(c, 1, "from 8 pm", "admin"); // 3
    expect(outputs(c, 2)).toMatchObject([{ ok: true, note: "m1 only from 8 pm" }]);
  });

  it("is stored as the website stores it: trimmed, and empty if it is only white space", async () => {
    const c = testCluster({ model: scripted(call(setMachine({ messageId: 1 }, " only from 8 pm\n"), setGlobal({ messageId: 1 }, "  ", "m2 is free")), say("Done.")) });
    await c.addMachine("m1");
    c.slaim.store.setGlobalNote("m2 is free");
    await ask(c, "tidy up the notes", "admin");
    expect(outputs(c, 1)).toMatchObject([{ ok: true, note: "only from 8 pm" }, { ok: true, note: "", noteBefore: "m2 is free" }]);
    expect([(await get(c, "/api/machines"))[0].note, (await get(c, "/api/note")).note]).toEqual(["only from 8 pm", ""]);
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
    const note = async (text: string) => (await putMachineNote(c, "m1", text), await settle(c));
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
    await globalNote(c, "p");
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
        call(limit(["m2"], "intent of job 1"), question(1, "Which is the slow machine? Until you reply I use only m2.")),
        release(1), say("Asked which machine is meant."),
        call(limit(["m1"], "message 3")), call(tell(1, "It now runs on m1 only.")), say("Moved to m1."),
      ),
    });
    await c.addMachine("m1", { cores: 1 }, { preference: 5 });
    await c.addMachine("m2", { cores: 1 });
    const agent = await withToken(c);
    const submitted = (await agent("POST", "/api/jobs", job(2, { intent: "not on the slow machine" }))).body; // its intent is message 1
    const asked = (await agent("GET", `/api/messages?session=${submitted.sessionId}&after=1&wait=60`)).body;
    expect(asked).toMatchObject([{ id: 2, author: null, question: true, text: expect.stringContaining("Which is the slow machine?") }]);
    await settle(c);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: true, agentHold: null, machines: ["m2"] });
    expect(places(c)).toEqual(["m2", "pending"]);

    const reply = (await agent("POST", `/api/sessions/${submitted.sessionId}/messages`, { text: "m2 is the slow one" })).body;
    expect(reply).toMatchObject({ id: 3, token: "my agent" });
    expect((await agent("GET", "/api/messages?user=alice&after=3&wait=60")).body).toMatchObject([{ id: 4, author: null, question: false, text: "It now runs on m1 only." }]);
    await settle(c);
    expect(state(c, 2).activeJobs[0].conversation.map((m: any) => [m.from, m.question ?? false])).toEqual([["alice", false], ["you", true], ["alice", false]]);
    expect(await get(c, "/api/jobs/1")).toMatchObject({ awaitingReply: false, machines: ["m1"], messages: 4 });
    expect(places(c)).toEqual(["m2", "m1"]);
  });
});
