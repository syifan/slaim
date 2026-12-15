import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import type { Job, User } from "../api/types.ts";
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
