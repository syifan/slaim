import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { setToken } from "../api/client.ts";
import type { Job, User } from "../api/types.ts";
import { fakeFetch, renderApp } from "../test/render.tsx";
import { Jobs } from "./Jobs.tsx";

const me: User = { login: "me", isAdmin: false, createdAt: 0 };
const two = { cores: 2, memoryMb: 4096, gpus: 0, diskMb: 0 };
const job = (id: number, user: string, state: Job["state"], name: string): Job => ({
  id, user, name, sessionId: id + 100, state, intent: "", taskResources: { min: two, max: two }, coresInUse: state === "running" ? 6 : 0, os: null, arch: null, labels: [],
  held: false, cancelled: false, acceptsTasks: false, defaultResources: {}, defaultEstimateMinutes: null, waitingSince: 1, longWaitNotifiedAt: null, pendingOn: state === "pending" ? [{ machine: "m1", tasks: 3 }] : [], messages: 0, awaitingReply: false, createdAt: 1_800_000_000_000, taskCounts: { [state === "held" ? "queued" : state]: 3 },
});
const mine = job(1, "me", "running", "fir sweep");
const theirs = job(2, "alice", "succeeded", "training");

const counts = { idle: 0, held: 0, queued: 0, pending: 0, running: 1, unfinished: 1, succeeded: 1, failed: 0, cancelled: 0, finished: 1, failures: 0 };

function serve(extra: Parameters<typeof fakeFetch>[0] = {}) {
  const fetch = vi.fn(
    fakeFetch({
      "GET /api/jobs?state=unfinished&limit=25": { body: [mine] },
      "GET /api/jobs?limit=25": { body: [mine, theirs] },
      "GET /api/jobs?state=finished&days=7&limit=25": { body: [theirs] },
      "GET /api/jobs/counts?days=7": { body: counts },
      ...extra,
    }),
  );
  vi.stubGlobal("fetch", fetch);
  setToken("secret");
  return fetch;
}

const asked = (fetch: ReturnType<typeof serve>) => fetch.mock.calls.map((call) => String(call[0]));

test("shows everyone's unfinished jobs first, with the counts per filter", async () => {
  const fetch = serve();
  renderApp(<Jobs me={me} />, "/jobs");

  expect(await screen.findByRole("link", { name: "fir sweep" })).toHaveProperty("pathname", "/jobs/1");
  expect(screen.queryByRole("link", { name: "training" })).toBeNull();
  expect(screen.getByText("2 cores, 4.0 GB")).toBeTruthy();
  expect(fetch.mock.calls[0]![1]!.headers).toMatchObject({ authorization: "Bearer secret" });
  expect((await screen.findByRole("button", { name: "Unfinished 1" })).getAttribute("aria-pressed")).toBe("true");
  expect(await screen.findByText("1 unfinished, 1 finished in the last 7 days")).toBeTruthy();

  await userEvent.click(screen.getByRole("button", { name: /^All/ }));
  expect(await screen.findByRole("link", { name: "training" })).toBeTruthy();
  expect(asked(fetch)).toContain("/api/jobs?limit=25");
});

test("a job goes by its name; one without a name by how its intent begins, or by its number", async () => {
  const long = `Please give this job the highest priority. ${"I am waiting for its result. ".repeat(10)}`;
  serve({ "GET /api/jobs?state=unfinished&limit=25": { body: [{ ...mine, intent: long }, { ...job(3, "me", "queued", ""), intent: long }, job(4, "me", "queued", "")] } });
  renderApp(<Jobs me={me} />, "/jobs");
  expect((await screen.findByRole("link", { name: "fir sweep" })).getAttribute("href")).toBe("/jobs/1");
  expect(screen.getByRole("link", { name: /^Please give this job .{30,60}…$/ }).getAttribute("href")).toBe("/jobs/3");
  expect(screen.getByRole("link", { name: "Job #4" }).getAttribute("href")).toBe("/jobs/4");
});

test("the filter comes from the address, and finished jobs are those of the last days", async () => {
  serve();
  renderApp(<Jobs me={me} />, "/jobs?state=finished");
  expect(await screen.findByRole("link", { name: "training" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "fir sweep" })).toBeNull();
});

test("the pager asks the server for the next page", async () => {
  const page = Array.from({ length: 25 }, (_, i) => job(100 - i, "me", "running", `job ${100 - i}`));
  const fetch = serve({
    "GET /api/jobs?state=unfinished&limit=25": { body: page, total: 30 },
    "GET /api/jobs?state=unfinished&limit=25&offset=25": { body: [job(75, "me", "running", "job 75")], total: 30 },
  });
  renderApp(<Jobs me={me} />, "/jobs");
  expect(await screen.findByText("1–25 of 30")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(await screen.findByRole("link", { name: "job 75" })).toBeTruthy();
  expect(screen.getByText("26–30 of 30")).toBeTruthy();
  expect(asked(fetch)).toContain("/api/jobs?state=unfinished&limit=25&offset=25");
});

test("a user called \"all\" can be filtered for", async () => {
  const fetch = serve();
  renderApp(<Jobs me={me} />, "/jobs");
  await screen.findByRole("link", { name: "fir sweep" });
  await userEvent.type(screen.getByPlaceholderText("Everyone"), "all{Enter}");
  await waitFor(() => expect(asked(fetch)).toContain("/api/jobs?user=all&state=unfinished&limit=25"));
});

test("a failed load is reported", async () => {
  vi.stubGlobal("fetch", fakeFetch({ "GET /api/jobs?state=unfinished&limit=25": { status: 403, body: { error: "the head says no" } } }));
  renderApp(<Jobs me={me} />, "/jobs");
  expect((await screen.findByRole("alert")).textContent).toContain("the head says no");
});

test("a refresh that fails keeps the list with a warning, which the next good one removes", async () => {
  let down = false;
  vi.stubGlobal("fetch", async () => (down ? new Response(JSON.stringify({ error: "the head says no" }), { status: 403 }) : new Response(JSON.stringify([mine]), { headers: { "x-total-count": "1" } })));
  const { queryClient } = renderApp(<Jobs me={me} />, "/jobs");
  await screen.findByRole("link", { name: "fir sweep" });
  expect(screen.queryByText("Could not refresh")).toBeNull();

  down = true;
  await act(() => queryClient.refetchQueries());
  expect((await screen.findAllByText("Could not refresh")).length).toBeGreaterThan(0);
  expect(screen.getAllByText(/the head says no/).length).toBeGreaterThan(0);
  expect(screen.getByRole("link", { name: "fir sweep" })).toBeTruthy();

  down = false;
  await act(() => queryClient.refetchQueries());
  await waitFor(() => expect(screen.queryByText("Could not refresh")).toBeNull());
  expect(screen.getByRole("link", { name: "fir sweep" })).toBeTruthy();
});

test("the search box follows the address when a link elsewhere changes it, and drops what it was about to send", async () => {
  const fetch = serve({ "GET /api/jobs?q=fir&state=unfinished&limit=25": { body: [mine] }, "GET /api/jobs?q=training&state=unfinished&limit=25": { body: [] } });
  const { navigate } = renderApp(<Jobs me={me} />, "/jobs?q=fir");
  const box = (await screen.findByRole("textbox", { name: "Search jobs" })) as HTMLInputElement;
  expect(box.value).toBe("fir");

  await userEvent.type(box, "x"); // "firx", not sent yet
  act(() => navigate("/jobs?q=training"));
  expect(box.value).toBe("training");
  await new Promise((r) => setTimeout(r, 400));
  expect(asked(fetch).some((url) => url.includes("q=firx"))).toBe(false);

  await userEvent.clear(box);
  await userEvent.type(box, "sweep ");
  await waitFor(() => expect(asked(fetch)).toContain("/api/jobs?q=sweep&state=unfinished&limit=25"));
  expect(box.value).toBe("sweep "); // the space being typed stays
});

test("going back to a later page of a longer list keeps that page, though the list before was short", async () => {
  const page = Array.from({ length: 25 }, (_, i) => job(100 - i, "me", "running", `job ${100 - i}`));
  const fetch = serve({
    "GET /api/jobs?state=running&limit=25": { body: [mine], total: 1 },
    "GET /api/jobs?state=unfinished&limit=25&offset=25": { body: [job(75, "me", "running", "job 75")], total: 30 },
    "GET /api/jobs?state=unfinished&limit=25": { body: page, total: 30 },
  });
  const { navigate } = renderApp(<Jobs me={me} />, "/jobs?state=running");
  await screen.findByText("1–1 of 1");
  act(() => navigate("/jobs?page=2")); // e.g. the browser's Back
  expect(await screen.findByRole("link", { name: "job 75" })).toBeTruthy();
  expect(screen.getByText("26–30 of 30")).toBeTruthy();
  expect(asked(fetch)).not.toContain("/api/jobs?state=unfinished&limit=25");
});

test("a label no machine has can be asked for, from the address or typed", async () => {
  const fetch = serve({
    "GET /api/machines": { body: [] },
    "GET /api/jobs?label=fpga&state=unfinished&limit=25": { body: [mine] },
    "GET /api/jobs/counts?label=fpga&days=7": { body: counts },
    "GET /api/jobs?label=tpu&state=unfinished&limit=25": { body: [] },
  });
  renderApp(<Jobs me={me} />, "/jobs?label=fpga");
  expect(await screen.findByRole("link", { name: "fir sweep" })).toBeTruthy();
  const box = screen.getByPlaceholderText("Any label") as HTMLInputElement;
  expect(box.value).toBe("fpga");
  await userEvent.clear(box);
  await userEvent.type(box, "tpu{Enter}");
  await waitFor(() => expect(asked(fetch)).toContain("/api/jobs?label=tpu&state=unfinished&limit=25"));
});

test("a job of quarter-core tasks holds a fraction of a core", async () => {
  const small = { ...job(3, "me", "running", "tiny"), taskResources: { min: { ...two, cores: 0.25 }, max: { ...two, cores: 0.25 } }, coresInUse: 0.75, taskCounts: { running: 3 } };
  serve({ "GET /api/jobs?state=unfinished&limit=25": { body: [small] } });
  renderApp(<Jobs me={me} />, "/jobs");
  const row = (await screen.findByRole("link", { name: "tiny" })).closest("tr")!;
  expect(within(row).getByText("0.75")).toBeTruthy();
  expect(within(row).getByText("0.25 cores, 4.0 GB")).toBeTruthy();
});

test("a search for a literal percent escape reaches the server as typed, also after a reload", async () => {
  const fetch = serve();
  const first = renderApp(<Jobs me={me} />, "/jobs");
  await userEvent.type(await screen.findByRole("textbox", { name: "Search jobs" }), "foo%20bar");
  const url = "/api/jobs?q=foo%2520bar&state=unfinished&limit=25";
  await waitFor(() => expect(asked(fetch)).toContain(url));
  expect((screen.getByRole("textbox", { name: "Search jobs" }) as HTMLInputElement).value).toBe("foo%20bar");
  first.unmount();

  fetch.mockClear();
  renderApp(<Jobs me={me} />, "/jobs?q=foo%2520bar");
  await waitFor(() => expect(asked(fetch)).toContain(url));
});

test("leaving a filter unchanged keeps the page; changing it starts from the first", async () => {
  const fetch = serve({
    "GET /api/jobs?user=me&state=unfinished&limit=25&offset=25": { body: [job(75, "me", "running", "job 75")], total: 30 },
    "GET /api/jobs?user=alice&state=unfinished&limit=25": { body: [theirs] },
  });
  renderApp(<Jobs me={me} />, "/jobs?user=me&page=2");
  await screen.findByRole("link", { name: "job 75" });
  await userEvent.click(screen.getByPlaceholderText("Everyone"));
  await userEvent.tab();
  expect(document.activeElement).toBe(screen.getByPlaceholderText("Any label"));
  await userEvent.tab();
  await new Promise((r) => setTimeout(r, 50));
  expect(screen.getByText("26–30 of 30")).toBeTruthy();
  expect(asked(fetch)).not.toContain("/api/jobs?user=me&state=unfinished&limit=25");

  const box = screen.getByPlaceholderText("Everyone");
  await userEvent.clear(box);
  await userEvent.type(box, "alice");
  await userEvent.tab();
  expect(await screen.findByRole("link", { name: "training" })).toBeTruthy();
  expect(asked(fetch)).toContain("/api/jobs?user=alice&state=unfinished&limit=25");
});

test("an address with an impossible page shows the first one", async () => {
  const fetch = serve();
  renderApp(<Jobs me={me} />, "/jobs?page=Infinity");
  expect(await screen.findByRole("link", { name: "fir sweep" })).toBeTruthy();
  expect(asked(fetch)).toContain("/api/jobs?state=unfinished&limit=25");
});

test("idle jobs have a filter of their own, and one without tasks says so", async () => {
  const idle: Job = { ...job(5, "me", "idle", "search"), acceptsTasks: true, taskResources: null, taskCounts: {} };
  const fetch = serve({ "GET /api/jobs?state=idle&limit=25": { body: [idle] } });
  renderApp(<Jobs me={me} />, "/jobs");
  await userEvent.click(await screen.findByRole("button", { name: /^Idle/ }));
  await waitFor(() => expect(asked(fetch)).toContain("/api/jobs?state=idle&limit=25"));
  expect(await screen.findByText("no tasks yet")).toBeTruthy();
  expect(screen.getByText("idle", { selector: ".state" })).toBeTruthy();
});

test("a job whose conversation waits for a reply is marked", async () => {
  serve({ "GET /api/jobs?state=unfinished&limit=25": { body: [{ ...mine, awaitingReply: true }, job(3, "me", "running", "other")] } });
  renderApp(<Jobs me={me} />, "/jobs");
  expect(await screen.findAllByText("waits for a reply")).toHaveLength(1);
});
