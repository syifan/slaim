import { describe, expect, it } from "vitest";
import { hashToken } from "../src/auth.ts";
import { GITHUB_CLIENT_ID } from "../src/config.ts";
import { job, testCluster } from "./helpers.ts";

/** A stand-in for GitHub: answers the device-flow endpoints from a script and records the calls. */
function fakeGitHub(tokenAnswers: Record<string, unknown>[], login = "alice") {
  const calls: { url: string; body: any; authorization?: string }[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    const headers = init.headers as Record<string, string>;
    calls.push({ url, body: init.body ? JSON.parse(init.body as string) : undefined, authorization: headers.authorization });
    if (url === "https://github.com/login/device/code") {
      return Response.json({ device_code: "dev-123", user_code: "ABCD-1234", verification_uri: "https://github.com/login/device", interval: 5, expires_in: 900 });
    }
    if (url === "https://github.com/login/oauth/access_token") return Response.json(tokenAnswers.shift());
    if (url === "https://api.github.com/user") return Response.json({ login });
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe("dev mode", () => {
  it("logs in known users without GitHub and refuses unknown ones", async () => {
    const c = testCluster();
    const ok = await c.api(null, "POST", "/api/auth/dev-login", { login: "alice" });
    expect(ok.body).toMatchObject({ status: "ok", login: "alice" });
    const me = await c.slaim.app.request("/api/me", { headers: { authorization: `Bearer ${ok.body.token}` } });
    expect(await me.json()).toMatchObject({ login: "alice", isAdmin: false });
    expect((await c.api(null, "POST", "/api/auth/dev-login", { login: "mallory" })).body).toEqual({ status: "not_allowed", login: "mallory" });
  });

  it("is off unless configured", async () => {
    const c = testCluster({ config: { auth: { admins: ["admin"] } } });
    expect((await c.api(null, "POST", "/api/auth/dev-login", { login: "admin" })).body.status).toBe("failed");
    expect((await c.api(null, "GET", "/api/info")).body.devMode).toBe(false);
  });
});

describe("tokens", () => {
  it("rejects requests without a valid token", async () => {
    const c = testCluster();
    expect((await c.api(null, "GET", "/api/jobs")).status).toBe(401);
    expect((await c.api(null, "GET", "/api/jobs", undefined, { authorization: "Bearer nope" })).status).toBe(401);
    expect((await c.api(null, "GET", "/api/admin/users")).status).toBe(401);
  });

  it("creates, lists and revokes personal tokens, storing only hashes", async () => {
    const c = testCluster();
    const created = await c.api("alice", "POST", "/api/tokens", { name: "my agent" });
    expect(created.status).toBe(201);
    const { token, id } = created.body;
    expect(token).toMatch(/^slaim_pat_/);

    const withToken = { authorization: `Bearer ${token}` };
    expect((await c.api(null, "GET", "/api/me", undefined, withToken)).body.login).toBe("alice");

    const list = (await c.api("alice", "GET", "/api/tokens")).body;
    expect(list.map((t: any) => [t.name, t.kind])).toEqual([["website login", "session"], ["my agent", "api"]]);
    expect(JSON.stringify(list)).not.toContain(token);
    expect(list[1].lastUsedAt).toBeGreaterThan(0);
    // The database holds the hash, never the token.
    expect(c.slaim.store.useToken(hashToken(token))).toMatchObject({ user: { login: "alice" }, token: { kind: "api" } });
    expect(c.slaim.store.useToken(token)).toBeUndefined();

    expect((await c.api("bob", "DELETE", `/api/tokens/${id}`)).status).toBe(404); // not bob's
    expect((await c.api("alice", "DELETE", `/api/tokens/${id}`)).status).toBe(200);
    expect((await c.api(null, "GET", "/api/me", undefined, withToken)).status).toBe(401);
  });

  it("stops working when the user is removed", async () => {
    const c = testCluster();
    const { token } = (await c.api("bob", "POST", "/api/tokens", { name: "t" })).body;
    await c.api("admin", "DELETE", "/api/admin/users/bob");
    expect((await c.api(null, "GET", "/api/me", undefined, { authorization: `Bearer ${token}` })).status).toBe(401);
  });
});

describe("GitHub device flow", () => {
  it("shows a code, polls until GitHub confirms and issues a session token", async () => {
    const gh = fakeGitHub([{ error: "authorization_pending" }, { error: "slow_down", interval: 10 }, { access_token: "gho_secret" }], "Alice");
    const c = testCluster({ fetch: gh.fetch, config: { auth: { admins: ["admin"] } } });

    const start = await c.api(null, "POST", "/api/auth/device/start");
    expect(start.body).toEqual({ deviceCode: "dev-123", userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", interval: 5, expiresIn: 900 });
    expect(gh.calls[0]!.body).toEqual({ client_id: GITHUB_CLIENT_ID });

    const poll = () => c.api(null, "POST", "/api/auth/device/poll", { deviceCode: "dev-123" });
    expect((await poll()).body).toEqual({ status: "pending" });
    expect((await poll()).body).toEqual({ status: "pending", interval: 10 });
    const done = (await poll()).body;
    // GitHub logins are case-insensitive; the stored spelling wins.
    expect(done).toMatchObject({ status: "ok", login: "alice" });
    expect(gh.calls[1]!.body).toEqual({
      client_id: GITHUB_CLIENT_ID,
      device_code: "dev-123",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    expect(gh.calls.at(-1)).toMatchObject({ url: "https://api.github.com/user", authorization: "Bearer gho_secret" });
    expect((await c.api(null, "GET", "/api/me", undefined, { authorization: `Bearer ${done.token}` })).body.login).toBe("alice");
  });

  it("turns away GitHub users who are not members", async () => {
    const gh = fakeGitHub([{ access_token: "gho_x" }], "stranger");
    const c = testCluster({ fetch: gh.fetch });
    const r = await c.api(null, "POST", "/api/auth/device/poll", { deviceCode: "dev-123" });
    expect(r.body).toEqual({ status: "not_allowed", login: "stranger" });
  });

  it("reports an expired or refused code", async () => {
    const gh = fakeGitHub([{ error: "expired_token" }, { error: "access_denied" }]);
    const c = testCluster({ fetch: gh.fetch });
    const poll = () => c.api(null, "POST", "/api/auth/device/poll", { deviceCode: "dev-123" });
    expect((await poll()).body).toEqual({ status: "failed", error: "expired_token" });
    expect((await poll()).body).toEqual({ status: "failed", error: "access_denied" });
  });
});

describe("users and admins", () => {
  it("makes the configured admins admins, and lets only admins manage users", async () => {
    const c = testCluster();
    expect((await c.api("admin", "GET", "/api/me")).body.isAdmin).toBe(true);
    expect((await c.api("alice", "GET", "/api/admin/users")).status).toBe(403);
    expect((await c.api("alice", "PUT", "/api/admin/users/alice", { isAdmin: true })).status).toBe(403);

    expect((await c.api("admin", "PUT", "/api/admin/users/carol", { isAdmin: false })).body).toMatchObject({ login: "carol", isAdmin: false });
    expect((await c.api("carol", "GET", "/api/me")).status).toBe(200);
    await c.api("admin", "PUT", "/api/admin/users/carol", { isAdmin: true });
    expect((await c.api("carol", "GET", "/api/admin/users")).body.map((u: any) => [u.login, u.isAdmin])).toEqual([
      ["admin", true],
      ["alice", false],
      ["bob", false],
      ["carol", true],
    ]);
    // Users have no quotas: what each may use is the policy agent's to decide.
    expect((await c.api("admin", "PUT", "/api/admin/users/carol", { quotaCores: 16 })).status).toBe(400);
  });

  it("treats GitHub logins as case-insensitive: one identity per user", async () => {
    // An existing database knows the user as "Alice-Dev"; the config names the admin "alice-dev".
    const first = testCluster();
    first.slaim.store.upsertUser("Alice-Dev", false);
    await first.slaim.stop();
    const c = testCluster({ dataDir: first.dataDir, config: { auth: { admins: ["alice-dev", "ADMIN"], devMode: true } } });
    const users = c.slaim.store.listUsers().map((u) => [u.login, u.isAdmin]);
    expect(users).toEqual([["admin", true], ["alice", false], ["Alice-Dev", true], ["bob", false]]);

    // Any spelling logs in as, and manages, the same user.
    expect((await c.api(null, "POST", "/api/auth/dev-login", { login: "ALICE-dev" })).body).toMatchObject({ status: "ok", login: "Alice-Dev" });
    await c.api("admin", "PUT", "/api/admin/users/alice-DEV", { isAdmin: false });
    expect(c.slaim.store.getUser("alice-dev")).toMatchObject({ login: "Alice-Dev", isAdmin: false });
    expect((await c.api("admin", "DELETE", "/api/admin/users/ALICE-DEV")).status).toBe(200);
    expect(c.slaim.store.listUsers()).toHaveLength(3);
  });

  it("adding a user who exists changes nothing; roles change only when a role is given", async () => {
    const c = testCluster();
    await c.api("admin", "PUT", "/api/admin/users/alice", { isAdmin: true });
    // "Add user" names no role.
    expect((await c.api("admin", "PUT", "/api/admin/users/ALICE", {})).body).toMatchObject({ login: "alice", isAdmin: true });
    expect((await c.api("alice", "PUT", "/api/admin/users/Admin", {})).body).toMatchObject({ login: "admin", isAdmin: true });
    expect((await c.api("admin", "PUT", "/api/admin/users/carol", {})).body).toMatchObject({ login: "carol", isAdmin: false });
    expect((await c.api("admin", "PUT", "/api/admin/users/Alice", { isAdmin: false })).body).toMatchObject({ login: "alice", isAdmin: false });
  });

  it("knows a user's jobs whatever the spelling of the login", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(2, { hold: true }));
    await c.api("admin", "DELETE", "/api/admin/users/alice");
    await c.api("admin", "PUT", "/api/admin/users/Alice", {});

    // The job submitted as "alice" is still hers: she may start it,
    const login = (await c.api(null, "POST", "/api/auth/dev-login", { login: "Alice" })).body;
    expect(login.login).toBe("Alice");
    const asAlice = { authorization: `Bearer ${login.token}` };
    expect((await c.api(null, "POST", `/api/jobs/${j.id}/start`, undefined, asAlice)).status).toBe(200);
    c.enqueue(j.id, "m1", 1);
    await c.slaim.dispatcher.settled();
    expect((await c.api("admin", "GET", `/api/jobs/${j.id}/tasks`)).body.map((t: any) => t.state)).toEqual(["running", "queued"]);
    expect((await c.api(null, "GET", "/api/jobs?user=alice", undefined, asAlice)).body.map((x: any) => x.id)).toEqual([j.id]);
    // and cancel it.
    expect((await c.api(null, "POST", `/api/jobs/${j.id}/cancel`, undefined, asAlice)).status).toBe(200);
  });

  it("an admin cannot demote or remove themselves, so there always is an admin; another admin can", async () => {
    const c = testCluster();
    await c.api("admin", "PUT", "/api/admin/users/alice", { isAdmin: true });
    expect((await c.api("admin", "PUT", "/api/admin/users/ADMIN", { isAdmin: false })).status).toBe(409);
    expect((await c.api("admin", "DELETE", "/api/admin/users/ADMIN")).status).toBe(409);
    expect(c.slaim.store.getUser("admin")).toMatchObject({ isAdmin: true });

    expect((await c.api("alice", "PUT", "/api/admin/users/admin", { isAdmin: false })).status).toBe(200);
    expect((await c.api("alice", "DELETE", "/api/admin/users/admin")).status).toBe(200);
    expect(c.slaim.store.getUser("admin")).toBeUndefined();
  });

  it.each([["alice", false], ["bob", true]])("an admin who was demoted while their request was read changes no role (%s, admin: %s)", async (login, isAdmin) => {
    const c = testCluster();
    await c.api("admin", "PUT", "/api/admin/users/alice", { isAdmin: true });
    const { token } = (await c.api(null, "POST", "/api/auth/dev-login", { login: "admin" })).body;
    // The body is asked for once the head has checked who sends it.
    let send!: () => void;
    let response!: Promise<Response>;
    const read = new Promise<void>((asked) => {
      const body = new ReadableStream({
        pull: (stream) => new Promise<void>((done) => {
          send = () => (stream.enqueue(new TextEncoder().encode(JSON.stringify({ isAdmin }))), stream.close(), done());
          asked();
        }),
      }, { highWaterMark: 0 });
      const request = new Request(`http://head/api/admin/users/${login}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body, duplex: "half" } as RequestInit);
      response = Promise.resolve(c.slaim.app.request(request));
    });
    await read;
    expect((await c.api("alice", "PUT", "/api/admin/users/admin", { isAdmin: false })).status).toBe(200);
    send();
    expect((await response).status).toBe(403);
    expect(c.slaim.store.getUser(login)).toMatchObject({ isAdmin: !isAdmin });
  });
});
