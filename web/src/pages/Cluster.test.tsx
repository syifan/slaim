import { screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { ClusterSummary } from "../api/types.ts";
import { fakeFetch, renderApp } from "../test/render.tsx";
import { UserColors } from "../components/marks.tsx";
import { Cluster } from "./Cluster.tsx";

const summary: ClusterSummary = {
  cores: { capacity: 512, used: 256 },
  memoryMb: { capacity: 2 * 1024 ** 2, scheduled: 1024 ** 2 },
  gpus: { capacity: 0, used: 0 },
  machines: { total: 3, ready: 2, draining: 0, down: 1 },
  tasks: { running: 40, pending: 300, queued: 900 },
  users: [
    { user: "alice", cores: 200, gpus: 0, running: 30, waiting: 1000, jobs: 2 },
    { user: "bob", cores: 56, gpus: 0, running: 10, waiting: 200, jobs: 1 },
  ],
  attention: [
    { kind: "machines", machines: [{ name: "epyc-3", status: "unreachable", error: null, lastSeen: 1_800_000_000_000 }] },
    { kind: "failures", jobId: 9, user: "alice", name: "sweep", intent: "Sweep the cache sizes", failed: 12, lastAt: Date.now() - 60_000 },
  ],
};

test("the cluster page shows how busy it is, who uses it, and links what needs attention to where it can be seen", async () => {
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/cluster/summary": { body: summary },
    "GET /api/cluster/history?hours=24": { body: [] },
    "GET /api/machines": { body: [] },
  }));
  renderApp(<Cluster />, "/");

  expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("50% busy, 256 of 512 cores");
  expect(screen.getByText("1 TB of 2 TB")).toBeTruthy();
  expect(screen.getByText("300")).toBeTruthy();
  expect(screen.getByText("900")).toBeTruthy();
  expect(screen.queryByText("GPUs")).toBeNull(); // a cluster without GPUs does not mention them

  const attention = screen.getByRole("heading", { name: "Needs attention" }).closest("section")!;
  expect(within(attention).getByRole("link", { name: "epyc-3" }).getAttribute("href")).toBe("/machines/epyc-3");
  expect(within(attention).getByRole("link", { name: "Job #9" }).getAttribute("href")).toBe("/jobs/9?tasks=failed");
  expect(within(attention).getByText(/has 12 failed tasks in the last day/)).toBeTruthy();
  expect(within(attention).getByText(/^alice: sweep\. Last one/)).toBeTruthy();

  const users = screen.getByRole("heading", { name: "Users" }).closest("section")!;
  expect(within(users).getByRole("link", { name: "alice" }).getAttribute("href")).toBe("/jobs?user=alice");
  expect(screen.getByText("No history yet: the cluster's use is recorded every 5 minutes.")).toBeTruthy();
});

test("core amounts keep their fractions; counts of tasks and machines stay whole", async () => {
  const fractional: ClusterSummary = {
    ...summary,
    cores: { capacity: 7.5, used: 0.25 },
    users: [{ user: "alice", cores: 0.25, gpus: 0, running: 1, waiting: 0, jobs: 1 }],
    attention: [],
  };
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/cluster/summary": { body: fractional },
    "GET /api/cluster/history?hours=24": { body: [] },
    "GET /api/machines": { body: [] },
  }));
  renderApp(<Cluster />, "/");
  expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("3% busy, 0.25 of 7.5 cores");
  expect(screen.getByText("idle 7.25")).toBeTruthy();
  const users = screen.getByRole("heading", { name: "Users" }).closest("section")!;
  expect(within(users).getAllByRole("cell").map((c) => c.textContent).slice(1)).toEqual(["0.25", "1", "0", "1"]);
});

test("a machine whose probe failed is listed with the reason, without a time it was last up", async () => {
  vi.stubGlobal("fetch", fakeFetch({
    "GET /api/cluster/summary": { body: { ...summary, attention: [{ kind: "machines", machines: [{ name: "ghost", status: "unprobed", error: "cannot reach ghost", lastSeen: null }] }] } },
    "GET /api/cluster/history?hours=24": { body: [] },
    "GET /api/machines": { body: [] },
  }));
  renderApp(<Cluster />, "/");
  expect(await screen.findByText("1 machine unprobed")).toBeTruthy();
  expect(screen.getByText(/The probe of ghost failed: cannot reach ghost/)).toBeTruthy();
});

test("the history names who used the cluster in that time, also when it is idle now; a user has one color in both legends", async () => {
  const sample = (i: number, cores: Record<string, number>) => ({ at: Date.now() - (3 - i) * 300_000, running: 1, waiting: 0, cores });
  const serve = (users: ClusterSummary["users"]) =>
    vi.stubGlobal("fetch", fakeFetch({
      "GET /api/cluster/summary": { body: { ...summary, users, attention: [] } },
      "GET /api/cluster/history?hours=24": { body: [sample(0, { carol: 10, dave: 90 }), sample(1, { dave: 80 })] },
      "GET /api/machines": { body: [] },
    }));
  const swatches = (legend: HTMLElement) =>
    Object.fromEntries([...legend.children].map((e) => [e.textContent!, e.querySelector<HTMLElement>("i")!.style.background]));

  serve([]);
  const idle = renderApp(<Cluster />, "/");
  const legend = swatches(await screen.findByRole("group", { name: "Users in the chart" }));
  expect(Object.keys(legend)).toEqual(["dave", "carol"]); // by use; nobody else used any, so no "others"
  expect(new Set(Object.values(legend)).size).toBe(2);
  idle.unmount();

  // Carol uses the cluster now, and has the first color.
  serve([{ user: "carol", cores: 5, gpus: 0, running: 1, waiting: 0, jobs: 1 }]);
  renderApp(<UserColors value={new Map([["carol", 0]])}><Cluster /></UserColors>, "/");
  const chart = swatches(await screen.findByRole("group", { name: "Users in the chart" }));
  expect(chart).toEqual({ dave: "var(--s-user-2)", carol: "var(--s-user-1)" });
  const bar = screen.getByRole("img", { name: "Cores in use by user" });
  expect(within(bar).getByTitle("carol: 5").style.background).toBe("var(--s-user-1)");
});

test("explains a long wait by what even the smallest waiting task needs", async () => {
  const needs = (cores: number) => ({ cores, memoryMb: 1024, gpus: 0, diskMb: 0 });
  const waiting = { kind: "waiting", jobId: 5, user: "alice", name: "sweep", intent: "", waiting: 3, since: Date.now() - 7_200_000 };
  const machine = { name: "m1", status: "ready", draining: false, labels: [], cores: 8, capacity: { cores: 8, memoryMb: 8192, gpus: 0 }, usedCores: 6, usedGpus: 0, runningTasks: 1 };
  const show = (min: number, max: number) => {
    vi.stubGlobal("fetch", fakeFetch({
      "GET /api/cluster/summary": { body: { ...summary, attention: [{ ...waiting, taskResources: { min: needs(min), max: needs(max) } }] } },
      "GET /api/cluster/history?hours=24": { body: [] },
      "GET /api/machines": { body: [machine] },
    }));
    return renderApp(<Cluster />, "/");
  };
  const { unmount } = show(1, 4); // the smallest fits: the cores are not what it waits for
  expect(await screen.findByText(/each needs 1 to 4 cores, 1\.0 GB\.$/)).toBeTruthy();
  unmount();
  show(3, 4);
  expect(await screen.findByText(/each needs 3 to 4 cores, 1\.0 GB; the most free on any machine is 2 cores\./)).toBeTruthy();
});
