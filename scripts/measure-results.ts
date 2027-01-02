/**
 * Run with `node scripts/measure-results.ts`. To measure the previous single
 * reads, run the same script in the parent checkout with cluster support.
 * LocalExecutor replaces SSH with local processes. No live cluster is contacted.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { targetFor } from "../src/accounts.ts";
import { runDir, Store } from "../src/db.ts";
import type { ResultRequest } from "../src/executor/results.ts";
import type { Target } from "../src/executor/types.ts";
import { UserKeys } from "../src/keys.ts";
import { Outside } from "../src/outside.ts";
import { Sources } from "../src/sources.ts";
import { newJob, startOn } from "../test/helpers.ts";
import { LocalExecutor } from "../test/local-executor.ts";

const count = 100;
const now = () => performance.now();
const samples = new Map<string, { start: number; read: number; send: number; ack: number }>();
const byDir = new Map<string, string>();
const sample = (dir: string) => samples.get(byDir.get(dir)!)!;

class MeasuredExecutor extends LocalExecutor {
  commands = 0;
  protected override argv(t: Target, args: string[] = [], command = "sh") {
    assert.equal(t.host, "data");
    if (!args.length) this.commands++; // Exclude argv prepared for a possible ControlMaster shutdown.
    return super.argv(t, args, command);
  }

  override async readFile(target: Target, dir: string, path: string) {
    const s = sample(dir);
    s.start = now();
    const file = await super.readFile(target, dir, path);
    file!.once("end", () => { s.read = now(); });
    return file;
  }

  override async readResults(target: Target, files: ResultRequest[], signal: AbortSignal) {
    const start = now();
    const found = await super.readResults(target, files, signal);
    const read = now();
    for (const { runDir } of files.slice(0, found.length)) Object.assign(sample(runDir), { start, read });
    return found;
  }
}

const executor = new MeasuredExecutor();
const keys = new UserKeys(executor.home);
const store = new Store(join(executor.home, "slaim.db"));
const sources = new Sources({
  store, executor, dataDir: executor.home, target: (m, u) => targetFor(store, keys, m, u),
  policy: { emit() {}, status: { enabled: false, failing: null } },
  publicUrl: "http://head.test", anywhere: true, killsWaiting() {},
});
const seen = new Set<string>();
/** The run that a call reports, by its path. */
const reported = (path: string) => /^\/runs\/(\w+)\/report$/.exec(path)?.[1];
const server = createServer(async (req, res) => {
  const sent = await text(req);
  if (req.url === "/jobs") return void res.end('{"jobs":[]}');
  if (req.url === "/jobs/example/renew") return void res.end(JSON.stringify({ taken: count - seen.size }));
  const id = reported(req.url!);
  assert(id);
  const body = JSON.parse(sent);
  assert.deepEqual(body.missing, {});
  assert.equal(Buffer.from(body.files["result.json"], "base64").toString(), JSON.stringify({ id }));
  assert(!seen.has(id));
  seen.add(id);
  res.end();
});
const send = Outside.prototype.send;
Outside.prototype.send = async function (url, options) {
  const id = reported(url.pathname);
  if (!id) return send.call(this, url, options);
  const s = samples.get(id)!;
  s.send = now();
  const response = await send.call(this, url, options);
  s.ack = now();
  return response;
};

try {
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  store.upsertUser("alice", false);
  const shared = { host: "login", port: null, workDir: "slaim" };
  store.addCluster({ ...shared, name: "hpc", jumpHost: null, transfer: { host: "data", port: null }, transferLimit: 3 });
  // Match head startup. The individual-read baseline predates live stream budgets.
  for (const c of store.clusters()) executor.setTransferLimit?.(c.name, c.transferLimit, c.registration);
  store.saveSlurmAccount({ user: "alice", address: "hpc", username: "ada", account: null });
  for (const name of ["a", "b"]) {
    store.addMachine({
      ...shared, name, cluster: "hpc", sshUser: null, capCores: null, capMemoryMb: null, capGpus: null, labels: [],
      slurm: { partition: name, jumpHost: null, setup: null, sbatchArgs: null, size: null },
    });
    store.setSlurmAccess(store.getMachine(name)!, "alice", null);
  }
  const source = store.addSource({ user: "alice", name: "local", url, token: "test" });
  const jobId = store.createJob(newJob(0, { acceptsTasks: true }));
  store.addSourceJob(source, "example", jobId);
  const task = newJob(1).tasks[0]!;
  store.addSourceRuns(source, jobId, Array.from({ length: count }, (_, i) => ({ runId: String(i + 1), task, results: ["result.json"] })));
  for (let i = 1; i <= count; i++) {
    startOn(store, store.getTask(i)!, i % 2 ? "a" : "b");
    store.finishTask(i, 0);
    const dir = runDir({ id: jobId, user: "alice" }, store.getTask(i)!);
    const id = String(i);
    mkdirSync(executor.dir(dir), { recursive: true });
    writeFileSync(join(executor.dir(dir), "result.json"), JSON.stringify({ id }));
    byDir.set(dir, id);
    samples.set(id, { start: 0, read: 0, send: 0, ack: 0 });
  }
  const began = now();
  sources.look();
  await sources.settled();
  const elapsedMs = now() - began;
  assert.equal(seen.size, count);
  assert.equal(store.openSourceRuns(source).length, 0);
  const times = [...samples.values()];
  const mean = (f: (s: typeof times[number]) => number) => Number((times.reduce((sum, s) => sum + f(s), 0) / count).toFixed(2));
  console.log({
    runs: count, commands: executor.commands, elapsedMs: Number(elapsedMs.toFixed(2)),
    meanQueueMs: mean((s) => s.start - began), meanRetrievalMs: mean((s) => s.read - s.start),
    meanReportQueueMs: mean((s) => s.send - s.read), meanHttpMs: mean((s) => s.ack - s.send),
  });
} finally {
  Outside.prototype.send = send;
  await sources.stop();
  server.close();
  store.close();
  rmSync(executor.home, { recursive: true, force: true });
}
