import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { useState } from "react";
import { useLocation, useSearch } from "wouter";
import { fakeFetch, renderApp } from "../test/render.tsx";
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
  // A name that reads as a number is offered too, after what the number means; names that only contain it are not.
  expect(targetsFor("42", ["node-42", "42"])).toEqual([{ kind: "job", id: 42 }, { kind: "task", id: 42 }, { kind: "machine", name: "42" }]);
  expect(targetsFor("t12", ["T12", "t120"])).toEqual([{ kind: "task", id: 12 }, { kind: "machine", name: "T12" }]);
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

test("in the drawer, the box stays until a task's lookup has led to its job; a failed lookup keeps it open", async () => {
  Element.prototype.scrollIntoView ??= () => {};
  let answer: (r: Response) => void = () => {};
  vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
    String(input).startsWith("/api/tasks/") ? new Promise<Response>((resolve) => (answer = resolve)) : Promise.resolve(new Response("[]")),
  );
  // As the drawer does: closing it ends the box.
  function Drawer() {
    const [open, setOpen] = useState(true);
    return open ? <GoTo onDone={() => setOpen(false)} /> : <p>closed</p>;
  }
  const Where = () => <output>{useLocation()[0]}</output>;
  renderApp(<><Drawer /><Where /></>, "/");
  const box = () => screen.getByPlaceholderText("Go to job, task or machine…");

  await userEvent.type(box(), "t99{Enter}");
  await act(async () => answer(new Response(JSON.stringify({ error: "no such task" }), { status: 404 })));
  expect(box()).toBeTruthy(); // still open, to try again

  await userEvent.type(box(), "t12{Enter}");
  expect(box()).toBeTruthy(); // open while the task is looked up
  await act(async () => answer(new Response(JSON.stringify({ id: 12, jobId: 3 }))));
  await waitFor(() => expect(screen.getByRole("status").textContent).toBe("/jobs/3"));
  expect(screen.getByText("closed")).toBeTruthy();
});

test("a machine whose name starts with a digit is found, also before the machines were read", async () => {
  Element.prototype.scrollIntoView ??= () => {};
  const fetch = vi.fn(fakeFetch({ "GET /api/machines": { body: [{ name: "2gpu-01" }, { name: "epyc-001" }] } }));
  vi.stubGlobal("fetch", fetch);
  renderApp(<GoTo />, "/");
  await userEvent.type(screen.getByPlaceholderText("Go to job, task or machine…"), "2gpu");
  expect(await screen.findByText("Machine 2gpu-01")).toBeTruthy();
  // "#25" can be no machine: none are asked for.
  fetch.mockClear();
  await userEvent.clear(screen.getByPlaceholderText("Go to job, task or machine…"));
  await userEvent.type(screen.getByPlaceholderText("Go to job, task or machine…"), "#25");
  expect(await screen.findByText("Job #25")).toBeTruthy();
  expect(fetch.mock.calls.filter((call) => String(call[0]) === "/api/machines")).toHaveLength(0);
});

test.each(["42", "t12"])("a machine named %s can be picked", async (name) => {
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/machines": { body: [{ name }] } }));
  const Where = () => <output>{useLocation()[0]}?{useSearch()}</output>;
  renderApp(<><GoTo /><Where /></>, "/");
  await userEvent.type(screen.getByPlaceholderText("Go to job, task or machine…"), name);
  await userEvent.click(await screen.findByText(`Machine ${name}`));
  expect(screen.getByRole("status").textContent).toBe(`/machines?q=${name}`);
});
