/** Machines and a head that serves them, for the tests of the pages that show them. */
import { vi } from "vitest";
import { setToken } from "../api/client.ts";
import type { Machine, User } from "../api/types.ts";

export const machine = (over: Partial<Machine> = {}): Machine => ({
  id: 1, name: "marin-1", host: "marin-1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null,
  status: "ready", draining: false, note: "", error: null, os: "linux", arch: "arm64", cores: 8, memoryMb: 24_576, gpus: 0, load1: null, freeMemoryMb: null,
  freeDiskMb: null, measuredAt: null, createdAt: 1, capacity: { cores: 8, memoryMb: 24_576, gpus: 0 }, runningTasks: 0, usedCores: 0, usedMemoryMb: 0,
  scheduledMemoryMb: 0, usedGpus: 0, queue: null, ...over,
});

/** One with two tasks, that has measured its load and free memory. */
export const busy = (over: Partial<Machine> = {}): Machine =>
  machine({ runningTasks: 2, usedCores: 2, usedMemoryMb: 20_480, scheduledMemoryMb: 20_480, load1: 4.38, freeMemoryMb: 6_144, measuredAt: 1, ...over });

export const user = (isAdmin: boolean): User => ({ login: "me", isAdmin, createdAt: 0 });

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A head with these machines, no history and nothing else unless `routes` says so. Returns what was written to it. */
export function serveMachines(machines: Machine[] | (() => Machine[]), routes: Record<string, () => Response> = {}) {
  const writes: { path: string; body: unknown }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method ?? "GET"} ${String(input)}`;
    if (!key.startsWith("GET")) writes.push({ path: key, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (routes[key]) return routes[key]();
    if (key === "GET /api/machines") return json(typeof machines === "function" ? machines() : machines);
    if (key.startsWith("GET /api/machines/history?")) return json({ at: [], machines: {} });
    if (key === "GET /api/memory") return json([]);
    if (key === "GET /api/admin/join") return json({ publicKey: "ssh-ed25519 AAAA", sshUser: "slaim", workDir: "slaim", command: "curl | sudo sh", accountCommand: "curl | sudo sh -s -- --account-only" });
    return json({ error: "not found" }, 404);
  });
  setToken("secret");
  return writes;
}
