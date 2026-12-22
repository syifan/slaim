/**
 * A head over a cluster at scale, to explore the website:
 *
 *     npm run build && npm run demo [-- <new data directory>]
 *
 * Seeds a new data directory (see seed.ts), then serves it on 127.0.0.1 in
 * dev mode with fake workers, which finish a few tasks every few seconds so
 * that the pages move. A stand-in for the policy agent's model keeps the
 * machines' queues fed, so no API key is needed. Not part of the shipped head.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { MockLanguageModelV4 } from "ai/test";
import { createSlaim } from "../src/app.ts";
import { parseConfig } from "../src/config.ts";
import { runDir, type Store } from "../src/db.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import { matches } from "../src/scheduler.ts";
import { machineViews } from "../src/views.ts";
import { measured, seed } from "./seed.ts";

/**
 * What the demo's stand-in agent puts in the machines' queues in a run: each
 * ready machine's queue is topped up to twice its cores, with the oldest jobs
 * that suit it. A real agent decides by the jobs' intents and the notes.
 */
function topUp(store: Store) {
  const jobs = store
    .listJobs({ state: "unfinished", limit: 1000 })
    .filter((j) => !j.held && (j.taskCounts.queued ?? 0) > 0)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((j) => ({ job: j, left: j.taskCounts.queued!, cores: j.taskResources?.max.cores ?? 1 }));
  const entries: { machine: string; jobId: number; count: number }[] = [];
  for (const m of machineViews(store)) {
    if (m.status !== "ready" || m.draining) continue;
    let room = 2 * m.capacity.cores - (m.queue?.cores ?? 0);
    for (const j of jobs) {
      if (room < j.cores) continue;
      if (!j.left || !matches(m, j.job)) continue;
      const count = Math.min(j.left, Math.floor(room / j.cores));
      entries.push({ machine: m.name, jobId: j.job.id, count });
      j.left -= count;
      room -= count * j.cores;
    }
  }
  return entries;
}

const usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 0, text: 0, reasoning: undefined },
};
const say = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] });
/** The stand-in for the agent's model: one step of enqueueing through the agent's own tool, then done. */
const demoModel = (store: Store) =>
  new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      if (prompt.at(-1)!.role === "tool") return say("Topped up the machines' queues (the demo's stand-in for the agent).");
      const entries = topUp(store);
      if (!entries.length) return say("The machines' queues are full enough.");
      const input = { entries, reason: "The demo keeps every ready machine's queue at about twice its cores, oldest jobs first" };
      return {
        content: [{ type: "tool-call" as const, toolCallId: "enqueue", toolName: "enqueue", input: JSON.stringify(input) }],
        finishReason: { unified: "tool-calls" as const, raw: undefined },
        usage,
        warnings: [],
      };
    },
  });

const port = Number(process.env.PORT ?? 8420);
const dataDir = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(), "slaim-demo-"));
if (existsSync(dataDir) && readdirSync(dataDir).length > 0 && process.argv[2]) {
  console.error(`${dataDir} is not empty: the demo needs a new data directory.`);
  process.exit(1);
}
mkdirSync(dataDir, { recursive: true });
const raw = { listen: { host: "127.0.0.1", port }, publicUrl: `http://127.0.0.1:${port}`, auth: { admins: ["admin"], devMode: true } };
writeFileSync(join(dataDir, "config.json"), JSON.stringify(raw, null, 2));

const executor = new FakeExecutor();
const webDir = fileURLToPath(new URL("../web/dist", import.meta.url));
const slaim = createSlaim(parseConfig(raw), {
  dataDir,
  executor,
  headPublicKey: "ssh-ed25519 AAAADEMO slaim-demo",
  webDir: existsSync(webDir) ? webDir : undefined,
  agentModel: () => demoModel(slaim.store),
});
if (!existsSync(webDir)) console.warn("web/dist is missing: run `npm run build` first to see the website.");

console.log(`Seeding ${dataDir} …`);
const started = performance.now();
const seeded = seed(slaim.store);
console.log(`Seeded ${seeded.machines.length} machines, ${seeded.jobs.toLocaleString()} jobs and ${seeded.tasks.toLocaleString()} tasks in ${((performance.now() - started) / 1000).toFixed(1)} s.`);
// This turns the agent on; its key is never sent anywhere, as the stand-in answers. On start, the agent is told about the seeded unfinished jobs.
slaim.settings.addModel({ provider: "openai", model: "demo stand-in", apiKey: "not-a-key" }, "admin");

// Fake workers that match the machines, with the tasks the seed left running on them.
for (const m of seeded.machines) {
  const worker = executor.addWorker(m.name, { os: "linux", arch: m.arch, cores: m.cores, memoryMb: m.memoryMb, gpus: m.gpus, freeDiskMb: 2_000_000 });
  worker.reachable = m.state !== "unreachable" && m.state !== "error";
}
for (const t of slaim.store.runningTasks()) {
  const dir = runDir(t.job, t);
  executor.workers.get(t.machine!)!.tasks.set(dir, {
    spec: { runDir: dir, command: t.command, env: {} },
    status: { state: "running", peakMemoryMb: t.peakMemoryMb },
    files: new Map([["stdout", ""], ["stderr", ""]]),
  });
}

// What the workers measure follows what runs on them.
const measure = () => {
  for (const m of machineViews(slaim.store)) {
    const worker = executor.workers.get(m.name);
    if (!worker) continue; // added in the demo
    const { load1, memoryInUseMb } = measured(m.name, m, worker.probe.memoryMb);
    worker.load1 = load1;
    worker.freeMemoryMb = worker.probe.memoryMb - memoryInUseMb;
  }
};
measure();
const measuring = setInterval(measure, 10_000);

// Every few seconds some running tasks end; about one in a hundred fails.
const FAILURES = ["Segmentation fault (core dumped)", "Error: config configs/mi300x-096.json not found", "Killed"];
let n = 0;
const churn = setInterval(() => {
  for (const worker of executor.workers.values()) {
    for (const [dir, task] of worker.tasks) {
      if (task.status.state !== "running" || Math.random() > 0.00015) continue; // about the rate the seed finishes tasks at
      const failed = Math.random() < 0.01;
      const stderr = failed ? `${FAILURES[n++ % FAILURES.length]}\n` : "";
      executor.finish(dir, failed ? (stderr.startsWith("Seg") ? 139 : 1) : 0, 800 + Math.random() * 1500, { stderr });
    }
  }
}, 3000);

const server = serve({ fetch: slaim.app.fetch, hostname: "127.0.0.1", port }, (info) => {
  console.log(`Demo at http://${info.address}:${info.port}: log in as "admin" (or any user, e.g. "syifan"). Data in ${dataDir}.`);
  console.log(`The job with ${(100_000).toLocaleString()} tasks is #${seeded.bigJobId}.`);
});
slaim.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    clearInterval(churn);
    clearInterval(measuring);
    slaim.closing();
    server.close(() => void slaim.stop().finally(() => process.exit(0)));
  });
}
