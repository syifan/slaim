import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import type { Job, Task, User } from "../api/types.ts";
import { renderApp } from "../test/render.tsx";
import { JobDetail } from "./JobDetail.tsx";

const me: User = { login: "me", isAdmin: false, quotaCores: null, createdAt: 0 };
const job = (tasks: number, name = "sweep"): Job => ({
  id: 1, user: "me", name, state: "pending", intent: "", priority: 0, cores: 1, memoryMb: 512, gpus: 0, diskMb: 0, os: null, arch: null, labels: [],
  held: false, cancelled: false, longWaitNotifiedAt: null, createdAt: 1, taskCounts: { pending: tasks },
});

test("when the task list shrinks below the open page, the request and the pager fall back together", async () => {
  let current = job(101);
  const fetch = vi.fn(async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input) === "/api/jobs/1" ? current : [])));
  vi.stubGlobal("fetch", fetch);
  const requested = () => fetch.mock.calls.map((call) => String(call[0])).filter((url) => url.includes("/tasks"));
  const { queryClient } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");

  await userEvent.click(await screen.findByRole("button", { name: "2" }));
  await waitFor(() => expect(requested().at(-1)).toBe("/api/jobs/1/tasks?limit=100&offset=100"));

  current = job(99);
  fetch.mockClear();
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/jobs/1"], exact: true }));
  // One page is left: no pager, and the list falls back to the first page.
  await waitFor(() => expect(screen.queryByRole("button", { name: "2" })).toBeNull());
  await act(() => queryClient.refetchQueries({ type: "active", predicate: ({ queryKey }) => String(queryKey[0]).includes("/tasks") }));
  expect(requested()).toEqual(["/api/jobs/1/tasks?limit=100"]);
});

const task = (id: number, change: Partial<Task>): Task => ({
  id, jobId: 1, idx: id, command: `./sim ${id}`, env: {}, fingerprint: "./sim", state: "pending", machine: null, attempt: 0,
  exitCode: null, peakMemoryMb: null, placedAt: null, startedAt: null, finishedAt: null, stderrTail: null, errorLine: null, ...change,
});

test("attempts count from 0: a first attempt shows as 0, a task never placed shows none", async () => {
  const tasks = [task(1, { state: "running", machine: "marin-1", placedAt: 5, startedAt: 6 }), task(2, {}), task(3, { state: "lost", attempt: 1 })];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => new Response(JSON.stringify(String(input) === "/api/jobs/1" ? job(3) : String(input).includes("/tasks") ? tasks : [])));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  const attempt = async (id: number) => {
    const row = (await screen.findByText(`./sim ${id}`)).closest("tr")!;
    const column = screen.getAllByRole("columnheader").findIndex((th) => th.textContent === "Attempt");
    return within(row).getAllByRole("cell")[column]!.textContent;
  };
  expect(await attempt(1)).toBe("0");
  expect(await attempt(2)).toBe("");
  expect(await attempt(3)).toBe("1");
});

test("a job whose refresh fails stays on screen, marked as old", async () => {
  let down = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (down) return new Response(JSON.stringify({ error: "the head says no" }), { status: 403 });
    return new Response(JSON.stringify(String(input) === "/api/jobs/1" ? job(3, "kept") : []));
  });
  const { queryClient } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  await screen.findByRole("heading", { name: "Job #1 kept" });
  down = true;
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/jobs/1"], exact: true }));
  expect(await screen.findByText("Could not refresh")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "Job #1 kept" })).toBeTruthy();
  down = false;
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/jobs/1"], exact: true }));
  await waitFor(() => expect(screen.queryByText("Could not refresh")).toBeNull());
});
