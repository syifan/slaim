import { screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import type { ClusterSummary } from "../api/types.ts";
import { fakeFetch, renderApp } from "../test/render.tsx";
import { Cluster } from "./Cluster.tsx";

const summary: ClusterSummary = {
  cores: { capacity: 512, used: 256 },
  memoryMb: { capacity: 2 * 1024 ** 2, scheduled: 1024 ** 2 },
  gpus: { capacity: 0, used: 0 },
  machines: { total: 3, ready: 2, draining: 0, down: 1 },
  tasks: { running: 40, waiting: 1200 },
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
  expect(screen.getByText("1,200")).toBeTruthy();
  expect(screen.queryByText("GPUs")).toBeNull(); // a cluster without GPUs does not mention them

  const attention = screen.getByRole("heading", { name: "Needs attention" }).closest("section")!;
  expect(within(attention).getByRole("link", { name: "epyc-3" }).getAttribute("href")).toBe("/machines?q=epyc-3");
  expect(within(attention).getByRole("link", { name: "Job #9" }).getAttribute("href")).toBe("/jobs/9?tasks=failed");
  expect(within(attention).getByText(/has 12 failed tasks in the last day/)).toBeTruthy();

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
