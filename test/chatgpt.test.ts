import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REST_MS } from "../src/policy/chatgpt.ts";
import { addModel, job, testCluster, type TestCluster } from "./helpers.ts";
import { FakeOpenAI, RESPONSES, REVOKE, TOKEN, completed, failed, incomplete, json, limitReached, otherKey, says, stream, text, thought, toolCall } from "./openai.ts";

const SETTINGS = "/api/admin/settings";
const SIGN_IN = "/api/admin/chatgpt/sign-in";
const CALLBACK = "/api/admin/chatgpt/callback";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const KEY = "sk-other-0123456789wxyz";
/** No second round of attempts within a test. */
const NEVER = [1e9];
/** Three rounds at once, and no more. */
const THREE_ROUNDS = [1, 1, 1e9];

let openai: FakeOpenAI;
beforeEach(() => {
  openai = new FakeOpenAI();
  // Dates only: what waits for a timer, such as a request, goes on.
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => vi.useRealTimers());
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

const cluster = (options: Parameters<typeof testCluster>[0] = {}) => testCluster({ fetch: openai.fetch, agentPausesMs: NEVER, ...options });
const chatgpt = async (c: TestCluster) => (await c.api("admin", "GET", SETTINGS)).body.chatgpt;
/** The first account that nobody is signed in to, though slaim knows it; null without one. */
const known = (c: TestCluster) => c.slaim.chatgpt.views().find((a) => a.state !== "connected")?.id ?? null;
const begin = async (c: TestCluster, account = known(c), admin = "admin") => (await c.api(admin, "POST", SIGN_IN, { account })).body.url as string;
const finish = (c: TestCluster, address: string, admin = "admin") => c.api(admin, "POST", CALLBACK, { address });
const signIn = async (c: TestCluster, account?: string | null) => expect((await finish(c, openai.consent(await begin(c, account)))).status).toBe(200);
/** The only account that slaim knows. */
async function view(c: TestCluster) {
  const { accounts } = await chatgpt(c);
  expect(accounts).toHaveLength(1);
  return accounts[0];
}
const MODELS = `${SETTINGS}/agentModels`;
const models = async (c: TestCluster) => (await c.api("admin", "GET", SETTINGS)).body.agentModels as { id: number; provider: string; account?: string }[];
const onSubscription = async (c: TestCluster) => (await models(c)).filter((m) => m.provider === "chatgpt");
/** Tests the first model on the subscription. */
const test = async (c: TestCluster) => (await c.api("admin", "POST", `${MODELS}/${(await onSubscription(c))[0]!.id}/test`)).body;
/** Removes the only model on the subscription, which signs out. */
async function signOut(c: TestCluster) {
  const [model, ...more] = await onSubscription(c);
  expect(more).toEqual([]);
  const { status, body } = await c.api("admin", "DELETE", `${MODELS}/${model!.id}`);
  return { status, body: status === 200 ? { revoked: body.revoked } : body };
}
const audit = async (c: TestCluster) => (await c.api("admin", "GET", "/api/admin/audit")).body as { user: string; key: string; oldValue: string; newValue: string }[];
const runs = async (c: TestCluster) => (await c.api("bob", "GET", "/api/agent/runs")).body as any[];
/** The access token for whoever began with the present session. */
function access({ slaim: { chatgpt } }: TestCluster) {
  const { id, since } = chatgpt.views()[0]!;
  return chatgpt.account(id).accessToken(since);
}
/** Holds back the usual answer to the next request to this URL of OpenAI's sign-in server, until the returned function is called. */
function hold(url: string): () => void {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  const before = openai.to(url).length;
  openai.next.push({ url, answer: async () => (await released, openai.fetch(url, { body: new URLSearchParams(openai.to(url)[before]!.form).toString() })) });
  return release;
}
/** A head whose agent has the subscription as its first model. */
async function onPlan(options: Parameters<typeof testCluster>[0] = {}) {
  const c = cluster(options);
  await signIn(c);
  return c;
}

/** A model with a key; its provider is reached through the same `fetch`. */
const other = { provider: "openai" as const, model: "the-other", baseURL: "https://proxy.test/v1", apiKey: KEY };
const answersFor = (...answers: Response[]) => openai.next.push(...answers.map((answer) => ({ url: "https://proxy.test/v1/responses", answer })));
const plain = () => json(200, { id: "r", created_at: 1, model: "the-other", output: [{ type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: "Done.", annotations: [] }] }], usage: { input_tokens: 1, output_tokens: 1 } });
const down = () => json(500, { error: { message: "down" } });

describe("signing in with ChatGPT", () => {
  it("asks OpenAI for the permission to use the subscription and keeps the session", async () => {
    const c = cluster();
    expect(await chatgpt(c)).toEqual({ accounts: [], signIn: null });
    const url = await begin(c);
    const { origin, pathname, searchParams } = new URL(url);
    expect(origin + pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    expect(Object.fromEntries(searchParams)).toEqual({
      client_id: "dynamic_agent_client",
      agent_name_hint: "slaim",
      ext_agent_host_id: expect.stringMatching(/^urn:uuid:[0-9a-f-]{36}$/),
      response_type: "code",
      redirect_uri: "http://127.0.0.1:18455/auth/callback",
      scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      resource: "https://api.openai.com/v1",
      state: expect.stringMatching(/^[\w-]{43}$/),
      nonce: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
    });
    // The page can be opened again, by this admin only.
    c.slaim.store.upsertUser("eve", true);
    expect((await chatgpt(c)).signIn).toEqual({ url, account: null });
    expect((await c.api("eve", "GET", SETTINGS)).body.chatgpt.signIn).toBeNull();

    const done = await finish(c, `  ${openai.consent(url)}\n`);
    const signedIn = { accounts: [{ id: "client-1", state: "connected", email: "ada@example.com", since: Date.now(), restsUntil: null, restReason: null }], signIn: null };
    expect(done).toMatchObject({ status: 200, body: { chatgpt: signedIn } });
    expect(await chatgpt(c)).toEqual(signedIn);
    const [exchange] = openai.to(TOKEN);
    expect(exchange).toMatchObject({
      redirect: "error",
      form: { grant_type: "authorization_code", client_id: "client-1", code: "code-1", code_verifier: expect.any(String), redirect_uri: "http://127.0.0.1:18455/auth/callback", resource: "https://api.openai.com/v1" },
    });
    // To sign in is to add the subscription to the models.
    expect(done.body.agentModels).toEqual([{ id: 1, provider: "chatgpt", account: "client-1", apiKeyHint: null }]);
    expect(await audit(c)).toMatchObject([
      { user: "admin", key: "chatgpt", oldValue: "(not signed in)", newValue: "signed in as ada@example.com" },
      { user: "admin", key: "agentModels.1", oldValue: "(not set)", newValue: '{"provider":"chatgpt","account":"client-1"}' },
    ]);

    // A restart of the head changes nothing.
    await c.slaim.stop();
    expect(await chatgpt(cluster({ dataDir: c.dataDir }))).toEqual(signedIn);
  });

  it("is for admins only", async () => {
    const c = cluster();
    const url = await begin(c);
    const calls: [method: string, path: string, body?: unknown][] = [["POST", SIGN_IN, {}], ["POST", CALLBACK, { address: openai.consent(url) }]];
    for (const [method, path, body] of calls) {
      expect((await c.api("alice", method, path, body)).status, path).toBe(403);
      expect((await c.api(null, method, path, body)).status, path).toBe(401);
    }
    // Nor does another admin's sign-in end with this address.
    c.slaim.store.upsertUser("eve", true);
    expect(await finish(c, openai.consent(url), "eve")).toMatchObject({ status: 400, body: { error: expect.stringMatching(/has expired/) } });
    expect(openai.requests).toEqual([]);
    expect((await chatgpt(c)).accounts).toEqual([]);
  });

  it.each<[what: string, address: (good: string) => string, error: RegExp, over: boolean]>([
    ["another page", () => "https://chatgpt.com/", /not the address of the page/, false],
    ["another path", (a) => a.replace("/auth/callback", "/callback"), /not the address of the page/, false],
    ["no address", () => "what?", /not the address of the page/, false],
    ["another state", (a) => a.replace(/state=[^&]*/, "state=x"), /from another sign-in/, false],
    ["no state", (a) => a.replace(/state=[^&]*&/, ""), /from another sign-in/, false],
    ["another issuer", (a) => a.replace(/iss=[^&]*/, "iss=https://evil.test"), /not come from OpenAI/, false],
    ["no code", (a) => a.replace(/code=[^&]*&/, ""), /not complete/, false],
    ["no issued client ID", (a) => a.replace(/&client_id=[^&]*/, ""), /not complete/, false],
    ["the placeholder in place of a client ID", (a) => a.replace(/client_id=[^&]*/, "client_id=dynamic_agent_client"), /not complete/, false],
    ["a refusal", (a) => a.replace(/code=[^&]*/, "error=access_denied"), /did not give slaim access/, true],
    ["another error", (a) => a.replace(/code=[^&]*/, "error=server_error&error_description=Oops."), /did not sign you in: Oops. server_error/, true],
  ])("refuses %s without asking OpenAI, and the good address still works unless the sign-in is over", async (_, address, error, over) => {
    const c = cluster();
    const good = openai.consent(await begin(c));
    expect(await finish(c, address(good))).toMatchObject({ status: 400, body: { error: expect.stringMatching(error) } });
    expect(openai.requests).toEqual([]);
    expect((await finish(c, good)).status).toBe(over ? 400 : 200);
  });

  it("takes an address without its http://, as some browsers copy it", async () => {
    const c = cluster();
    expect((await finish(c, openai.consent(await begin(c)).replace("http://", ""))).status).toBe(200);
  });

  it("is over after 15 minutes, and when the same admin begins another one", async () => {
    const c = cluster();
    const first = openai.consent(await begin(c));
    const second = openai.consent(await begin(c));
    expect((await finish(c, first)).body.error).toMatch(/from another sign-in/);
    pass(16 * 60_000);
    expect((await chatgpt(c)).signIn).toBeNull();
    expect((await finish(c, second)).body.error).toMatch(/has expired/);
    expect(openai.requests).toEqual([]);
  });

  it.each<[what: string, change: (o: FakeOpenAI) => void, error: RegExp]>([
    ["signed with another key", (o) => (o.idToken.key = otherKey), /could not be checked/],
    ["from another issuer", (o) => (o.idToken.claims = { iss: "https://evil.test" }), /could not be checked/],
    ["for another client", (o) => (o.idToken.claims = { aud: "client-of-another-app" }), /could not be checked/],
    ["without an account", (o) => (o.idToken.claims = { sub: undefined }), /could not be checked/],
    ["for another sign-in", (o) => (o.idToken.claims = { nonce: "x" }), /belongs to another sign-in/],
  ])("does not trust an ID token %s", async (_, change, error) => {
    const c = cluster();
    change(openai);
    expect(await finish(c, openai.consent(await begin(c)))).toMatchObject({ status: 400, body: { error: expect.stringMatching(error) } });
    expect((await chatgpt(c)).accounts).toEqual([]);
    expect(await models(c)).toEqual([]);
    expect(await audit(c)).toEqual([]);
  });

  it("does not trust an ID token that has expired", async () => {
    const c = cluster();
    const address = openai.consent(await begin(c));
    openai.next.push({ url: TOKEN, answer: async () => {
      const answer = await openai.fetch(TOKEN, { body: new URLSearchParams(openai.to(TOKEN)[0]!.form).toString() });
      pass(2 * HOUR);
      return answer;
    } });
    expect((await finish(c, address)).body.error).toMatch(/could not be checked/);
  });

  it("without the permission to use the subscription is no use; the next sign-in asks for it again, also after a restart", async () => {
    const c = cluster();
    openai.scope = "openid profile email offline_access resource.invoke";
    expect(await finish(c, openai.consent(await begin(c)))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/did not allow slaim to use your ChatGPT subscription/) } });
    expect(await view(c)).toMatchObject({ state: "none", email: "ada@example.com" });
    expect(await models(c)).toEqual([]);
    await c.slaim.stop();
    const again = cluster({ dataDir: c.dataDir });
    const url = await begin(again);
    expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({ prompt: "consent", client_id: "client-1" });
    openai.scope += " chatgpt.tokens.use.direct";
    expect((await finish(again, openai.consent(url))).status).toBe(200);
    await signOut(again);
    expect(new URL(await begin(again)).searchParams.get("prompt")).toBeNull();
  });

  it.each([[["refresh_token"]], [["refresh_token", "access_token", "expires_in"]]])("without that permission is told apart also if OpenAI's answer has no %j", async (leftOut) => {
    const c = cluster();
    openai.scope = "openid profile email";
    openai.leftOut = leftOut;
    expect((await finish(c, openai.consent(await begin(c)))).body.error).toMatch(/did not allow slaim to use your ChatGPT subscription/);
    const url = await begin(c);
    expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({ prompt: "consent", client_id: "client-1", login_hint: "ada@example.com" });

    // With the permission all of the tokens are needed.
    openai.scope = new URL(url).searchParams.get("scope")!;
    expect((await finish(c, openai.consent(url))).body.error).toMatch(/answer is not complete/);
    expect((await view(c)).state).toBe("none");
    openai.leftOut = [];
    await signIn(c);
  });

  it("asks only the account that did not allow the subscription again, also once its model was removed", async () => {
    const c = cluster();
    await signIn(c);
    await signOut(c);
    openai.account = { sub: "user-bob", email: "bob@example.com" };
    await signIn(c, null);
    const theirs = (await onSubscription(c))[0]!.account!;
    expect(theirs).not.toBe("client-1");
    pass(31 * DAY);
    const allowed = openai.scope;
    openai.scope = "openid profile email offline_access resource.invoke";
    expect((await finish(c, openai.consent(await begin(c, theirs)))).body.error).toMatch(/did not allow slaim to use your ChatGPT subscription/);
    // Somebody still has to sign in again.
    expect((await chatgpt(c)).accounts).toMatchObject([{ id: "client-1", state: "none" }, { id: theirs, state: "expired" }]);
    expect(await models(c)).toHaveLength(1);
    expect(JSON.stringify(c.slaim.store.getParam("chatgpt"))).not.toMatch(/-token-/);
    await signOut(c);
    await c.slaim.stop();

    const again = cluster({ dataDir: c.dataDir });
    const asked = async (account: string) => Object.fromEntries(new URL(await begin(again, account)).searchParams);
    expect(await asked("client-1")).toMatchObject({ client_id: "client-1", login_hint: "ada@example.com" });
    expect(await asked("client-1")).not.toHaveProperty("prompt");
    expect(await asked(theirs)).toMatchObject({ prompt: "consent", client_id: theirs, login_hint: "bob@example.com" });
    openai.scope = allowed;
    await signIn(again, theirs);
    expect(await models(again)).toMatchObject([{ account: theirs }]);
  });

  it("is finished one at a time", async () => {
    const c = cluster();
    c.slaim.store.upsertUser("eve", true);
    const [mine, theirs] = [openai.consent(await begin(c)), openai.consent(await begin(c, null, "eve"))];
    const answer = hold(TOKEN);
    const first = finish(c, mine);
    await vi.waitFor(() => expect(openai.to(TOKEN)).toHaveLength(1));
    const busy = { status: 400, body: { error: expect.stringMatching(/just being finished/) } };
    expect(await finish(c, mine)).toMatchObject(busy); // pressed twice
    expect(await finish(c, theirs, "eve")).toMatchObject(busy);
    // Nor is the one under way replaced by a new one.
    expect(await c.api("admin", "POST", SIGN_IN, {})).toMatchObject(busy);
    answer();
    expect((await first).status).toBe(200);
    expect((await finish(c, theirs, "eve")).status).toBe(200);
    expect(openai.to(TOKEN).map((r) => r.form.code)).toEqual(["code-1", "code-1", "code-2"]); // the second is the stand-in's own
    expect(await models(c)).toMatchObject([{ account: "client-1" }, { account: "client-2" }]);
  });

  it("can be tried again with the same address if OpenAI could not be reached, but not after a refusal", async () => {
    const c = cluster();
    const address = openai.consent(await begin(c));
    openai.next.push({ url: TOKEN, answer: new TypeError("fetch failed") }, { url: TOKEN, answer: json(503, {}) }, { url: TOKEN, answer: json(400, { error: "invalid_grant", error_description: "The code has expired." }) });
    expect((await finish(c, address)).body.error).toMatch(/could not be asked: fetch failed.*same address/);
    expect((await finish(c, address)).body.error).toMatch(/could not be asked: .*503.*same address/);
    expect((await finish(c, address)).body.error).toBe("OpenAI refused: The code has expired. (invalid_grant). Start again.");
    expect((await finish(c, address)).body.error).toMatch(/has expired/);
    expect((await chatgpt(c)).accounts).toEqual([]);
  });

  it("to an account again uses its registration, and is for that account only", async () => {
    const c = cluster();
    const first = new URL(await begin(c));
    await finish(c, openai.consent(first.href));
    const to = (account: unknown) => c.api("admin", "POST", SIGN_IN, { account });
    expect(await to("client-1")).toMatchObject({ status: 400, body: { error: "Somebody is signed in to ada@example.com already: it is in the list of models." } });
    expect(await to("client-7")).toMatchObject({ status: 400, body: { error: expect.stringMatching(/does not know this ChatGPT account/) } });
    expect((await to(7)).status).toBe(400);
    await signOut(c);

    const again = new URL(await begin(c)).searchParams;
    expect(again.get("client_id")).toBe("client-1");
    expect(again.get("agent_name_hint")).toBeNull();
    expect(again.get("login_hint")).toBe("ada@example.com");
    expect(again.get("ext_agent_host_id")).toBe(first.searchParams.get("ext_agent_host_id"));
    const url = await begin(c);
    expect((await finish(c, openai.consent(url, { client_id: "client-9" }))).body.error).toMatch(/another registration/);
    openai.account = { sub: "user-bob", email: "bob@example.com" };
    expect((await finish(c, openai.consent(url, { client_id: null }))).body.error).toMatch(/not the ChatGPT account ada@example.com. .*add it as a model of its own/);

    const other = await begin(c, null);
    expect(new URL(other).searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(new URL(other).searchParams.get("login_hint")).toBeNull();
    expect(new URL(other).searchParams.get("ext_agent_host_id")).toBe(first.searchParams.get("ext_agent_host_id"));
    expect((await finish(c, openai.consent(other))).body.chatgpt.accounts).toMatchObject([{ state: "none", email: "ada@example.com" }, { state: "connected", email: "bob@example.com" }]);
  });

  it("is refused before its code is used if OpenAI answers for an account that somebody is signed in to", async () => {
    const c = await onPlan();
    const before = openai.requests.length;
    expect(await finish(c, openai.consent(await begin(c), { client_id: "client-1" }))).toMatchObject({ status: 400, body: { error: expect.stringMatching(/signed in to ada@example.com already/) } });
    expect(openai.requests).toHaveLength(before);
    expect(await models(c)).toHaveLength(1);
  });

  it("to an account that was signed out takes the place of what was kept of it, not of another person's", async () => {
    const c = await onPlan();
    openai.account = { sub: "user-bob", email: "bob@example.com" };
    await signIn(c);
    for (const { id } of await models(c)) await c.api("admin", "DELETE", `${MODELS}/${id}`);
    expect((await chatgpt(c)).accounts).toMatchObject([{ email: "ada@example.com" }, { email: "bob@example.com" }]);
    await signIn(c, null);
    expect((await chatgpt(c)).accounts).toMatchObject([{ email: "ada@example.com", state: "none" }, { email: "bob@example.com", state: "connected" }]);
  });
});

describe("signing out of ChatGPT", () => {
  it("ends the session at OpenAI and here, and turns the agent off", async () => {
    const c = await onPlan();
    expect(c.slaim.policy.enabled).toBe(true);
    expect(await signOut(c)).toMatchObject({ status: 200, body: { revoked: true } });
    expect(openai.to(REVOKE)).toMatchObject([{ form: { token: "refresh-token-2", token_type_hint: "refresh_token", client_id: "client-1" } }]);
    expect(await view(c)).toMatchObject({ state: "none", email: "ada@example.com", since: null });
    expect(JSON.stringify(c.slaim.store.getParam("chatgpt"))).not.toMatch(/-token-/);
    expect(c.slaim.policy.enabled).toBe(false);
    expect((await audit(c))[0]).toMatchObject({ key: "chatgpt", oldValue: "signed in as ada@example.com", newValue: "(not signed in)" });
    expect(await models(c)).toEqual([]);
    expect(openai.to(RESPONSES)).toEqual([]);
  });

  it("goes with the last model on the subscription, and with no other", async () => {
    const c = await onPlan();
    await addModel(c, other);
    c.slaim.settings.addModel({ provider: "chatgpt", model: "gpt-6.1-sol", account: "client-1" }, "admin");
    for (const id of [1, 2]) {
      const { status, body } = await c.api("admin", "DELETE", `${MODELS}/${id}`);
      expect(status).toBe(200);
      expect(body).not.toHaveProperty("revoked");
      expect(body.chatgpt.accounts).toMatchObject([{ state: "connected" }]);
    }
    expect((await c.api("admin", "DELETE", `${MODELS}/9`)).status).toBe(404);
    expect((await view(c)).state).toBe("connected");
    expect(await signOut(c)).toEqual({ status: 200, body: { revoked: true } });
    expect((await view(c)).state).toBe("none");
  });

  it("and signing in are one step with the change of the models: if one cannot be stored, neither is", async () => {
    const c = cluster();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = () => vi.spyOn(c.slaim.store, "addAudit").mockImplementationOnce(() => { throw new Error("disk full"); });
    failing();
    expect((await finish(c, openai.consent(await begin(c)))).status).toBe(500);
    expect((await chatgpt(c)).accounts).toEqual([]);
    expect(await models(c)).toEqual([]);
    expect(await audit(c)).toEqual([]);

    await signIn(c);
    failing();
    expect((await signOut(c)).status).toBe(500);
    expect((await view(c)).state).toBe("connected");
    expect(await models(c)).toHaveLength(1);
    expect(openai.to(REVOKE)).toEqual([]);
    log.mockRestore();
    expect(await signOut(c)).toEqual({ status: 200, body: { revoked: true } });
  });

  it("forgets the tokens also when OpenAI cannot be told, and says so", async () => {
    const c = await onPlan();
    openai.next.push({ url: REVOKE, answer: new TypeError("fetch failed") }, { url: REVOKE, answer: json(503, {}) });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await signOut(c)).body).toEqual({ revoked: false });
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/-token-/);
    log.mockRestore();
    expect(openai.to(REVOKE)).toHaveLength(2);
    expect((await view(c)).state).toBe("none");
    expect(JSON.stringify(c.slaim.store.getParam("chatgpt"))).not.toMatch(/-token-/);
  });

  it("does not wait for OpenAI's answer: a run is stopped at once, and the audit is right also if somebody signs in meanwhile", async () => {
    const c = await onPlan();
    c.slaim.store.upsertUser("eve", true);
    openai.next.push({ url: RESPONSES, answer: () => new Promise(() => {}) });
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(() => expect(openai.to(RESPONSES)).toHaveLength(1));

    let answer!: (r: Response) => void;
    openai.next.push({ url: REVOKE, answer: () => new Promise((r) => (answer = r)) });
    const signedOut = signOut(c);
    await vi.waitFor(() => expect(openai.to(REVOKE)).toHaveLength(1));
    await vi.waitFor(async () => expect(await runs(c)).toMatchObject([{ error: expect.any(String), finishedAt: expect.any(Number) }]));
    expect(c.slaim.policy.enabled).toBe(false);

    openai.account = { sub: "user-bob", email: "bob@example.com" };
    expect((await finish(c, openai.consent(await begin(c, null, "eve")), "eve")).status).toBe(200);
    answer(json(200, {}));
    expect((await signedOut).body).toEqual({ revoked: true });
    expect((await chatgpt(c)).accounts).toMatchObject([{ state: "none", email: "ada@example.com" }, { state: "connected", email: "bob@example.com" }]);
    expect((await audit(c)).filter((a) => a.key === "chatgpt")).toMatchObject([
      { user: "eve", oldValue: "(not signed in)", newValue: "signed in as bob@example.com" },
      { user: "admin", oldValue: "signed in as ada@example.com", newValue: "(not signed in)" },
      { user: "admin", oldValue: "(not signed in)", newValue: "signed in as ada@example.com" },
    ]);
  });

  it.each([["", false], [", also if somebody signs in again", true]])("ends a run on the subscription also while the agent has another model: its answer is not used any more%s", async (_, again) => {
    const c = cluster({ agentPausesMs: THREE_ROUNDS });
    await c.addMachine("m1");
    await addModel(c, other);
    await signIn(c);
    answersFor(down(), plain());
    let answer!: (r: Response) => void;
    openai.next.push({ url: RESPONSES, answer: () => new Promise((r) => (answer = r)) });
    await c.api("alice", "POST", "/api/jobs", job(1));
    await vi.waitFor(() => expect(openai.to(RESPONSES)).toHaveLength(1));

    await signOut(c);
    if (again) {
      pass(1000);
      await signIn(c, "client-1");
    }
    answer(stream(...toolCall("a", "enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "it is free" }), completed));
    // The next attempt is the first model's again.
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ provider: "openai", summary: "Done." }));
    const [, stopped] = await runs(c);
    expect(stopped).toMatchObject({ provider: "chatgpt", error: "Somebody signed out of ChatGPT, or in again, meanwhile." });
    expect((await c.api("bob", "GET", `/api/agent/runs/${stopped.id}`)).body.steps).toEqual([]);
    expect((await c.api("alice", "GET", "/api/jobs/1")).body).toMatchObject({ state: "queued", taskCounts: { queued: 1 } });
    expect(openai.to(RESPONSES)).toHaveLength(1);
  });

  it.each<[what: string, body: unknown, logged: string]>([
    ["with a code", { error: "invalid_request", error_description: "Cannot end refresh-token-2." }, "invalid_request"],
    ["with a text in place of a code", { error: "What is refresh-token-2?" }, "HTTP 400"],
  ])("logs why OpenAI refused %s, but not its text, which may repeat the token", async (_, body, logged) => {
    const c = await onPlan();
    openai.next.push({ url: REVOKE, answer: json(400, body) });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const answer = await signOut(c);
    const { calls } = log.mock;
    log.mockRestore();
    expect(answer.body).toEqual({ revoked: false });
    expect(calls).toEqual([[expect.any(String), logged]]);
    expect(openai.to(REVOKE)).toHaveLength(1); // a refusal is final
  });

  it("tells OpenAI once more if it could not be reached", async () => {
    const c = await onPlan();
    openai.next.push({ url: REVOKE, answer: json(503, {}) });
    expect((await signOut(c)).body).toEqual({ revoked: true });
    expect(openai.to(REVOKE).map((r) => r.form.token)).toEqual(["refresh-token-2", "refresh-token-2"]);
  });

  it("does not wait for a renewal under way, whose new session it ends", async () => {
    const c = await onPlan();
    pass(HOUR);
    const renewed = hold(TOKEN);
    const renewing = access(c);
    await vi.waitFor(() => expect(openai.to(TOKEN)).toHaveLength(2));
    const signedOut = signOut(c);
    await vi.waitFor(async () => expect((await view(c)).state).toBe("none"));
    expect(c.slaim.policy.enabled).toBe(false);
    expect(await models(c)).toEqual([]);
    expect(JSON.stringify(c.slaim.store.getParam("chatgpt"))).not.toMatch(/-token-/);
    expect((await audit(c))[0]).toMatchObject({ oldValue: "signed in as ada@example.com", newValue: "(not signed in)" });
    // The renewal would give its tokens to whoever uses a new session.
    expect(await c.api("admin", "POST", SIGN_IN, { account: "client-1" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/just being finished/) } });
    expect(openai.to(REVOKE)).toEqual([]);

    renewed();
    await expect(renewing).rejects.toThrow(/signed out of ChatGPT/);
    expect((await signedOut).body).toEqual({ revoked: true });
    expect(openai.to(REVOKE).map((r) => r.form.token)).toEqual(["refresh-token-3"]);
    expect(JSON.stringify(c.slaim.store.getParam("chatgpt"))).not.toMatch(/-token-/);
    expect(c.slaim.chatgpt.secrets()).toEqual(expect.arrayContaining(["refresh-token-2", "access-token-3", "refresh-token-3"]));
    await signIn(c);
  });

  it("ends the renewed session also if the same person has signed in anew before the renewal is over", async () => {
    const c = await onPlan();
    pass(HOUR);
    const renewed = hold(TOKEN);
    const renewing = access(c);
    await vi.waitFor(() => expect(openai.to(TOKEN)).toHaveLength(2));
    const signedOut = signOut(c);
    await vi.waitFor(async () => expect((await view(c)).state).toBe("none"));
    await signIn(c, null); // what was kept of the account before is forgotten
    const anew = await view(c);
    expect(anew.id).not.toBe("client-1");
    renewed();
    await expect(renewing).rejects.toThrow(/signed out of ChatGPT/);
    expect((await signedOut).body).toEqual({ revoked: true });
    expect(openai.to(REVOKE).map((r) => [r.form.client_id, r.form.token])).toEqual([["client-1", "refresh-token-5"]]);
    expect(await view(c)).toEqual(anew);
    expect(await test(c)).toEqual({ ok: true });
  });

  it("ends a run that waits for a renewal: nothing is asked with the new token, nor with another account's", async () => {
    const c = cluster({ agentPausesMs: THREE_ROUNDS });
    await addModel(c, other);
    await signIn(c);
    const { id, since } = await view(c);
    pass(HOUR);
    answersFor(down(), plain());
    const renewed = hold(TOKEN);
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(() => expect(openai.to(TOKEN)).toHaveLength(2));
    const signedOut = signOut(c);
    await new Promise((r) => setTimeout(r, 20)); // the sign-out has arrived
    renewed();
    expect((await signedOut).body).toEqual({ revoked: true });
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ provider: "openai", summary: "Done." }));
    expect((await runs(c))[1]).toMatchObject({ provider: "chatgpt", error: "Somebody signed out of ChatGPT, or in again, meanwhile." });
    expect(openai.to(RESPONSES)).toEqual([]);

    await signIn(c);
    await expect(c.slaim.chatgpt.account(id).accessToken(since)).rejects.toThrow(/signed out of ChatGPT/);
    expect(await access(c)).toMatch(/^access-token-/);
  });

  it("is refused while a sign-in is being finished, which would undo it", async () => {
    const c = await onPlan();
    pass(31 * DAY);
    expect((await view(c)).state).toBe("expired");
    c.slaim.store.upsertUser("eve", true);
    const address = openai.consent(await begin(c, "client-1", "eve"));
    const exchanged = hold(TOKEN);
    const signingIn = finish(c, address, "eve");
    await vi.waitFor(() => expect(openai.to(TOKEN)).toHaveLength(2));
    expect(await signOut(c)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/just being finished/) } });
    expect(await models(c)).toHaveLength(1);
    exchanged();
    expect((await signingIn).body.chatgpt.accounts).toMatchObject([{ state: "connected" }]);
    expect(await signOut(c)).toMatchObject({ status: 200, body: { revoked: true } });
    expect((await view(c)).state).toBe("none");
    expect((await audit(c)).filter((a) => a.key === "chatgpt").map((a) => a.user)).toEqual(["admin", "eve", "admin"]);
  });
});

describe("the access to the ChatGPT subscription", () => {
  it("is renewed shortly before it ends, once for all who ask", async () => {
    const c = await onPlan();
    pass(54 * 60_000);
    expect(await access(c)).toBe("access-token-2");
    pass(2 * 60_000);
    expect(await Promise.all([1, 2, 3].map(() => access(c)))).toEqual(Array(3).fill("access-token-3"));
    expect(openai.to(TOKEN).slice(1)).toMatchObject([
      { redirect: "error", form: { grant_type: "refresh_token", client_id: "client-1", refresh_token: "refresh-token-2", resource: "https://api.openai.com/v1" } },
    ]);
    expect(openai.to(TOKEN)[1]!.form).not.toHaveProperty("scope");
    pass(HOUR);
    expect(await access(c)).toBe("access-token-4");
    expect(openai.to(TOKEN)[2]!.form.refresh_token).toBe("refresh-token-3");
    expect((await view(c)).state).toBe("connected");
  });

  it.each(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"])("is over with %s: an admin must sign in again", async (code) => {
    const c = await onPlan();
    pass(HOUR);
    openai.next.push({ url: TOKEN, answer: json(400, { error: { code, message: "No." } }) });
    expect(await test(c)).toEqual({ ok: false, error: expect.stringMatching(/must sign in again/) });
    expect(await view(c)).toMatchObject({ state: "expired", email: "ada@example.com" });
    // OpenAI is not asked again.
    const asked = openai.requests.length;
    expect(await test(c)).toEqual({ ok: false, error: expect.stringMatching(/must sign in again/) });
    expect(openai.requests).toHaveLength(asked);
    // The agent is not off: it fails, and says why.
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await c.slaim.policy.idle();
    expect((await c.api("bob", "GET", "/api/agent/status")).body).toMatchObject({ enabled: true, failing: { error: expect.stringMatching(/must sign in again/) } });

    await signIn(c);
    expect(await view(c)).toMatchObject({ state: "connected" });
    expect(await test(c)).toEqual({ ok: true });
  });

  it.each<[what: string, answer: Response | Error]>([
    ["OpenAI cannot be reached", new TypeError("fetch failed")],
    ["OpenAI has trouble", json(503, { error: "temporarily_unavailable" })],
    ["OpenAI refuses for another reason", json(401, { error: "invalid_client" })],
    ["the answer makes no sense", json(200, { access_token: "x" })],
  ])("stays as it is when %s", async (_, answer) => {
    const c = await onPlan();
    pass(HOUR);
    openai.next.push({ url: TOKEN, answer });
    expect(await test(c)).toEqual({ ok: false, error: expect.stringMatching(/^The access to the ChatGPT subscription could not be renewed: /) });
    expect((await view(c)).state).toBe("connected");
    expect(await test(c)).toEqual({ ok: true });
  });

  it("is not over with a renewal that ends after the 30 days: nobody signs in meanwhile, whose tokens it would replace", async () => {
    const c = await onPlan();
    pass(30 * DAY - 1000);
    const renewed = hold(TOKEN);
    const renewing = access(c);
    await vi.waitFor(() => expect(openai.to(TOKEN)).toHaveLength(2));
    pass(2000);
    expect((await view(c)).state).toBe("expired");
    expect(await c.api("admin", "POST", SIGN_IN, { account: "client-1" })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/just being finished/) } });
    renewed();
    expect(await renewing).toBe("access-token-3");
    expect((await view(c)).state).toBe("connected");
  });

  it("is over after 30 days without a renewal", async () => {
    const c = await onPlan();
    pass(29 * DAY);
    expect((await view(c)).state).toBe("connected");
    pass(DAY);
    expect((await view(c)).state).toBe("expired");
  });

  it("is renewed once OpenAI does not accept it any more, which shows that slaim was disconnected there", async () => {
    const c = await onPlan();
    openai.disconnect();
    expect(await test(c)).toEqual({ ok: false, error: "The token was not accepted. (HTTP 401)" });
    expect((await view(c)).state).toBe("connected");
    expect(await test(c)).toEqual({ ok: false, error: expect.stringMatching(/must sign in again/) });
    expect((await view(c)).state).toBe("expired");
  });

  it("is not shown by a test that had to renew it, when OpenAI's error repeats it", async () => {
    const c = await onPlan();
    pass(HOUR);
    openai.next.push({ url: RESPONSES, answer: json(400, { error: { message: "Bad token access-token-3, not access-token-2.", code: "odd" } }) });
    expect(await test(c)).toEqual({ ok: false, error: "Bad token [API key], not [API key]. (odd)" });
    expect(openai.to(RESPONSES)[0]!.authorization).toBe("Bearer access-token-3");
  });

  it("is not shown in part either, when a long refusal to renew it repeats it", async () => {
    const c = await onPlan();
    pass(HOUR);
    openai.next.push({ url: TOKEN, answer: json(400, { error: "odd", error_description: `${"x".repeat(270)} refresh-token-2` }) });
    const { error } = await test(c);
    expect(error).toMatch(/could not be renewed: OpenAI refused: x+ \[API key\] \(odd\)$/);
  });

  it("never shows its tokens, nor stores them with a run, also those that were replaced", async () => {
    const c = await onPlan();
    await c.addMachine("m1");
    const seen: string[] = [];
    // Within a run its tokens are renewed, and the model repeats the old ones.
    openai.answers.push(stream(...toolCall("a", "query_state", {}), completed));
    openai.next.push({ url: RESPONSES, answer: async () => (pass(HOUR), openai.answers.shift()!) });
    openai.answers.push(stream(...text("msg_1", "I saw access-token-2, refresh-token-2, access-token-3 and refresh-token-3."), completed));
    await c.api("alice", "POST", "/api/sessions", { text: "what do you think of refresh-token-2?" });
    await c.slaim.policy.idle();
    const [run] = await runs(c);
    expect(run.summary).toBe("I saw [API key], [API key], [API key] and [API key].");
    seen.push(JSON.stringify((await c.api("bob", "GET", `/api/agent/runs/${run.id}`)).body));
    for (const path of [SETTINGS, "/api/admin/audit"]) seen.push(JSON.stringify((await c.api("admin", "GET", path)).body));
    expect(seen.join()).not.toMatch(/(access|refresh)-token-/);
    expect(openai.to(TOKEN)).toHaveLength(2);
  });
});

describe("the settings of a model that is paid from the subscription", () => {
  it("are its name only, and it stays on the subscription, as a model with a key stays with a key", async () => {
    const c = await onPlan();
    await addModel(c, other);
    const before = await models(c);
    const change = (id: number, body: unknown) => c.api("admin", "PUT", `${MODELS}/${id}`, body);
    const refused = { status: 400, body: { error: expect.stringMatching(/cannot change to a ChatGPT subscription, from it or to another one/) } };
    expect(await change(1, { provider: "openai", apiKey: KEY })).toMatchObject(refused);
    expect(await change(1, { provider: "chatgpt", account: "client-9" })).toMatchObject(refused);
    expect(await change(2, { provider: "chatgpt" })).toMatchObject(refused);
    expect(await change(2, { provider: "chatgpt", account: "client-1" })).toMatchObject(refused);
    expect((await change(1, { provider: "chatgpt", apiKey: KEY })).status).toBe(400);
    expect((await change(3, { provider: "chatgpt" })).status).toBe(404);
    expect(await models(c)).toEqual(before);
    expect((await change(1, { provider: "chatgpt", model: "gpt-6.1-sol" })).body.agentModels[0]).toEqual({ id: 1, provider: "chatgpt", model: "gpt-6.1-sol", account: "client-1", apiKeyHint: null });
    expect((await view(c)).state).toBe("connected");
  });

  it("come with a sign-in only", async () => {
    const c = await onPlan();
    for (const body of [{ provider: "chatgpt" }, { provider: "chatgpt", account: "client-1" }]) {
      expect(await c.api("admin", "POST", MODELS, body)).toMatchObject({ status: 400, body: { error: expect.stringMatching(/added by signing in/) } });
    }
    expect(await models(c)).toHaveLength(1);
  });
});

describe("several ChatGPT subscriptions", () => {
  const ADA = { sub: "user-ada", email: "ada@example.com" };
  const BOB = { sub: "user-bob", email: "bob@example.com" };
  /** A head whose agent has Ada's subscription as its first model, and Bob's as its second. */
  async function both(options: Parameters<typeof testCluster>[0] = {}) {
    const c = await onPlan(options);
    openai.account = BOB;
    await signIn(c);
    const [ada, bob] = (await chatgpt(c)).accounts;
    return { c, ada: ada.id as string, bob: bob.id as string };
  }
  const states = async (c: TestCluster) => (await chatgpt(c)).accounts.map((a: any) => [a.email, a.state]);
  /** Which access token each request to the model came with. */
  const asked = () => openai.to(RESPONSES).map((r) => r.authorization);
  const ask = async (c: TestCluster, text: string) => {
    await c.api("alice", "POST", "/api/sessions", { text });
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "OK" }));
    await c.slaim.policy.idle();
  };

  it("each come with a sign-in of their own, and each model asks with its own", async () => {
    const { c, ada, bob } = await both();
    expect(await states(c)).toEqual([[ADA.email, "connected"], [BOB.email, "connected"]]);
    expect(await models(c)).toMatchObject([{ id: 1, account: ada }, { id: 2, account: bob }]);
    for (const id of [1, 2]) expect((await c.api("admin", "POST", `${MODELS}/${id}/test`)).body).toEqual({ ok: true });
    expect(asked()).toEqual(["Bearer access-token-2", "Bearer access-token-4"]);

    // Each is renewed with its own registration and token, at the same time.
    pass(HOUR);
    await Promise.all([1, 2].map((id) => c.api("admin", "POST", `${MODELS}/${id}/test`)));
    expect(openai.to(TOKEN).slice(2).map(({ form }) => [form.client_id, form.refresh_token])).toEqual([[ada, "refresh-token-2"], [bob, "refresh-token-4"]]);
    expect(new Set(asked()).size).toBe(4);
    const secrets = c.slaim.chatgpt.secrets();
    for (const n of [2, 4, 5, 6]) expect(secrets).toEqual(expect.arrayContaining([`access-token-${n}`, `refresh-token-${n}`]));
    // A restart changes nothing.
    await c.slaim.stop();
    expect(await states(cluster({ dataDir: c.dataDir }))).toEqual([[ADA.email, "connected"], [BOB.email, "connected"]]);
  });

  it("may be of one person, who can use ChatGPT in two workspaces", async () => {
    const c = await onPlan();
    await signIn(c);
    expect(await states(c)).toEqual([[ADA.email, "connected"], [ADA.email, "connected"]]);
    const [first, second] = await models(c);
    expect(first!.account).not.toBe(second!.account);
  });

  it("have a limit each: when one is reached, the next takes over at once, and only that one is left alone", async () => {
    const { c, ada } = await both();
    openai.answers.push(limitReached());
    await ask(c, "please");
    expect(asked()).toEqual(["Bearer access-token-2", "Bearer access-token-4"]);
    const rests = (await chatgpt(c)).accounts.map((a: any) => a.restsUntil !== null);
    expect(rests).toEqual([true, false]);
    await ask(c, "once more");
    expect(asked().slice(2)).toEqual(["Bearer access-token-4"]);
    // It is the account that rests, not its place in the list.
    expect(c.slaim.chatgpt.account(ada).rest).not.toBeNull();
    await c.api("admin", "PUT", MODELS, { ids: [2, 1] });
    expect((await c.api("admin", "POST", `${MODELS}/1/test`)).body).toEqual({ ok: true });
    expect(c.slaim.chatgpt.account(ada).rest).toBeNull();
  });

  it("are signed out one by one: a run on another one goes on", async () => {
    const { c, ada, bob } = await both();
    await c.api("admin", "PUT", MODELS, { ids: [2, 1] });
    let answer!: (r: Response) => void;
    openai.next.push({ url: RESPONSES, answer: () => new Promise((r) => (answer = r)) });
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(() => expect(openai.to(RESPONSES)).toHaveLength(1));
    expect((await c.api("admin", "DELETE", `${MODELS}/1`)).body).toMatchObject({ revoked: true, agentModels: [{ id: 2, account: bob }] });
    expect(openai.to(REVOKE).map((r) => r.form)).toEqual([{ token: "refresh-token-2", token_type_hint: "refresh_token", client_id: ada }]);
    expect(await states(c)).toEqual([[BOB.email, "connected"], [ADA.email, "none"]]);
    expect((await audit(c))[0]).toMatchObject({ key: "chatgpt", oldValue: `signed in as ${ADA.email}`, newValue: "(not signed in)" });
    answer(says("Done."));
    await vi.waitFor(async () => expect(await runs(c)).toMatchObject([{ provider: "chatgpt", error: null, summary: "Done." }]));
    expect(c.slaim.policy.enabled).toBe(true);
  });

  it("end one by one: the sign-in again to one is no new model, and leaves the others as they are", async () => {
    const { c, ada, bob } = await both();
    pass(20 * DAY);
    expect((await c.api("admin", "POST", `${MODELS}/2/test`)).body).toEqual({ ok: true });
    pass(11 * DAY);
    expect(await states(c)).toEqual([[ADA.email, "expired"], [BOB.email, "connected"]]);
    const url = await begin(c, ada);
    expect((await chatgpt(c)).signIn).toEqual({ url, account: ada });
    openai.account = BOB;
    expect((await finish(c, openai.consent(url))).body.error).toMatch(/not the ChatGPT account ada@example.com/);
    openai.account = ADA;
    await signIn(c, ada);
    expect(await models(c)).toMatchObject([{ id: 1, account: ada }, { id: 2, account: bob }]);
    expect(new Map(await states(c))).toEqual(new Map([[ADA.email, "connected"], [BOB.email, "connected"]]));
  });
});

describe("with an interval between routine runs", () => {
  /** So long that nothing but an urgent event starts a second run by itself. */
  const agentGaps = () => ({ soon: 1e9, routine: 1e9 });
  const changed = (c: TestCluster, machine: string) => c.slaim.policy.emit({ type: "machine_changed", machine, status: "ready" });

  it.each<[what: string, act: (c: TestCluster) => Promise<unknown>, provider: string]>([
    ["a test that ends the pause", async (c) => expect(await test(c)).toEqual({ ok: true }), "chatgpt"],
    ["a new sign-in", async (c) => (await signOut(c), await signIn(c)), "chatgpt"],
    ["the removal of the subscription", async (c) => (answersFor(plain(), plain()), await addModel(c, other), await signOut(c)), "openai"],
    ["another model", (c) => (answersFor(plain()), addModel(c, other)), "openai"],
  ])("what waits is tried at once after %s", async (_, act, provider) => {
    const c = await onPlan({ agentGaps });
    changed(c, "m1");
    await vi.waitFor(async () => expect((await runs(c))[0]?.summary).toBe("OK"));
    openai.answers.push(limitReached());
    expect((await test(c)).ok).toBe(false);
    changed(c, "m2");
    await new Promise((r) => setTimeout(r, 30));
    expect(await runs(c)).toHaveLength(1); // it is not due
    await act(c);
    await vi.waitFor(async () => expect(await runs(c)).toHaveLength(2));
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ provider, error: null, summary: expect.any(String) }));
  });

  it("a run that a sign-out stopped leaves its events, which run at the next sign-in, and holds back nothing urgent", async () => {
    const c = await onPlan({ agentGaps });
    openai.next.push({ url: RESPONSES, answer: () => new Promise(() => {}) });
    changed(c, "m1");
    await vi.waitFor(() => expect(openai.to(RESPONSES)).toHaveLength(1));
    await signOut(c);
    await c.slaim.policy.idle();
    expect(await runs(c)).toMatchObject([{ error: expect.any(String) }]);
    expect(c.slaim.store.takeAgentEvents(10).map((e) => e.event)).toEqual([{ type: "machine_changed", machine: "m1", status: "ready" }]);

    await signIn(c);
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "OK" }));
    expect(await runs(c)).toHaveLength(2);
    expect(c.slaim.store.takeAgentEvents(10)).toEqual([]);
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(async () => expect(await runs(c)).toMatchObject([{ summary: "OK" }, { summary: "OK" }, { error: expect.any(String) }]));
  });
});

describe("a run that is paid from the subscription", () => {
  /** The same answer, after which the connection is lost. */
  const cut = (answer: Response) => {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    void answer.body!.pipeTo(writable, { preventClose: true }).then(() => writable.abort(new TypeError("terminated")));
    return new Response(readable, { headers: answer.headers });
  };

  it("sends OpenAI what it accepts with a subscription, and its reasoning and tool calls again with every step", async () => {
    const c = await onPlan();
    await c.addMachine("m1");
    openai.answers.push(
      stream(...thought("rs_1", "Let me look.", "secret-1"), ...toolCall("a", "query_state", {}), ...toolCall("b", "query_job", { jobId: 1 }), completed),
      stream(...thought("rs_2", "It fits.", "secret-2"), ...text("msg_2", "I put it on m1."), ...toolCall("c", "enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "it is free" }), completed),
      stream(...text("msg_3", "Done."), completed),
    );
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.settle();

    const [run] = await runs(c);
    expect(run).toMatchObject({ error: null, summary: "Done.", provider: "chatgpt", model: "gpt-6.2-sol" });
    const detail = (await c.api("bob", "GET", `/api/agent/runs/${run.id}`)).body;
    expect(detail.steps).toMatchObject([
      { reasoning: "Let me look.", text: "", toolCalls: [{ tool: "query_state" }, { tool: "query_job" }], inputTokens: 100, outputTokens: 10 },
      { reasoning: "It fits.", text: "I put it on m1.", toolCalls: [{ tool: "enqueue" }] },
      { reasoning: null, text: "Done.", toolCalls: [] },
    ]);
    expect(c.slaim.store.getMachine("m1")).toBeDefined();

    const sent = openai.to(RESPONSES);
    expect(sent.map((r) => [r.authorization, r.redirect])).toEqual(Array(3).fill(["Bearer access-token-2", "error"]));
    const [first, second, third] = sent.map((r) => r.body);
    expect(first).toEqual({
      model: "gpt-6.2-sol",
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      input: [
        { role: "developer", content: detail.instructions },
        { role: "user", content: [{ type: "input_text", text: detail.prompt }] },
      ],
      tool_choice: "auto",
      tools: [{ type: "namespace", name: "slaim", description: expect.any(String), tools: expect.any(Array) }],
    });
    const { tools } = first.tools[0];
    expect(tools.map((t: any) => t.name)).toEqual(expect.arrayContaining(["query_state", "query_job", "enqueue"]));
    for (const t of tools) expect(t).toMatchObject({ type: "function", description: expect.any(String), parameters: { type: "object" } });

    // Each step repeats what was before and adds the model's items, as they came, and the results.
    const { input: firstInput, ...same } = first;
    const calls = (id: string, name: string, args: unknown) => ({ type: "function_call", call_id: id, name, namespace: "slaim", arguments: JSON.stringify(args) });
    const result = (id: string) => ({ type: "function_call_output", call_id: id, output: expect.any(String) });
    expect(second).toEqual({
      ...same,
      input: [
        ...firstInput,
        { type: "reasoning", id: "rs_1", encrypted_content: "secret-1", summary: [{ type: "summary_text", text: "Let me look." }] },
        calls("a", "query_state", {}),
        calls("b", "query_job", { jobId: 1 }),
        result("a"),
        result("b"),
      ],
    });
    expect(third).toEqual({
      ...same,
      input: [
        ...second.input,
        { type: "reasoning", id: "rs_2", encrypted_content: "secret-2", summary: [{ type: "summary_text", text: "It fits." }] },
        { role: "assistant", content: "I put it on m1." },
        calls("c", "enqueue", { entries: [{ machine: "m1", jobId: 1, count: 1 }], reason: "it is free" }),
        result("c"),
      ],
    });
  });

  it.each<[what: string, answer: () => Response | Error, error: RegExp]>([
    ["breaks off", () => stream(...text("msg_1", "I will")), /^OpenAI's answer broke off before its end\.$/],
    ["breaks off before it says anything", () => stream(), /^OpenAI's answer broke off before its end\.$/],
    ["is cut by a lost connection at its beginning", () => cut(stream()), /^OpenAI's answer broke off before its end\.$/],
    ["is cut by a lost connection", () => cut(stream(...text("msg_1", "I will"))), /^OpenAI's answer broke off before its end\.$/],
    ["is incomplete", () => stream(...text("msg_1", "I will"), incomplete("max_output_tokens")), /did not complete its answer: max_output_tokens/],
    ["is incomplete for no given reason", () => stream(...toolCall("a", "query_state", {}), incomplete()), /did not complete its answer: it gave no reason/],
    ["fails at once", () => stream(failed("server_error", "Something broke.")), /^Something broke\. \(server_error\)$/],
    ["fails after it began", () => stream(...text("msg_1", "I will"), failed("server_error", "Something broke.")), /^Something broke\. \(server_error\)$/],
    ["is refused", () => json(403, { error: { code: "subscription_sharing_route_not_supported", message: "Not this way." } }), /^Not this way\. \(subscription_sharing_route_not_supported\)$/],
    ["is refused at the door", () => json(403, { detail: "Not in your region." }), /^Not in your region\. \(HTTP 403\)$/],
    ["cannot be asked for", () => new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") }), /ECONNREFUSED/],
  ])("fails if the answer %s", async (_, answer, error) => {
    const c = await onPlan();
    openai.next.push({ url: RESPONSES, answer: answer() });
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await c.slaim.policy.idle();
    expect(await runs(c)).toMatchObject([{ error: expect.stringMatching(error) }]);
    expect(openai.to(RESPONSES)).toHaveLength(1); // no tool was called for a next step
    expect((await view(c)).restsUntil).toBeNull();
  });
});

describe("the limit of the subscription", () => {
  const limits: [how: string, answer: () => Response][] = [
    ["a refused request", limitReached],
    ["a stream that fails at once", () => stream(failed("subscription_sharing_usage_limit_exceeded", "Usage limit exceeded."))],
    ["a stream that fails later", () => stream(...text("msg_1", "I will"), failed("subscription_sharing_usage_limit_exceeded", "Usage limit exceeded."))],
  ];

  it.each(limits)("shows as %s; without another model nothing is asked of OpenAI until the rest is over", async (_, answer) => {
    const c = await onPlan({ agentPausesMs: THREE_ROUNDS });
    openai.answers.push(answer());
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(async () => expect(await runs(c)).toHaveLength(3));
    await c.slaim.policy.idle();
    expect(openai.to(RESPONSES)).toHaveLength(1);
    for (const run of await runs(c)) expect(run.error).toMatch(/limit of the ChatGPT subscription.*reached: https:\/\/chatgpt\.com\/settings\/usage shows it/);
    const { state, restsUntil, restReason } = await view(c);
    expect(state).toBe("connected");
    expect(restReason).toMatch(/limit of the ChatGPT subscription/);
    expect(restsUntil - Date.now()).toBeGreaterThan(REST_MS - 5000);

    pass(REST_MS);
    expect(await view(c)).toMatchObject({ restsUntil: null, restReason: null });
    expect(await access(c)).toBe("access-token-2");
  });

  it("sends the next attempt to the next model, and the runs after it, until the rest is over", async () => {
    const c = await onPlan({ agentPausesMs: THREE_ROUNDS });
    await addModel(c, other);
    openai.answers.push(limitReached(), says("Done."));
    answersFor(plain(), plain());
    const ask = async () => {
      await c.api("admin", "PUT", "/api/admin/note", { note: `${Math.random()}`, expected: c.slaim.store.getGlobalNote() });
      await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "Done." }));
      await c.slaim.policy.idle();
      return (await runs(c)).map((r) => r.provider);
    };
    expect(await ask()).toEqual(["openai", "chatgpt"]);
    expect(await ask()).toEqual(["openai", "openai", "chatgpt"]);
    pass(REST_MS);
    expect(await ask()).toEqual(["chatgpt", "openai", "openai", "chatgpt"]);
  });

  it("leaves the next model all of its attempts, the first of them at once", async () => {
    const c = await onPlan({ agentPausesMs: THREE_ROUNDS });
    await addModel(c, other);
    openai.answers.push(limitReached());
    answersFor(down(), down(), down());
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(async () => expect((await runs(c)).filter((r) => r.finishedAt)).toHaveLength(4));
    await c.slaim.policy.idle();
    expect((await runs(c)).map((r) => r.provider)).toEqual(["openai", "openai", "openai", "chatgpt"]);
    expect((await c.api("bob", "GET", "/api/agent/status")).body.failing.nextAttemptAt).toBeGreaterThan(Date.now() + 1e8);
  });

  it("makes no pause before the next model, nor while the subscription is left alone", async () => {
    const c = await onPlan({ agentPausesMs: NEVER });
    await addModel(c, other);
    openai.answers.push(limitReached());
    answersFor(plain(), down());
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ provider: "openai", summary: "Done." }));
    await c.api("alice", "POST", "/api/sessions", { text: "once more" });
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ provider: "openai", error: "down" }));
  });

  it("reached during a pause: it goes on with the next model", async () => {
    const c = await onPlan({ agentPausesMs: [100, 1e9] });
    await addModel(c, other);
    const { id, since } = await view(c);
    openai.next.push({ url: RESPONSES, answer: async () => (setTimeout(() => c.slaim.chatgpt.account(id).leaveAlone(since, "The limit was reached."), 20), down()) });
    answersFor(down(), plain());
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "Done." }));
    expect((await runs(c)).map((r) => r.provider)).toEqual(["openai", "openai", "chatgpt"]);
  });

  it("of a subscription that is the last model ends the round, and those after it end with the model before", async () => {
    const c = cluster({ agentPausesMs: THREE_ROUNDS });
    await addModel(c, other);
    await signIn(c);
    answersFor(down(), down(), down());
    openai.answers.push(limitReached());
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(async () => expect((await runs(c)).filter((r) => r.finishedAt)).toHaveLength(4));
    await c.slaim.policy.idle();
    expect((await runs(c)).map((r) => r.provider)).toEqual(["openai", "openai", "chatgpt", "openai"]);
    expect((await c.api("bob", "GET", "/api/agent/status")).body.failing.nextAttemptAt).toBeGreaterThan(Date.now() + 1e8);
  });

  it("is not the only reason to turn to the next model: a session that OpenAI has ended is another", async () => {
    const c = await onPlan({ agentPausesMs: THREE_ROUNDS });
    await addModel(c, other);
    openai.disconnect();
    pass(HOUR);
    answersFor(plain());
    await c.api("admin", "PUT", "/api/admin/note", { note: "be kind", expected: "" });
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ provider: "openai", summary: "Done." }));
    expect((await runs(c))[1]).toMatchObject({ provider: "chatgpt", error: expect.stringMatching(/must sign in again/) });
    expect((await view(c)).state).toBe("expired");
  });

  it("is over once a test succeeds: what waits is tried at once", async () => {
    const c = await onPlan();
    openai.answers.push(limitReached(), limitReached(), says("OK"), says("Done."));
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await c.slaim.policy.idle();
    pass(1000);
    expect(await test(c)).toEqual({ ok: false, error: expect.stringMatching(/limit of the ChatGPT subscription/) });
    expect((await view(c)).restsUntil).toBe(Date.now() + REST_MS);
    expect(await runs(c)).toHaveLength(1);
    expect(await test(c)).toEqual({ ok: true });
    expect((await view(c)).restsUntil).toBeNull();
    await c.slaim.policy.idle();
    expect(await runs(c)).toMatchObject([{ error: null }, { error: expect.any(String) }]);
  });

  it("is not over with a test that fails for another reason", async () => {
    const c = await onPlan();
    openai.answers.push(limitReached());
    await test(c);
    const { restsUntil } = await view(c);
    expect(restsUntil).not.toBeNull();
    pass(1000);
    openai.next.push({ url: RESPONSES, answer: down() });
    expect(await test(c)).toEqual({ ok: false, error: "down (HTTP 500)" });
    expect((await view(c)).restsUntil).toBe(restsUntil);
    expect(await test(c)).toEqual({ ok: true });
    expect((await view(c)).restsUntil).toBeNull();
  });

  it("holds for runs also while a test is under way", async () => {
    const c = await onPlan();
    await addModel(c, other);
    openai.answers.push(limitReached());
    await test(c);
    let answer!: (r: Response) => void;
    openai.next.push({ url: RESPONSES, answer: () => new Promise((r) => (answer = r)) });
    const testing = test(c);
    await vi.waitFor(() => expect(openai.to(RESPONSES)).toHaveLength(2));
    answersFor(plain());
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await vi.waitFor(async () => expect((await runs(c))[0]?.finishedAt).toBeTruthy());
    expect(await runs(c)).toMatchObject([{ provider: "openai", summary: "Done." }]);
    expect((await view(c)).restsUntil).not.toBeNull();
    answer(says("OK"));
    expect(await testing).toEqual({ ok: true });
    expect((await view(c)).restsUntil).toBeNull();
  });

  it("is left as it is by a test that began before it, or with another session", async () => {
    const c = await onPlan();
    const testing = async () => {
      let answer!: (r: Response) => void;
      const before = openai.to(RESPONSES).length;
      openai.next.push({ url: RESPONSES, answer: () => new Promise((r) => (answer = r)) });
      const result = test(c);
      await vi.waitFor(() => expect(openai.to(RESPONSES)).toHaveLength(before + 1));
      return async (r: Response) => (answer(r), result);
    };
    const reach = async () => (openai.answers.push(limitReached()), await test(c), (await view(c)).restsUntil);

    // Begun before the limit was reached, and again during an earlier rest.
    for (let i = 0; i < 2; i++) {
      const end = await testing();
      pass(1000);
      const restsUntil = await reach();
      expect(await end(says("OK"))).toEqual({ ok: true });
      expect((await view(c)).restsUntil).toBe(restsUntil);
    }

    const ends = [await testing(), await testing()];
    await signOut(c);
    pass(1000);
    await signIn(c);
    expect((await ends[0]!(limitReached())).ok).toBe(false);
    expect((await view(c)).restsUntil).toBeNull();
    const restsUntil = await reach();
    expect((await ends[1]!(says("OK"))).ok).toBe(false); // it says nothing about the new session
    expect((await view(c)).restsUntil).toBe(restsUntil);
  });

  it("is over with a new sign-in", async () => {
    const c = await onPlan();
    openai.answers.push(limitReached());
    expect((await test(c)).ok).toBe(false);
    expect((await view(c)).restsUntil).not.toBeNull();
    await signOut(c);
    await signIn(c);
    expect((await view(c)).restsUntil).toBeNull();
  });

  const refused = (status: number, code: string, param: unknown) => () => json(status, { error: { code: `subscription_sharing_${code}`, message: "No.", param } });
  const refusals: [what: string, answer: () => Response, reason: RegExp][] = [
    ["an account that may not use its subscription here", refused(403, "user_not_eligible", null), /^OpenAI does not let slaim use the ChatGPT subscription of this account: .*does not allow it\.$/],
    ["a request that is not supported", refused(400, "unsupported_capability", "tools[0].type"), /^With a ChatGPT subscription OpenAI does not support something that slaim asks for: it names "tools\[0\]\.type"\.$/],
    ["a request that is not supported, with more than the name of a field", refused(400, "unsupported_capability", "you sent access-token-2"), /asks for, which may be the model\.$/],
  ];

  it.each(refusals)("is not the only reason to leave it alone: %s is another, asked about once per rest", async (_, answer, reason) => {
    const c = await onPlan({ agentPausesMs: [5] });
    openai.answers.push(answer(), answer());
    await c.api("alice", "POST", "/api/sessions", { text: "please" });
    for (const asked of [1, 2]) {
      const before = (await runs(c)).length;
      await vi.waitFor(async () => expect((await runs(c)).length).toBeGreaterThan(before + 9));
      expect(openai.to(RESPONSES)).toHaveLength(asked);
      expect((await view(c)).restReason).toMatch(reason);
      expect((await runs(c))[0].error).toContain((await view(c)).restReason);
      pass(REST_MS);
    }
    await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ summary: "OK" }));
    expect(openai.to(RESPONSES)).toHaveLength(3);
    expect((await view(c)).restsUntil).toBeNull();
  });

  it.each(refusals)("leaves the work to the next model after %s", async (_, answer, reason) => {
    const c = await onPlan({ agentPausesMs: THREE_ROUNDS });
    await addModel(c, other);
    openai.answers.push(answer());
    answersFor(plain(), plain());
    for (const text of ["please", "once more"]) {
      await c.api("alice", "POST", "/api/sessions", { text });
      await vi.waitFor(async () => expect((await runs(c))[0]).toMatchObject({ provider: "openai", summary: "Done." }));
      await c.slaim.policy.idle();
    }
    expect((await runs(c)).map((r) => r.provider)).toEqual(["openai", "openai", "chatgpt"]);
    expect((await runs(c))[2].error).toMatch(reason);
    expect(openai.to(RESPONSES)).toHaveLength(1);
  });
});
