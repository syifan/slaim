import { expect, test, vi } from "vitest";
import { fakeFetch } from "../test/render.tsx";
import { api, ApiError, getToken, setToken, withQuery } from "./client.ts";

test("sends the token and returns the JSON", async () => {
  setToken("secret");
  const fetch = vi.fn(fakeFetch({ "GET /api/me": { body: { login: "me" } } }));
  vi.stubGlobal("fetch", fetch);
  expect(await api("GET", "/api/me")).toEqual({ login: "me" });
  expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ authorization: "Bearer secret" });
});

test("a 401 clears the token and throws the server's message", async () => {
  setToken("expired");
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/me": { status: 401, body: { error: "missing or invalid token" } } }));
  const error = await api("GET", "/api/me").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 401, message: "missing or invalid token" });
  expect(getToken()).toBeNull();
});

test("a 401 for an older token does not log a newer login out", async () => {
  setToken("old");
  vi.stubGlobal("fetch", async () => {
    setToken("new"); // the user logs in again while the request is under way
    return new Response(JSON.stringify({ error: "missing or invalid token" }), { status: 401 });
  });
  await expect(api("GET", "/api/me")).rejects.toThrow("missing or invalid token");
  expect(getToken()).toBe("new");
});

test("other errors keep the token", async () => {
  setToken("secret");
  vi.stubGlobal("fetch", fakeFetch({ "POST /api/jobs/1/cancel": { status: 403, body: { error: "not your job" } } }));
  await expect(api("POST", "/api/jobs/1/cancel")).rejects.toMatchObject({ status: 403, message: "not your job" });
  expect(getToken()).toBe("secret");
});

test("withQuery leaves out empty parameters", () => {
  expect(withQuery("/api/jobs", { user: "", active: false, limit: 500 })).toBe("/api/jobs?limit=500");
  expect(withQuery("/api/jobs", { user: "me", active: true })).toBe("/api/jobs?user=me&active=true");
  expect(withQuery("/api/jobs", {})).toBe("/api/jobs");
});
