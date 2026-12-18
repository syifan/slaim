/**
 * A head over a cluster at scale, to explore the website:
 *
 *     npm run build && npm run demo [-- <new data directory>]
 *
 * Seeds a new data directory (see seed.ts), then serves it on 127.0.0.1 in
 * dev mode with fake workers, which finish a few tasks every few seconds so
 * that the pages move. Not part of the shipped head.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createSlaim } from "../src/app.ts";
import { parseConfig } from "../src/config.ts";
import { runDir } from "../src/db.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import { seed } from "./seed.ts";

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
});
if (!existsSync(webDir)) console.warn("web/dist is missing: run `npm run build` first to see the website.");

console.log(`Seeding ${dataDir} …`);
const started = performance.now();
const seeded = seed(slaim.store);
console.log(`Seeded ${seeded.machines.length} machines, ${seeded.jobs.toLocaleString()} jobs and ${seeded.tasks.toLocaleString()} tasks in ${((performance.now() - started) / 1000).toFixed(1)} s.`);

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
    slaim.dispatcher.pause();
    server.close(() => void slaim.stop().finally(() => process.exit(0)));
  });
}
