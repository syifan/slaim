import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { useLocation } from "wouter";
import { renderApp } from "../test/render.tsx";
import { GoTo, targetsFor } from "./GoTo.tsx";

test("a number is a job or a task; t12 only a task; other text a machine, then a search", () => {
  expect(targetsFor("  ", [])).toEqual([]);
  expect(targetsFor("#42", [])).toEqual([{ kind: "job", id: 42 }, { kind: "task", id: 42 }]);
  expect(targetsFor("t12", [])).toEqual([{ kind: "task", id: 12 }]);
  expect(targetsFor("task #12", [])).toEqual([{ kind: "task", id: 12 }]);
  // An exact name comes first.
  expect(targetsFor("epyc-1", ["epyc-10", "epyc-1", "gpu-1"])).toEqual([
    { kind: "machine", name: "epyc-1" },
    { kind: "machine", name: "epyc-10" },
    { kind: "search", text: "epyc-1" },
  ]);
  expect(targetsFor("cache sweep", ["epyc-1"])).toEqual([{ kind: "search", text: "cache sweep" }]);
});

test("a task's lookup that answers after a newer choice is dropped", async () => {
  let answer: (r: Response) => void = () => {};
  vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
    String(input) === "/api/tasks/12" ? new Promise<Response>((resolve) => (answer = resolve)) : Promise.resolve(new Response("[]")),
  );
  Element.prototype.scrollIntoView ??= () => {}; // jsdom has none; the box's list calls it
  const Where = () => <output>{useLocation()[0]}</output>;
  renderApp(<><GoTo /><Where /></>, "/");
  const box = screen.getByPlaceholderText("Go to job, task or machine…");
  await userEvent.type(box, "t12{Enter}");
  await userEvent.type(box, "#5{Enter}");
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("/jobs/5"));
  await act(async () => answer(new Response(JSON.stringify({ id: 12, jobId: 3 }))));
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.getByRole("status").textContent).toBe("/jobs/5");
});
