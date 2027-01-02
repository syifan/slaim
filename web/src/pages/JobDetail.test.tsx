import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { flushSync } from "react-dom";
import { expect, test, vi } from "vitest";
import type { Job, JobProgress, Task, User } from "../api/types.ts";
import { renderApp } from "../test/render.tsx";
import { useSearch } from "wouter";
import { JobDetail } from "./JobDetail.tsx";

const me: User = { login: "me", isAdmin: false, createdAt: 0 };
const one = { cores: 1, memoryMb: 512, gpus: 0, diskMb: 0 };
const job = (counts: Job["taskCounts"], name = "sweep"): Job => ({
  id: 1, user: "me", name, sessionId: 10, state: "running", intent: "", taskResources: { min: one, max: one }, coresInUse: counts.running ?? 0, os: null, arch: null, labels: [],
  held: false, cancelled: false, acceptsTasks: false, defaultResources: {}, defaultEstimateMinutes: null, defaultInputs: {}, waitingSince: 1, longWaitNotifiedAt: null, waitingInSlurm: 0, pendingOn: [], messages: 0, awaitingReply: false, source: null, createdAt: 1, taskCounts: counts,
});
const task = (id: number, change: Partial<Task>): Task => ({
  id, jobId: 1, idx: id, command: `./sim ${id}`, env: {}, inputs: {}, fingerprint: "./sim", commandKey: `key${id}`, ...one, state: "queued", machine: null, node: null, waitsInSlurm: false, slurmReason: null, slurmStartsAt: null, queuePos: null, enqueuedAt: null, attempt: 0, runTag: null, estimateMinutes: null,
  exitCode: null, peakMemoryMb: null, placedAt: null, startedAt: null, finishedAt: null, stderrTail: null, stderrHead: null, stderrBytes: null, stdoutTail: null, stdoutBytes: null, errorLine: null, failureKey: null, bookedMemoryMb: null, askMinutes: null, ...change,
});
const progress = (change: Partial<JobProgress> = {}): JobProgress => ({
  counts: {}, waitingInSlurm: 0, bucketMs: 600_000, finished: [], etaMs: null, failureGroups: [], otherFailures: { groups: 0, tasks: 0 }, machines: [], otherMachines: { machines: 0, running: 0, failed: 0 }, ...change,
});

/** Answers the page's requests: the job, its summary, its inputs, and its tasks by the URL asked. */
function serve(current: () => Job, tasks: (url: string) => { body: Task[]; total?: number }, summary = progress()) {
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/jobs/1") return new Response(JSON.stringify(current()));
    if (url === "/api/jobs/1/summary") return new Response(JSON.stringify(summary));
    if (url.startsWith("/api/jobs/1/tasks")) {
      const { body, total = body.length } = tasks(url);
      return new Response(JSON.stringify(body), { headers: { "x-total-count": String(total) } });
    }
    return new Response("[]");
  });
  vi.stubGlobal("fetch", fetch);
  return { fetch, asked: () => fetch.mock.calls.map((call) => String(call[0])).filter((url) => url.includes("/tasks")) };
}

test("with failures, the task list shows the failed ones first; a failure group opens its tasks", async () => {
  const failed = task(7, { state: "failed", machine: "epyc-001", exitCode: 139, errorLine: "Segmentation fault" });
  const silent = task(8, { state: "failed", machine: "epyc-002", exitCode: 1 });
  const { asked } = serve(
    () => job({ succeeded: 10, failed: 2, running: 3 }),
    (url) => ({ body: url.includes("failure=k139") ? [failed] : url.includes("failure=k1") ? [silent] : [failed, silent] }),
    progress({ failureGroups: [{ key: "k139", exitCode: 139, errorLine: "Segmentation fault", tasks: 1, lastAt: 5 }, { key: "k1", exitCode: 1, errorLine: null, tasks: 1, lastAt: 4 }] }),
  );
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");

  expect(await screen.findByText("./sim 8")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Failed 2" }).getAttribute("aria-pressed")).toBe("true");
  expect(asked()).toContain("/api/jobs/1/tasks?state=failed&sort=recent&limit=25");

  const groups = (await screen.findByText("Segmentation fault")).closest(".rule-list") as HTMLElement;
  await userEvent.click(within(groups).getAllByRole("button", { name: "Show" })[0]!);
  await waitFor(() => expect(screen.queryByText("./sim 8")).toBeNull());
  expect(asked()).toContain("/api/jobs/1/tasks?state=failed&failure=k139&sort=recent&limit=25");

  // The group without a line on stderr is a filter too.
  await userEvent.click(within(groups).getAllByRole("button", { name: "Show" })[1]!);
  expect(await screen.findByText("./sim 8")).toBeTruthy();
  expect(screen.queryByText("./sim 7")).toBeNull();
  expect(asked()).toContain("/api/jobs/1/tasks?state=failed&failure=k1&sort=recent&limit=25");

  await userEvent.click(screen.getByRole("button", { name: "Show all failures" }));
  expect(await screen.findByText("./sim 7")).toBeTruthy();
});

test("failures of tasks that did not run are grouped by the reason, without an exit code", async () => {
  const errorLine = "no input file bin/sim was uploaded for the job";
  const failed = task(7, { state: "failed", errorLine, finishedAt: 5 });
  serve(() => job({ failed: 1 }), () => ({ body: [failed] }), progress({ failureGroups: [{ key: "k", exitCode: null, errorLine, tasks: 1, lastAt: 5 }] }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1?tasks=failed&failure=k");
  expect((await screen.findByText(/^Failures without having run/)).textContent).toBe(`Failures without having run: ${errorLine}`);
  expect(screen.getByText(/^did not run/).textContent).toBe(`did not run${errorLine}`);
});

test("the title is the job's name, and its intent is in the conversation only", async () => {
  const intent = "Please give this job the highest priority. I am waiting for its result.";
  const { fetch } = serve(() => ({ ...job({ running: 1 }), intent, messages: 1 }), () => ({ body: [task(1, { state: "running" })] }));
  const answer = fetch.getMockImplementation()!;
  const opening = { id: 1, sessionId: 10, author: "me", token: null, text: intent, question: false, runId: null, at: 1 };
  fetch.mockImplementation(async (input) => (String(input).startsWith("/api/messages") ? new Response(JSON.stringify([opening])) : answer(input)));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("sweep");
  expect((await screen.findByText(intent)).closest("#conversation")).toBeTruthy();
});

test("a job whose tasks come from a task source says so", async () => {
  serve(() => ({ ...job({ running: 1 }), source: "Pool" }), () => ({ body: [] }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect((await screen.findByText(/^Submitted by/)).textContent).toContain(", from the task source “Pool”.");
});

test("without failures, all tasks show in order; the counts and the time left come from the job and its summary", async () => {
  const { asked } = serve(() => job({ succeeded: 4, running: 2, pending: 5, queued: 1 }), () => ({ body: [task(1, { state: "running", machine: "m1", startedAt: 1 })] }), progress({ etaMs: 2 * 3_600_000 }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByText("./sim 1")).toBeTruthy();
  expect(asked()[0]).toBe("/api/jobs/1/tasks?limit=25");
  expect(screen.getByRole("button", { name: "All 12" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByRole("button", { name: "Pending 5" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Queued 1" })).toBeTruthy();
  expect(await screen.findByText("≈ 2 h")).toBeTruthy();
  expect(screen.getByText("left at the current rate")).toBeTruthy();
});

test("when the task list shrinks below the open page, the list goes back to the last page", async () => {
  let total = 60;
  const { asked } = serve(() => job({ pending: total }), (url) => ({ body: url.includes("offset=50") && total <= 50 ? [] : [task(1, {})], total }));
  const { queryClient } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1?page=3");
  await waitFor(() => expect(asked()).toContain("/api/jobs/1/tasks?limit=25&offset=50"));
  expect(await screen.findByText("51–60 of 60")).toBeTruthy();

  total = 40;
  await act(() => queryClient.refetchQueries());
  await waitFor(() => expect(asked().at(-1)).toBe("/api/jobs/1/tasks?limit=25&offset=25"));
  expect(await screen.findByText("26–40 of 40")).toBeTruthy();
});

test("a job whose refresh fails stays on screen, marked as old", async () => {
  let down = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (down) return new Response(JSON.stringify({ error: "the head says no" }), { status: 403 });
    return new Response(JSON.stringify(String(input) === "/api/jobs/1" ? job({ pending: 3 }, "kept") : String(input) === "/api/jobs/1/summary" ? progress() : []));
  });
  const { queryClient } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  await screen.findByRole("heading", { name: "kept" });
  down = true;
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/jobs/1"], exact: true }));
  expect(await screen.findByText("Could not refresh")).toBeTruthy();
  expect(screen.getByRole("heading", { name: "kept" })).toBeTruthy();
  down = false;
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/jobs/1"], exact: true }));
  await waitFor(() => expect(screen.queryByText("Could not refresh")).toBeNull());
});

const groups = progress({
  failureGroups: [{ key: "k139", exitCode: 139, errorLine: "Segmentation fault", tasks: 1, lastAt: 5 }],
  machines: [{ machine: "epyc-7", running: 2, failed: 1 }],
});
const failing = () => job({ succeeded: 1, failed: 1, running: 2 });

test("a machine's link drops the failure group, and a failure group's link drops the search", async () => {
  const { asked } = serve(failing, () => ({ body: [] }), groups);
  const { queryClient } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1?tasks=failed&failure=k139");
  // Each list asked again, so that the last request is the one shown.
  const forgetLists = () => queryClient.removeQueries({ predicate: ({ queryKey }) => String(queryKey[0]).includes("/tasks") });
  const box = (await screen.findByRole("textbox", { name: "Filter tasks" })) as HTMLInputElement;
  await waitFor(() => expect(asked()).toContain("/api/jobs/1/tasks?state=failed&failure=k139&sort=recent&limit=25"));

  // The machine is an exact filter, shown and clearable; the search box stays for free text.
  await userEvent.click(await screen.findByRole("button", { name: "epyc-7" }));
  await waitFor(() => expect(asked().at(-1)).toBe("/api/jobs/1/tasks?machine=epyc-7&limit=25"));
  expect(screen.getByText("epyc-7", { selector: "b" })).toBeTruthy();
  expect(box.value).toBe("");

  await userEvent.type(box, "fft");
  await waitFor(() => expect(asked().at(-1)).toBe("/api/jobs/1/tasks?machine=epyc-7&q=fft&limit=25"));
  await userEvent.click(screen.getByRole("button", { name: "Show tasks on any machine" }));
  await waitFor(() => expect(asked().at(-1)).toBe("/api/jobs/1/tasks?q=fft&limit=25"));

  const list = screen.getByText("Segmentation fault").closest(".rule-list") as HTMLElement;
  forgetLists();
  await userEvent.click(within(list).getAllByRole("button", { name: "Show" })[0]!);
  await waitFor(() => expect(asked().at(-1)).toBe("/api/jobs/1/tasks?state=failed&failure=k139&sort=recent&limit=25"));
  expect(box.value).toBe("");
});

test("the link to a machine whose queue holds tasks of the job drops the search, as other drill-downs do", async () => {
  const { asked } = serve(() => ({ ...job({ pending: 2, queued: 1 }), pendingOn: [{ machine: "epyc-3", tasks: 2 }] }), () => ({ body: [] }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1?q=fft");
  const box = (await screen.findByRole("textbox", { name: "Filter tasks" })) as HTMLInputElement;
  await waitFor(() => expect(asked()).toContain("/api/jobs/1/tasks?q=fft&limit=25"));
  await userEvent.click(await screen.findByRole("button", { name: "epyc-3" }));
  await waitFor(() => expect(asked().at(-1)).toBe("/api/jobs/1/tasks?state=pending&machine=epyc-3&limit=25"));
  expect(box.value).toBe("");
});

test("a summary that cannot be refreshed says so, above the data it still shows", async () => {
  let down = false;
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/jobs/1/summary") return down ? new Response(JSON.stringify({ error: "the head says no" }), { status: 403 }) : new Response(JSON.stringify(groups));
    if (url === "/api/jobs/1") return new Response(JSON.stringify(failing()));
    return new Response("[]", { headers: { "x-total-count": "0" } });
  });
  vi.stubGlobal("fetch", fetch);
  const { queryClient } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByText("Segmentation fault")).toBeTruthy();
  down = true;
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/jobs/1/summary"], exact: true }));
  expect(await screen.findByText("Could not refresh")).toBeTruthy();
  expect(screen.getByText(/the head says no/)).toBeTruthy();
  expect(screen.getByText("Segmentation fault")).toBeTruthy();
});

test("the input files are read only when asked for, and not polled", async () => {
  const { fetch } = serve(failing, () => ({ body: [] }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  await userEvent.click(await screen.findByRole("button", { name: "Show input files" }));
  expect(await screen.findByText("No input files.")).toBeTruthy();
  expect(fetch.mock.calls.filter((call) => String(call[0]) === "/api/jobs/1/inputs")).toHaveLength(1);
});

test("the remaining failure groups are counted, with a link to all failed tasks", async () => {
  const { asked } = serve(() => job({ failed: 30 }), () => ({ body: [] }), progress({ ...groups, otherFailures: { groups: 4, tasks: 9 } }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1?tasks=failed&failure=k139");
  expect(await screen.findByText("9 more failed tasks in 4 other groups")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Show all failed" }));
  await waitFor(() => expect(asked().at(-1)).toBe("/api/jobs/1/tasks?state=failed&sort=recent&limit=25"));
});

test("a drill-down drops a search still being typed, also when the address had no search yet", async () => {
  const { asked } = serve(failing, () => ({ body: [] }), groups);
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  const box = (await screen.findByRole("textbox", { name: "Filter tasks" })) as HTMLInputElement;
  const list = (await screen.findByText("Segmentation fault")).closest(".rule-list") as HTMLElement;
  await userEvent.type(box, "abc");
  await userEvent.click(within(list).getAllByRole("button", { name: "Show" })[0]!); // before the search is sent
  expect(box.value).toBe("");
  await new Promise((r) => setTimeout(r, 400));
  expect(asked().some((url) => url.includes("q=abc"))).toBe(false);
  expect(asked().at(-1)).toBe("/api/jobs/1/tasks?state=failed&failure=k139&sort=recent&limit=25");
});

test("a failure group's drill-down puts no task output in the address or the requests", async () => {
  const secret = "token=hunter2 leaked";
  const { fetch } = serve(failing, () => ({ body: [] }), progress({ failureGroups: [{ key: "kX", exitCode: 2, errorLine: secret, tasks: 3, lastAt: 5 }] }));
  const Address = () => <output>{useSearch()}</output>;
  renderApp(<><JobDetail id="1" me={me} /><Address /></>, "/jobs/1");
  const list = (await screen.findByText(secret)).closest(".rule-list") as HTMLElement;
  await userEvent.click(within(list).getAllByRole("button", { name: "Show" })[0]!);
  expect(await screen.findByText(/Failures with exit 2/)).toBeTruthy();
  const urls = fetch.mock.calls.map((call) => decodeURIComponent(String(call[0])));
  expect(urls).toContain("/api/jobs/1/tasks?state=failed&failure=kX&sort=recent&limit=25");
  expect(urls.some((url) => url.includes("hunter2"))).toBe(false);
  expect(screen.getByRole("status").textContent).toBe("tasks=failed&failure=kX");
});

test("a first failure that arrives later does not switch the list a reader is in to the failed tasks", async () => {
  let current = job({ running: 60 });
  const { asked } = serve(() => current, (url) => ({ body: [task(1, { state: "running" })], total: url.includes("state=failed") ? 1 : 60 }));
  const { queryClient } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1?q=sim&page=2");
  await waitFor(() => expect(asked()).toContain("/api/jobs/1/tasks?q=sim&limit=25&offset=25"));
  current = job({ running: 59, failed: 1 });
  await act(() => queryClient.refetchQueries({ queryKey: ["/api/jobs/1"], exact: true }));
  expect(await screen.findByRole("button", { name: "Failed 1" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "All 60" }).getAttribute("aria-pressed")).toBe("true");
  expect(asked().some((url) => url.includes("state=failed"))).toBe(false);
  expect(asked().at(-1)).toBe("/api/jobs/1/tasks?q=sim&limit=25&offset=25");
});

test("a task search for a literal percent escape reaches the server as typed", async () => {
  const { asked } = serve(() => job({ pending: 1 }), () => ({ body: [task(1, {})] }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1?q=foo%2520bar");
  await waitFor(() => expect(asked()).toContain("/api/jobs/1/tasks?q=foo%2520bar&limit=25"));
  expect(screen.getByDisplayValue("foo%20bar")).toBeTruthy();
});

test("says what a task declares, as a range where the tasks differ", async () => {
  let range: Job["taskResources"] = { min: one, max: one };
  serve(() => ({ ...job({ pending: 2 }), taskResources: range }), () => ({ body: [] }));
  const { unmount } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByText(/1 core, 512 MB per task/)).toBeTruthy();
  unmount();

  range = { min: one, max: { cores: 8, memoryMb: 8192, gpus: 1, diskMb: 0 } };
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByText(/1 to 8 cores, 512 MB to 8\.0 GB, 0 to 1 GPU per task/)).toBeTruthy();
});

test("an idle open job can be closed or cancelled by its owner; closing asks first", async () => {
  let closed = false;
  const { fetch } = serve(() => ({ ...job({}), state: closed ? "succeeded" : "idle", acceptsTasks: !closed, taskResources: null }), () => ({ body: [] }), progress({ etaMs: 0 }));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByText("idle", { selector: ".state" })).toBeTruthy();
  expect(screen.getByText(/No tasks yet/).textContent).toContain("open for more tasks");
  expect(await screen.findByText("until more tasks are added")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Cancel job" })).toBeTruthy();

  await userEvent.click(screen.getByRole("button", { name: "Close job" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("it finishes now");
  const posts = () => fetch.mock.calls.filter((call) => ((call as unknown[])[1] as RequestInit | undefined)?.method === "POST").map((call) => String(call[0]));
  expect(posts()).toEqual([]);
  closed = true;
  await userEvent.click(within(dialog).getByRole("button", { name: "Close job" }));
  await waitFor(() => expect(posts()).toEqual(["/api/jobs/1/close"]));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel job" })).toBeNull());
  expect(screen.queryByText(/open for more tasks/)).toBeNull();
});

/** Serves the job's page with these tasks, each task's own page, and cancelling them, which leaves a task in the state `answer()`. */
function serveCancel(tasks: Task[], answer: () => Task["state"] = () => "cancelled") {
  const { fetch } = serve(() => job({ running: 1, pending: 1, queued: 1, succeeded: 1, cancelled: 1 }), () => ({ body: tasks.filter((t) => t.jobId === 1) }));
  const listed = fetch.getMockImplementation()!;
  const posts: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const [, id, cancel] = /^\/api\/tasks\/(\d+)(\/cancel)?$/.exec(String(input)) ?? [];
    if (!id) return listed(input);
    if (cancel) {
      posts.push(`${init?.method} ${String(input)}`);
      tasks = tasks.map((t) => (t.id === Number(id) ? { ...t, state: answer() } : t));
    }
    return new Response(JSON.stringify(tasks.find((t) => t.id === Number(id))));
  });
  return posts;
}

test("a task that is not finished can be cancelled from the list and from its page, after asking", async () => {
  const tasks = [task(1, { state: "running", machine: "m1" }), task(2, {}), task(3, { state: "pending", machine: "m1" }), task(4, { state: "succeeded", machine: "m1" }), task(5, { state: "cancelled" })];
  let answer: Task["state"] = "cancelled";
  const posts = serveCancel(tasks, () => answer);
  const { unmount } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  await userEvent.click(await screen.findByRole("button", { name: "Cancel task 1" }));
  expect(screen.getAllByRole("button", { name: /^Cancel task / }).map((b) => b.getAttribute("aria-label"))).toEqual(["Cancel task 1", "Cancel task 2", "Cancel task 3"]);

  // Only the question opens, not the task's page, and nothing is sent before the answer.
  const dialog = await screen.findByRole("dialog");
  expect(screen.getAllByRole("dialog")).toHaveLength(1);
  expect(dialog.textContent).toContain("It is killed");
  expect(posts).toEqual([]);
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel task" }));
  expect(await screen.findByText("Task #1 cancelled")).toBeTruthy();
  expect(posts).toEqual(["POST /api/tasks/1/cancel"]);
  await waitFor(() => expect(screen.queryByRole("button", { name: "Cancel task 1" })).toBeNull());

  // From the task's page; this one finishes before the request arrives.
  answer = "succeeded";
  await userEvent.click(screen.getByRole("button", { name: "2" }));
  const page = await screen.findByRole("dialog", { name: "Task #2" });
  await userEvent.click(await within(page).findByRole("button", { name: "Cancel task 2" }));
  const question = await screen.findByRole("dialog", { name: "Cancel task #2" });
  // In place of the task's page until it is answered; Mantine's stylesheet, not loaded here, hides what is marked.
  expect([page, question].map((dialog) => dialog.hasAttribute("data-hidden"))).toEqual([true, false]);
  await userEvent.click(within(question).getByRole("button", { name: "Cancel task" }));
  expect(await screen.findByText("Task #2 had already succeeded")).toBeTruthy();
  await waitFor(() => expect(within(page).queryByRole("button", { name: "Cancel task 2" })).toBeNull());
  unmount();

  // Not for other users, but for admins.
  const theirs = renderApp(<JobDetail id="1" me={{ ...me, login: "other" }} />, "/jobs/1?task=3");
  expect(await screen.findByText("./sim 3", { selector: "td *" })).toBeTruthy();
  expect(await screen.findByText("Peak memory")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Cancel task 3" })).toBeNull();
  theirs.unmount();
  renderApp(<JobDetail id="1" me={{ ...me, login: "root", isAdmin: true }} />, "/jobs/1");
  expect(await screen.findByRole("button", { name: "Cancel task 3" })).toBeTruthy();
});

test("the question about a task is about that task, also when the page has moved on to another", async () => {
  const posts = serveCancel([task(1, {}), task(2, {})]);
  const { navigate } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1?task=2");
  // Read once, so that it later takes the place of the other without a "Loading…" in between.
  await within(await screen.findByRole("dialog", { name: "Task #2" })).findByRole("button", { name: "Cancel task 2" });
  act(() => navigate("/jobs/1?task=1"));
  const page = await screen.findByRole("dialog", { name: "Task #1" });
  await userEvent.click(await within(page).findByRole("button", { name: "Cancel task 1" }));
  const question = await screen.findByRole("dialog", { name: "Cancel task #1" });
  act(() => navigate("/jobs/1?task=2"));
  await within(await screen.findByRole("dialog", { name: "Task #2" })).findByRole("button", { name: "Cancel task 2" });
  await userEvent.click(within(question).getByRole("button", { name: "Cancel task" }));
  expect(await screen.findByText("Task #1 cancelled")).toBeTruthy();
  expect(posts).toEqual(["POST /api/tasks/1/cancel"]);
});

test("a link to a task of another job shows the task, but does not offer to cancel it", async () => {
  serveCancel([task(1, {}), task(9, { jobId: 2, command: "./theirs" })]);
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1?task=9");
  const page = await screen.findByRole("dialog", { name: "Task #9" });
  expect(await within(page).findByText("./theirs")).toBeTruthy();
  expect(await screen.findByRole("button", { name: "Cancel task 1" })).toBeTruthy(); // the job shown is mine
  expect(screen.queryByRole("button", { name: "Cancel task 9" })).toBeNull();
});

/**
 * A browser lets React render between two listeners of one key press, as it
 * runs microtasks after each; jsdom does not for events sent by a script.
 * This makes React render after every keydown listener on the window.
 */
function renderBetweenKeyListeners() {
  const { addEventListener: add, removeEventListener: remove } = window;
  const wrapped = new Map<unknown, (e: Event) => void>();
  vi.spyOn(window, "addEventListener").mockImplementation((type: string, listener: unknown, options?: unknown) => {
    if (type === "keydown") wrapped.set(listener, (e) => flushSync(() => (listener as (e: Event) => void)(e)));
    add.call(window, type, (wrapped.get(listener) ?? listener) as EventListener, options as AddEventListenerOptions);
  });
  vi.spyOn(window, "removeEventListener").mockImplementation((type: string, listener: unknown, options?: unknown) =>
    remove.call(window, type, (wrapped.get(listener) ?? listener) as EventListener, options as EventListenerOptions));
}

test("Escape closes the question first, then the task's page", async () => {
  renderBetweenKeyListeners();
  const posts = serveCancel([task(1, {})]);
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1?task=1");
  const page = await screen.findByRole("dialog", { name: "Task #1" });
  await userEvent.click(await within(page).findByRole("button", { name: "Cancel task 1" }));
  await screen.findByRole("dialog", { name: "Cancel task #1" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "Cancel task #1" })).toBeNull());
  expect(await screen.findByRole("dialog", { name: "Task #1" })).toBeTruthy();
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // A question without a page under it, after that page: Escape closes it too.
  await userEvent.click(screen.getByRole("button", { name: "Cancel task 1" }));
  await screen.findByRole("dialog", { name: "Cancel task #1" });
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts).toEqual([]);
});

test("only an open job offers Close, and only to those who may", async () => {
  serve(() => job({ running: 1 }), () => ({ body: [] }));
  const fixed = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByRole("button", { name: "Cancel job" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close job" })).toBeNull();
  fixed.unmount();

  serve(() => ({ ...job({ running: 1 }), acceptsTasks: true }), () => ({ body: [] }));
  const theirs = renderApp(<JobDetail id="1" me={{ ...me, login: "other" }} />, "/jobs/1");
  expect(await screen.findByText(/open for more tasks/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Close job" })).toBeNull();
  theirs.unmount();
  renderApp(<JobDetail id="1" me={{ ...me, login: "root", isAdmin: true }} />, "/jobs/1");
  expect(await screen.findByRole("button", { name: "Close job" })).toBeTruthy();
});

test("the running tasks that wait in Slurm are told apart, in the counts and in the list", async () => {
  serve(
    () => ({ ...job({ running: 3 }), waitingInSlurm: 2 }),
    () => ({ body: [task(1, { state: "running", machine: "cluster", node: "node7" }), task(2, { state: "running", machine: "cluster", waitsInSlurm: true })] }),
    progress({ waitingInSlurm: 2, machines: [{ machine: "cluster", running: 3, failed: 0 }] }),
  );
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByText("waits in Slurm")).toBeTruthy();
  expect(screen.getByText("running, 2 of them waiting in Slurm")).toBeTruthy();
  expect(await screen.findByText("3 running tasks on 1 machine, 2 of them waiting in Slurm.")).toBeTruthy();
});

test("the policy agent's changes tell what each task was given: the memory booked, and the time asked of Slurm", async () => {
  const change = (id: number, detail: object, reason: string) => ({ id, runId: 3, at: 1, action: "enqueue", detail: { machine: "cluster", jobId: 1, tasks: 2, ...detail }, reason });
  const run = {
    id: 3, startedAt: 1, finishedAt: 2, attempt: 1, provider: "openai", model: "some-model", events: [], summary: "Queued.", error: null,
    inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, costUsd: null,
    changes: [change(1, { bookedMemoryMb: 2048, askMinutes: 180 }, "both"), change(2, { bookedMemoryMb: 2048 }, "memory"), change(3, { askMinutes: 45 }, "time"), change(4, {}, "neither")],
  };
  const { fetch } = serve(() => job({ queued: 1 }), () => ({ body: [] }));
  const others = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (input) =>
    String(input).startsWith("/api/agent/runs") ? new Response(JSON.stringify([run]), { headers: { "x-total-count": "1" } }) : others(input));
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect((await screen.findAllByText(/^enqueue/)).map((line) => line.textContent)).toEqual([
    "enqueue (2.0 GB booked, 3 h asked of Slurm for each): both", "enqueue (2.0 GB booked for each): memory", "enqueue (45 min asked of Slurm for each): time", "enqueue: neither",
  ]);
});

test("the briefing shows what the agent is told of the waiting tasks, while some wait", async () => {
  let current = job({ queued: 2500, running: 3 });
  const briefing = {
    briefing: { count: 25, runId: 41, at: Date.now() - 120_000, notes: [{ kind: "size 64", text: "Ran out of time twice, after 3 hours." }] },
    waiting: [
      { kind: "size 32", tasks: 2000, cameBack: {}, memoryMb: { lowest: 2048, median: 2048, highest: 4096 } },
      { kind: "size 64", tasks: 400, cameBack: { memory_limit: 30, low_memory: 2, time_limit: 2 }, memoryMb: { lowest: 8192, median: 8192, highest: 8192 } },
      { kind: "new", tasks: 60, cameBack: {}, memoryMb: null },
      { kind: null, tasks: 40, cameBack: { process_gone: 40 }, memoryMb: null },
    ],
  };
  const { fetch } = serve(() => current, () => ({ body: [] }));
  const others = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (input) => (String(input) === "/api/jobs/1/briefing" ? new Response(JSON.stringify(briefing)) : others(input)));
  const { unmount } = renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  const section = (await screen.findByRole("heading", { name: "Briefing" })).closest("section") as HTMLElement;
  const rows = within(section).getAllByRole("row").slice(1).map((r) => within(r).getAllByRole("cell").map((c) => c.textContent));
  expect(rows).toEqual([
    ["size 32", "2,000", "", "2.0–4.0 GB"],
    ["size 64", "400", "32 out of memory, 2 out of time", "8.0 GB"],
    ["new", "60", "", "not known"],
    ["not briefed yet", "40", "40 lost", ""],
  ]);
  expect(section.textContent).toContain("size 64: Ran out of time twice, after 3 hours.");
  expect(section.textContent).toContain("The last of 25 was written 2 min ago, in run #41.");
  expect(within(section).getByRole("link", { name: "run #41" }).getAttribute("href")).toBe("/agent/runs/41");
  unmount();

  // Of a job whose tasks all run there is nothing to tell, and nothing is asked.
  current = job({ running: 3 });
  fetch.mockClear();
  renderApp(<JobDetail id="1" me={me} />, "/jobs/1");
  expect(await screen.findByRole("heading", { name: /sweep/ })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: "Briefing" })).toBeNull();
  expect(fetch.mock.calls.map((call) => String(call[0]))).not.toContain("/api/jobs/1/briefing");
});
