import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { setToken } from "../api/client.ts";
import type { Job, User } from "../api/types.ts";
import { fakeFetch, renderApp } from "../test/render.tsx";
import { Jobs } from "./Jobs.tsx";

const me: User = { login: "me", isAdmin: false, quotaCores: null, createdAt: 0 };
const job = (id: number, user: string, state: Job["state"], name: string): Job => ({
  id, user, name, state, intent: "", priority: 0, cores: 2, memoryMb: 4096, gpus: 0, diskMb: 0, os: null, arch: null, labels: [],
  held: false, cancelled: false, longWaitNotifiedAt: null, createdAt: 1_800_000_000_000, taskCounts: { [state === "held" ? "pending" : state]: 3 },
});
const mine = job(1, "me", "running", "fir sweep");
const theirs = job(2, "alice", "succeeded", "training");

function serve() {
  const fetch = vi.fn(
    fakeFetch({
      "GET /api/jobs?limit=500": { body: [theirs, mine] },
      "GET /api/jobs?user=me&limit=500": { body: [mine] },
      "GET /api/jobs?active=true&limit=500": { body: [mine] },
    }),
  );
  vi.stubGlobal("fetch", fetch);
  setToken("secret");
  return fetch;
}

test("lists the jobs the API returns, and asks it again for the user's own", async () => {
  const fetch = serve();
  renderApp(<Jobs me={me} />, "/jobs");

  expect(await screen.findByRole("link", { name: "#1 fir sweep" })).toHaveProperty("pathname", "/jobs/1");
  expect(screen.getByRole("link", { name: "#2 training" })).toBeTruthy();
  expect(screen.getAllByText("2 cores, 4.0 GB")).toHaveLength(2);
  expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ authorization: "Bearer secret" });

  await userEvent.click(screen.getByRole("switch", { name: "Mine" }));
  await waitFor(() => expect(screen.queryByRole("link", { name: "#2 training" })).toBeNull());
  expect(screen.getByRole("link", { name: "#1 fir sweep" })).toBeTruthy();
  expect(fetch.mock.calls.map((call) => call[0])).toContain("/api/jobs?user=me&limit=500");
});

test("a state from the address filters the list", async () => {
  serve();
  renderApp(<Jobs me={me} />, "/jobs?state=succeeded");
  expect(await screen.findByRole("link", { name: "#2 training" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "#1 fir sweep" })).toBeNull();
});

test("a user called \"all\" can be filtered for", async () => {
  const fetch = serve();
  renderApp(<Jobs me={me} />, "/jobs");
  await screen.findByRole("link", { name: "#1 fir sweep" });
  await userEvent.type(screen.getByLabelText("User"), "all{Enter}");
  await waitFor(() => expect(fetch.mock.calls.map((call) => call[0])).toContain("/api/jobs?user=all&limit=500"));
});

test("a failed load is reported", async () => {
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/jobs?limit=500": { status: 403, body: { error: "the head says no" } } }));
  renderApp(<Jobs me={me} />, "/jobs");
  expect((await screen.findByRole("alert")).textContent).toContain("the head says no");
});

test("a refresh that fails keeps the list with a warning, which the next good one removes", async () => {
  let down = false;
  vi.stubGlobal("fetch", async () => (down ? new Response(JSON.stringify({ error: "the head says no" }), { status: 403 }) : new Response(JSON.stringify([mine]))));
  const { queryClient } = renderApp(<Jobs me={me} />, "/jobs");
  await screen.findByRole("link", { name: "#1 fir sweep" });
  expect(screen.queryByText("Could not refresh")).toBeNull();

  down = true;
  await act(() => queryClient.refetchQueries());
  expect(await screen.findByText("Could not refresh")).toBeTruthy();
  expect(screen.getByText(/the head says no/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "#1 fir sweep" })).toBeTruthy();

  down = false;
  await act(() => queryClient.refetchQueries());
  await waitFor(() => expect(screen.queryByText("Could not refresh")).toBeNull());
  expect(screen.getByRole("link", { name: "#1 fir sweep" })).toBeTruthy();
});
