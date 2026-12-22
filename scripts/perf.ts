/**
 * Times the API calls of the website's pages on a seeded cluster at scale
 * (see seed.ts):
 *
 *     npm run perf
 *
 * Reports p50, p95 and the slowest of each call; the goal is a p95 under
 * 200 ms. Also times one pass of the dispatcher over the machines' queues,
 * which is not a page's call but runs on every monitor tick, the state that
 * the policy agent is given in each run, and its queue operations on the
 * 100,000-task job. Not part of `npm test`.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { serve } from "@hono/node-server";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSlaim } from "../src/app.ts";
import { parseConfig } from "../src/config.ts";
import { schedulerInput } from "../src/dispatcher.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import { agentTools, concernedWith, snapshot } from "../src/policy/tools.ts";
import { work } from "../src/policy/work.ts";
import { fingerprint, schedule } from "../src/scheduler.ts";
import { machineViews } from "../src/views.ts";
import { seed } from "./seed.ts";

const RUNS = Number(process.env.RUNS ?? 30);
const TARGET_MS = 200;

const dataDir = mkdtempSync(join(tmpdir(), "slaim-perf-"));
const raw = { auth: { admins: ["admin"], devMode: true } };
writeFileSync(join(dataDir, "config.json"), JSON.stringify(raw));
const executor = new FakeExecutor();
const slaim = createSlaim(parseConfig(raw), { dataDir, executor, headPublicKey: "ssh-ed25519 AAAAPERF perf" });

let t = performance.now();
const seeded = seed(slaim.store);
console.log(`Seeded ${seeded.jobs.toLocaleString()} jobs, ${seeded.tasks.toLocaleString()} tasks in ${((performance.now() - t) / 1000).toFixed(1)} s; big job #${seeded.bigJobId}.\n`);

// A job of MIXED commands run twice each, the first run finished: the
// worst case for learning memory per command group (Store.memoryHistory).
const MIXED = Number(process.env.MIXED ?? 50_000);
t = performance.now();
const mixedJobId = slaim.store.transaction(() => {
  const commands = Array.from({ length: 2 * MIXED }, (_, i) => `./configs/c${i % MIXED}/run.sh --fast`);
  const jobId = slaim.store.createJob({
    user: "syifan", name: "mixed-commands", intent: "One script per configuration",
    os: "linux", arch: null, labels: [], token: "slaim_job_perf_mixed", held: false,
    tasks: commands.map((command) => ({ command, env: {}, fingerprint: fingerprint(command), cores: 1, memoryMb: 1024, gpus: 0, diskMb: 0 })),
  });
  const any = { cores: 1e9, memoryMb: 1e12, gpus: 1e6, diskMb: 1e12 };
  for (const task of slaim.store.listTasks({ jobId, limit: MIXED })) {
    slaim.store.enqueue({ machine: "epyc-001", jobId, count: 1, firstIndex: task.idx, lastIndex: task.idx, fit: any });
    slaim.store.startTask(task.id);
    slaim.store.confirmTaskStart(task.id);
    slaim.store.recordTaskPeak(task.id, 300 + (task.idx % 500));
    slaim.store.finishTask(task.id, 0, null);
  }
  // The other run of each in the machines' queues, 1,000 to a machine, where the dispatcher needs its memory.
  for (let k = 0; k * 1000 < MIXED; k++) slaim.store.enqueue({ machine: `epyc-${String((k % 168) + 1).padStart(3, "0")}`, jobId, count: 1000, fit: any });
  return jobId;
});
console.log(`Added job #${mixedJobId}: ${MIXED.toLocaleString()} commands, each finished once and pending once in a machine's queue, in ${((performance.now() - t) / 1000).toFixed(1)} s.\n`);

const login = await slaim.app.request("/api/auth/dev-login", { method: "POST", body: JSON.stringify({ login: "syifan" }) });
const { token } = (await login.json()) as { token: string };

const big = seeded.bigJobId;
const pages: Record<string, string[]> = {
  "Shell": ["/api/me", "/api/info"],
  "Cluster": ["/api/cluster/summary", "/api/cluster/history?hours=24", "/api/machines"],
  "Machines": ["/api/machines", "/api/machines/history?hours=6", "/api/memory", "/api/machines/history?hours=24&machine=epyc-031"],
  "Jobs": [
    "/api/jobs?state=unfinished&limit=25",
    "/api/jobs/counts",
    "/api/jobs?state=unfinished&limit=25&offset=300",
    "/api/jobs?state=finished&days=7&limit=25",
    "/api/jobs?state=failures&days=7&limit=25",
    "/api/jobs?user=jlee&state=unfinished&limit=25",
    "/api/jobs/counts?user=jlee",
    "/api/jobs?q=sweep&limit=25",
    "/api/jobs?label=gpu&state=unfinished&limit=25",
  ],
  "Job (100k tasks)": [
    `/api/jobs/${big}`,
    `/api/jobs/${big}/summary`,
    `/api/jobs/${big}/inputs`,
    `/api/jobs/${big}/tasks?state=failed&sort=recent&limit=25`,
    `/api/jobs/${big}/tasks?state=succeeded&sort=recent&limit=25`,
    `/api/jobs/${big}/tasks?state=succeeded&sort=recent&limit=25&offset=30000`,
    `/api/jobs/${big}/tasks?state=running&limit=25&offset=10000`,
    `/api/jobs/${big}/tasks?limit=25&offset=90000`,
    `/api/jobs/${big}/tasks?state=failed&sort=recent&limit=25&failure=${slaim.store.jobProgress(big)!.failureGroups[0]!.key}`,
    `/api/jobs/${big}/tasks?q=pyc-03&limit=25`,
    `/api/jobs/${big}/tasks?q=fft&limit=25`,
    `/api/jobs/${big}/tasks?machine=epyc-031&limit=25`,
    `/api/jobs/${big}/tasks?state=pending&limit=25`,
    `/api/jobs/${big}/tasks?state=queued&limit=25&offset=40000`,
  ],
  "Task": ["/api/tasks/5000", "/api/tasks?state=failed&limit=25"],
};

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
const rows: [string, number, number, number][] = [];
for (const [page, paths] of Object.entries(pages)) {
  for (const path of paths) {
    const times: number[] = [];
    for (let i = 0; i < RUNS + 3; i++) {
      t = performance.now();
      const res = await slaim.app.request(path, { headers: { authorization: `Bearer ${token}` } });
      await res.arrayBuffer();
      if (res.status !== 200) throw new Error(`${path}: ${res.status}`);
      if (i >= 3) times.push(performance.now() - t);
    }
    times.sort((a, b) => a - b);
    rows.push([`${page.padEnd(17)} ${path}`, quantile(times, 0.5), quantile(times, 0.95), times.at(-1)!]);
  }
}

const ms = (x: number) => x.toFixed(1).padStart(7);
console.log(`${"call".padEnd(100)}     p50     p95     max  (ms, ${RUNS} runs)`);
for (const [name, p50, p95, max] of rows) console.log(`${name.padEnd(100)} ${ms(p50)} ${ms(p95)} ${ms(max)}${p95 > TARGET_MS ? "  SLOW" : ""}`);
const slow = rows.filter((r) => r[2] > TARGET_MS);
console.log(slow.length ? `\n${slow.length} calls over the ${TARGET_MS} ms target.` : `\nAll calls under the ${TARGET_MS} ms target at p95.`);

// The scheduler and the views over the same state.
const time = <T>(fn: () => T) => {
  const start = performance.now();
  const result = fn();
  return [result, performance.now() - start] as const;
};
const [history, historyMs] = time(() => slaim.store.memoryHistory());
const [input, readMs] = time(() => schedulerInput(slaim.store, Date.now()));
const [placements, scheduleMs] = time(() => schedule(input));
const [, viewsMs] = time(() => machineViews(slaim.store));
console.log(
  `\nDispatcher, not a page's call: reading its input (${input.pending.length.toLocaleString()} pending in ${input.machines.length} machines' queues, ${input.running.length.toLocaleString()} running tasks) ${readMs.toFixed(0)} ms, ` +
    `one pass ${scheduleMs.toFixed(0)} ms (${placements.length} placements); of the reading, memory history ${historyMs.toFixed(0)} ms ` +
    `(${history.programs.sameJob.size.toLocaleString()} programs and ${history.commands.sameJob.size.toLocaleString()} exact commands with a peak in their job). Machine views ${viewsMs.toFixed(0)} ms.`,
);

const [, snapshotMs] = time(() => snapshot(slaim.store));
const [, workMs] = time(() => work(slaim.store));
console.log(`The state that the policy agent is given, once per run: ${snapshotMs.toFixed(0)} ms; of that, how much work each machine has ${workMs.toFixed(0)} ms.`);

// The policy agent's queue operations, each one statement or transaction, on the big job.
const fit = { cores: 256, memoryMb: 1_048_576, gpus: 0, diskMb: 1e9 };
const [moved, enqueueMs] = time(() => slaim.store.enqueue({ machine: "epyc-002", jobId: big, count: 5_000, fit }));
const [, reorderMs] = time(() => slaim.store.reorder({ jobId: big, to: "front" }));
const [, queuesMs] = time(() => slaim.store.queues());
const [back, dequeueMs] = time(() => slaim.store.dequeue({ jobId: big }));
const [, durationsMs] = time(() => slaim.store.taskDurations(big, 10));
console.log(
  `Queue operations on job #${big}: enqueue ${moved.toLocaleString()} tasks ${enqueueMs.toFixed(0)} ms, reorder to the front ${reorderMs.toFixed(0)} ms, ` +
    `all queues ${queuesMs.toFixed(0)} ms, dequeue all ${back.reduce((n, c) => n + c.tasks, 0).toLocaleString()} from ${back.length} machines ${dequeueMs.toFixed(0)} ms; ` +
    `how long its tasks took, by program (query_job) ${durationsMs.toFixed(0)} ms.`,
);

// The agent's enqueue tool itself, 200 entries on the big job; then the one
// scheduling pass it asks for, which starts what fits on workers that answer.
// Meanwhile a separate HTTP client asks for a small page over and over, one
// request after the other: one of them waits for the tool call and the pass,
// which hold up the head. In-process requests issued as the tool returns run
// before the pass begins.
for (const m of slaim.store.listMachines()) executor.addWorker(m.host, { cores: m.cores ?? 1, memoryMb: m.memoryMb ?? 1 });
const ready = slaim.store.listMachines().filter((m) => m.status === "ready" && !m.draining && m.labels.includes("epyc")).map((m) => m.name);
const entries = Array.from({ length: 200 }, (_, i) => ({ machine: ready[i % ready.length]!, jobId: big, count: 100 }));
const runId = slaim.store.startAgentRun({ eventIds: [], provider: "perf", model: "perf", instructions: "", prompt: "" });
let passAsked = 0;
const hooks = { emit: () => {}, queuesChanged: () => void (passAsked++, slaim.monitor.requestSchedule()), killsWaiting: () => {} };
const tools = agentTools(slaim.store, runId, (x) => x, new AbortController().signal, concernedWith(), hooks);
const dispatch = slaim.dispatcher.schedule.bind(slaim.dispatcher);
let passMs = 0;
slaim.dispatcher.schedule = () => {
  const start = performance.now();
  dispatch();
  passMs += performance.now() - start;
};
const runningBefore = slaim.store.countTasks({ state: "running" });
const server = serve({ fetch: slaim.app.fetch, hostname: "127.0.0.1", port: 0 });
await new Promise<void>((resolve) => server.once("listening", resolve));
const client = spawn(process.execPath, ["-e", `
  let stop = false;
  process.stdin.on("data", () => (stop = true));
  const times = [];
  (async () => {
    while (!stop) {
      const start = performance.now();
      const res = await fetch(process.env.PERF_URL, { headers: { authorization: "Bearer " + process.env.PERF_TOKEN } });
      await res.arrayBuffer();
      times.push(performance.now() - start);
      if (times.length === 1) console.log("ready");
      await new Promise((r) => setTimeout(r, 20));
    }
    console.log(JSON.stringify({ requests: times.length, maxMs: Math.max(...times), medianMs: times.sort((a, b) => a - b)[times.length >> 1] }));
  })();
`], {
  env: { ...process.env, PERF_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/tasks/5000`, PERF_TOKEN: token },
  stdio: ["pipe", "pipe", "inherit"],
});
const lines = createInterface({ input: client.stdout! })[Symbol.asyncIterator]();
await lines.next(); // its first answer: it is under way
await new Promise((r) => setTimeout(r, 200));
t = performance.now();
const enqueued = (await tools.enqueue.execute!({ entries, reason: "perf" }, { toolCallId: "perf", messages: [], context: {} })) as { results: { tasks?: number }[] };
const toolMs = performance.now() - t;
const during = ["/api/machines", `/api/jobs/${big}`, "/api/cluster/summary", "/api/jobs?state=unfinished&limit=25"].map(async (path) => {
  const start = performance.now();
  const res = await slaim.app.request(path, { headers: { authorization: `Bearer ${token}` } });
  await res.arrayBuffer();
  return `${path} ${(performance.now() - start).toFixed(0)} ms`;
});
await slaim.monitor.settled();
const pageTimes = await Promise.all(during);
await slaim.dispatcher.settled();
await new Promise((r) => setTimeout(r, 200));
client.stdin!.end("stop\n");
const { requests, maxMs, medianMs } = JSON.parse((await lines.next()).value as string) as { requests: number; maxMs: number; medianMs: number };
server.close();
console.log(
  `Enqueue tool, ${entries.length} entries on job #${big} (${enqueued.results.reduce((n, r) => n + (r.tasks ?? 0), 0).toLocaleString()} tasks): ${toolMs.toFixed(0)} ms; ` +
    `${passAsked} pass requested, which took ${passMs.toFixed(0)} ms and started ${(slaim.store.countTasks({ state: "running" }) - runningBefore).toLocaleString()} tasks. ` +
    `A separate HTTP client asking for /api/tasks/5000 meanwhile: ${requests} requests, median ${medianMs.toFixed(0)} ms, the slowest ${maxMs.toFixed(0)} ms ` +
    `(it waited for the tool call and the pass). In-process requests issued as the tool returned, before the pass began: ${pageTimes.join(", ")}.`,
);

slaim.store.close();
rmSync(dataDir, { recursive: true, force: true });
