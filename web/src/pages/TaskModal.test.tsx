import { act, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { Task } from "../api/types.ts";
import { renderApp } from "../test/render.tsx";
import { TaskModal } from "./TaskModal.tsx";

const task = (change: Partial<Task>): Task => ({
  id: 7, jobId: 1, idx: 0, command: "./sim", env: {}, fingerprint: "./sim", commandKey: "key", cores: 1, memoryMb: 512, gpus: 0, diskMb: 0, state: "running", machine: "marin-1", queuePos: null, enqueuedAt: null, attempt: 1, estimateMinutes: null,
  exitCode: null, peakMemoryMb: null, placedAt: 1, startedAt: 2, finishedAt: null, stderrTail: null, errorLine: null, failureKey: null, ...change,
});

test("the output shown is that of the task's current attempt, and is read again when the task ends", async () => {
  let current = task({});
  let stdout = "first attempt, so far";
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    switch (String(input)) {
      case "/api/tasks/7":
        return new Response(JSON.stringify(current));
      case "/api/tasks/7/files":
        return new Response(JSON.stringify([{ path: "stdout", size: stdout.length }, { path: `result-${current.attempt}.csv`, size: 10 }]));
      case "/api/tasks/7/files/stdout":
        return new Response(stdout);
      default:
        return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }
  });
  const { queryClient } = renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  expect(await screen.findByText("first attempt, so far")).toBeTruthy();
  expect(screen.getByText("result-1.csv")).toBeTruthy();

  // Only the task itself is fetched again, as its regular poll does; the files follow from what it says.
  const taskChanges = (next: Task, output: string) => {
    current = next;
    stdout = output;
    return act(() => queryClient.refetchQueries({ queryKey: ["/api/tasks/7"], exact: true }));
  };

  // The task is lost and retried: the first attempt's output is not passed off as the second's.
  await taskChanges(task({ attempt: 2 }), "second attempt");
  expect(await screen.findByText("second attempt")).toBeTruthy();
  expect(screen.queryByText("first attempt, so far")).toBeNull();
  expect(screen.getByText("result-2.csv")).toBeTruthy();
  expect(screen.queryByText("result-1.csv")).toBeNull();

  // It finishes: the complete output is fetched, although polling stops.
  await taskChanges(task({ attempt: 2, state: "succeeded", exitCode: 0, finishedAt: 3 }), "second attempt, complete");
  expect(await screen.findByText("second attempt, complete")).toBeTruthy();
});

test.each([
  [{ state: "queued", machine: null }, "in the global queue"],
  [{ state: "pending", machine: "marin-2" }, "in the queue of marin-2"],
  [{ state: "cancelled", machine: null, startedAt: null, placedAt: null, finishedAt: 3 }, "never started"],
  [{ state: "cancelled", machine: "marin-1", finishedAt: 3 }, "marin-1"],
] as [Partial<Task>, string][])("says where a %o task is, or ran: %s", async (change, where) => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input) === "/api/tasks/7" ? new Response(JSON.stringify(task(change))) : new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
  renderApp(<TaskModal taskId={7} cancelFor={null} onClose={() => {}} />);
  expect(await screen.findByText(where)).toBeTruthy();
  if (where !== "marin-1") expect(screen.getByText(/No output for the current attempt yet/)).toBeTruthy();
});
