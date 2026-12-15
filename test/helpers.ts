import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import { createSlaim, type Slaim } from "../src/app.ts";
import { parseConfig, type Config } from "../src/config.ts";
import { FakeExecutor } from "../src/executor/fake.ts";

export interface TestCluster {
  slaim: Slaim;
  executor: FakeExecutor;
  config: Config;
  /** Calls the API as `user` (logged in through dev mode) and returns status and parsed body. */
  api(user: string | null, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
  /** Registers a fake worker as a ready machine. */
  addMachine(name: string, probe?: Parameters<FakeExecutor["addWorker"]>[1], extra?: Record<string, unknown>): Promise<void>;
  /** Polls the workers and schedules, then waits until task starts have been delivered. */
  tick(): Promise<void>;
}

export const tempDir = () => mkdtempSync(join(tmpdir(), "slaim-test-"));

/** A head with a fake executor; users `admin` (admin), `alice` and `bob` exist. */
export function testCluster(
  options: { dataDir?: string; model?: LanguageModel | null; executor?: FakeExecutor; fetch?: typeof fetch; config?: Record<string, unknown> } = {},
): TestCluster {
  const config = parseConfig({
    dataDir: options.dataDir ?? tempDir(),
    publicUrl: "http://head.test",
    auth: { admins: ["admin"], devMode: true },
    monitor: { unreachableAfterPolls: 2 },
    ...options.config,
  });
  const executor = options.executor ?? new FakeExecutor();
  const slaim = createSlaim(config, { executor, model: options.model ?? null, headPublicKey: "ssh-ed25519 AAAATEST slaim-head", fetch: options.fetch });
  slaim.store.upsertUser("alice", false);
  slaim.store.upsertUser("bob", false);

  const tokens = new Map<string, string>();
  const api: TestCluster["api"] = async (user, method, path, body, headers = {}) => {
    if (user && !tokens.has(user)) {
      const res = await slaim.app.request("/api/auth/dev-login", { method: "POST", body: JSON.stringify({ login: user }) });
      tokens.set(user, ((await res.json()) as { token: string }).token);
    }
    const res = await slaim.app.request(path, {
      method,
      headers: { ...(user ? { authorization: `Bearer ${tokens.get(user)}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed };
  };

  return {
    slaim,
    executor,
    config,
    api,
    async addMachine(name, probe, extra = {}) {
      executor.addWorker(name, probe);
      const res = await api("admin", "POST", "/api/admin/machines", { name, ...extra });
      if (res.status !== 201 || res.body.status !== "ready") throw new Error(`adding ${name} failed: ${JSON.stringify(res.body)}`);
    },
    async tick() {
      await slaim.monitor.requestTick();
      await slaim.dispatcher.settled();
    },
  };
}

/** A job of `n` tasks, each `./sim --seed <i>`, declaring 1 core and 1000 MB unless overridden. */
export const job = (n: number, overrides: Record<string, unknown> = {}) => ({
  resources: { cores: 1, memoryMb: 1000 },
  tasks: Array.from({ length: n }, (_, i) => ({ command: `./sim --seed ${i}` })),
  ...overrides,
});
