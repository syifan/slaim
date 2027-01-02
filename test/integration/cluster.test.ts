import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { serve, type ServerType } from "@hono/node-server";
import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createSlaim, type Slaim } from "../../src/app.ts";
import { parseConfig } from "../../src/config.ts";
import { runDir, type Store } from "../../src/db.ts";
import { SshExecutor } from "../../src/executor/ssh.ts";
import { INPUTS_EXAMPLE, PULL_EXAMPLE } from "../../src/instructions.ts";
import { ensureHeadKey } from "../../src/keys.ts";
import { matches } from "../../src/scheduler.ts";
import { NO_GAPS, withoutBriefings } from "../helpers.ts";
import { call, say } from "../model.ts";

/**
 * End-to-end tests against real workers: Docker containers that run sshd and
 * have nothing of slaim installed. The head runs in this process with the
 * real SshExecutor, and everything goes through its HTTP API. A task starts
 * only once the policy agent has put it in a machine's queue: a scripted
 * model does that through the agent's own tools.
 */

const IMAGE = "slaim-test-worker";
const hasDocker = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;
if (!hasDocker) console.warn("Docker is not available: skipping the integration tests.");

// Asynchronous, because the head runs in this process and containers call back into it.
const run = promisify(execFile);
const docker = async (...args: string[]) => (await run("docker", args)).stdout.trim();

interface Head {
  slaim: Slaim;
  server: ServerType;
  url: string;
}

describe.skipIf(!hasDocker)("cluster of sshd containers", () => {
  const dataDir = mkdtempSync("/tmp/slaim-it-");
  const hostKeysDir = join(dataDir, "host_keys");
  const workers: { name: string; container: string; port: number }[] = [];
  let head: Head;
  let executor: SshExecutor;
  let token: string;
  /** The store of the head that runs now, for the agent's model to look at. */
  let store: Store;
  /** Jobs whose tasks the agent puts in this machine's queue. */
  const pinned = new Map<number, string>();
  /**
   * The policy agent's model in these tests: in every run it puts the queued
   * tasks of each job that its owner does not hold in a machine's queue: the
   * one it is pinned to, or else the first by name that is ready and suits it.
   */
  const placer = new MockLanguageModelV4({
    doGenerate: async ({ prompt }) => {
      if (prompt.at(-1)!.role === "tool") return say("Done.");
      const machines = store.listMachines().filter((m) => m.status === "ready" && !m.draining);
      const entries = store.listJobs({ state: "unfinished", limit: 1000 }).flatMap((j) => {
        const machine = pinned.get(j.id) ?? machines.find((m) => matches(m, j))?.name;
        return !j.held && j.taskCounts.queued && machine ? [{ machine, jobId: j.id, count: j.taskCounts.queued }] : [];
      });
      return entries.length ? call(["enqueue", { entries, reason: "first machine that suits" }]) : say("Nothing to do.");
    },
  });
  let model: LanguageModel = placer;
  const noBriefings = new MockLanguageModelV4({ doGenerate: async () => say("None.") });

  /** Starts a head on the shared data directory, as a (re)started service would. */
  async function startHead(): Promise<Head> {
    // Containers reach the host as host.docker.internal: through the bridge
    // on Linux (so listen on all interfaces), through loopback on Docker Desktop.
    const host = process.platform === "linux" ? "0.0.0.0" : "127.0.0.1";
    let slaim!: Slaim;
    const server = serve({ fetch: (req) => slaim.app.fetch(req), hostname: host, port: 0 });
    await new Promise((resolve) => server.once("listening", resolve));
    const port = (server.address() as AddressInfo).port;
    const config = parseConfig({ publicUrl: `http://host.docker.internal:${port}`, auth: { admins: ["admin"], devMode: true } });
    const key = ensureHeadKey(dataDir);
    executor = new SshExecutor({ keyPath: key.keyPath, hostKeysDir, extraArgs: () => slaim.settings.get("ssh").extraArgs });
    slaim = createSlaim(config, {
      dataDir,
      executor,
      headPublicKey: key.publicKey,
      agentModel: (_, use) => (use?.briefing ? noBriefings : model),
      agentGaps: () => NO_GAPS,
    });
    store = slaim.store;
    withoutBriefings(store);
    slaim.settings.update("monitor", { pollIntervalSeconds: 0.5, unreachableAfterPolls: 2 }, "admin");
    slaim.settings.update("ssh", { extraArgs: ["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"] }, "admin");
    if (!slaim.settings.agentModels().length) slaim.settings.addModel({ provider: "openai", apiKey: "not-a-key" }, "admin");
    slaim.start();
    return { slaim, server, url: `http://127.0.0.1:${port}` };
  }

  async function stopHead(h: Head): Promise<void> {
    await new Promise((resolve) => h.server.close(resolve));
    await h.slaim.stop();
  }

  async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const res = await fetch(head.url + path, {
      method,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await res.text();
    try {
      return { status: res.status, body: JSON.parse(text) };
    } catch {
      return { status: res.status, body: text };
    }
  }

  /** Submits a job of one task (1 core, 100 MB) and returns the task's id. */
  async function submit(command: string, extra: Record<string, unknown> = {}): Promise<{ jobId: number; taskId: number }> {
    const res = await api("POST", "/api/jobs", { resources: { cores: 1, memoryMb: 100 }, tasks: [{ command }], ...extra });
    expect(res.status).toBe(201);
    const [task] = (await api("GET", `/api/jobs/${res.body.id}/tasks`)).body;
    return { jobId: res.body.id, taskId: task.id };
  }

  async function waitFor(taskId: number, done: (task: any) => boolean, seconds = 30): Promise<any> {
    let task;
    for (let i = 0; i < seconds * 5; i++) {
      task = (await api("GET", `/api/tasks/${taskId}`)).body;
      if (done(task)) return task;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`task ${taskId} is stuck: ${JSON.stringify(task)}`);
  }
  const finished = (t: any) => ["succeeded", "failed"].includes(t.state);
  const started = (t: any) => t.state === "running" && t.startedAt !== null;

  beforeAll(async () => {
    await docker("build", "-q", "-t", IMAGE, import.meta.dirname);
    for (const name of ["w1", "w2"]) {
      const container = await docker("run", "-d", "--rm", "-p", "127.0.0.1::22", "--add-host=host.docker.internal:host-gateway", IMAGE);
      const port = Number((await docker("port", container, "22")).split("\n")[0]!.split(":").pop());
      workers.push({ name, container, port });
    }
    head = await startHead();
    token = (await api("POST", "/api/auth/dev-login", { login: "admin" })).body.token;
  });

  afterAll(async () => {
    if (head) await stopHead(head);
    for (const w of workers) spawnSync("docker", ["rm", "-f", w.container], { stdio: "ignore" });
  });

  /** Runs a join command in a container, which has no sudo and needs none; `code` waits for the one in the link it shows. */
  function runJoin(container: string, command: string) {
    const child = spawn("docker", ["exec", container, "sh", "-c", command.replace("| sudo sh", "| sh")]);
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
    const done = new Promise<{ exit: number | null; output: string }>((r) => child.on("close", (exit) => r({ exit, output })));
    const code = () => vi.waitFor(() => output.match(/\/join\/(\S{4}-\S{4})\n/)?.[1] ?? expect.fail(`no link in: ${output}`), 20_000);
    return { code, done };
  }

  const otherKey = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${"A".repeat(43)}`;

  it("lets a machine join by the link that the join command shows, and trusts the host key it reports and no other", async () => {
    const w = workers[1]!;
    const { command } = (await api("GET", "/api/admin/join")).body;
    expect(command).toBe(`curl -fsSL ${head.url.replace("127.0.0.1", "host.docker.internal")}/join.sh | sudo sh`);
    const hostKey = (await docker("exec", w.container, "cut", "-d", " ", "-f", "1,2", "/etc/ssh/ssh_host_ed25519_key.pub")).trim();
    const trusted = () => readFileSync(join(hostKeysDir, `127.0.0.1:${w.port}`), "utf8");
    // An address with the key of another machine, as before one is installed anew. It counts although the
    // extra ssh arguments switch the check off.
    executor.trustHostKey({ host: "127.0.0.1", port: w.port }, otherKey);

    const joinOnce = async () => {
      const joining = runJoin(w.container, `${command} -s -- --name w2 --address 127.0.0.1:${w.port}`);
      const code = await joining.code();
      return { path: `/api/admin/join-requests/${code}`, done: joining.done };
    };
    const first = await joinOnce();
    const asked = (await api("GET", first.path)).body;
    const fingerprint = (await docker("exec", w.container, "ssh-keygen", "-l", "-f", "/etc/ssh/ssh_host_ed25519_key.pub")).split(" ")[1];
    expect(asked).toEqual({ name: "w2", address: `127.0.0.1:${w.port}`, fingerprint, state: "waiting", outcome: null, reason: null, registered: false, conflict: null });
    expect((await api("GET", "/api/machines")).body).toEqual([]);
    const target = { host: "127.0.0.1", port: w.port, user: "slaim", workDir: "slaim" };
    // The account is there, but the known key is another one.
    await expect(executor.probe(target)).rejects.toThrow(/Host key verification failed/);
    await expect(executor.probe(target, otherKey)).rejects.toThrow(/Host key verification failed/);

    expect((await api("POST", `${first.path}/approve`)).body).toMatchObject({ state: "joined" });
    const { exit, output } = await first.done;
    expect([exit, output]).toEqual([0, expect.stringContaining("This machine is registered as w2, and Slaim can use it.\n")]);
    expect(output).toContain(`The machine's SSH host key is ${fingerprint}\n`);
    expect(trusted()).toBe(`* ${hostKey}\n`);
    expect((await api("GET", "/api/machines")).body).toMatchObject([{ name: "w2", host: "127.0.0.1", port: w.port, sshUser: "slaim", status: "ready", error: null, os: "linux" }]);
    const { taskId } = await submit("echo joined");
    expect(await waitFor(taskId, finished)).toMatchObject({ state: "succeeded", machine: "w2" });

    // Once more, as after it was installed anew. The connection that is open says nothing about a new key.
    await expect(executor.probe(target)).resolves.toMatchObject({ os: "linux" });
    await expect(executor.probe(target, otherKey)).rejects.toThrow(/Host key verification failed/);
    const { id } = (await api("GET", "/api/machines")).body[0];
    const again = await joinOnce();
    expect((await api("GET", again.path)).body).toMatchObject({ registered: true });
    expect((await api("POST", `${again.path}/approve`)).body).toMatchObject({ state: "joined" });
    expect((await again.done).exit).toBe(0);
    expect((await api("GET", "/api/machines")).body).toMatchObject([{ id, name: "w2", status: "ready" }]);
    expect(readdirSync(hostKeysDir)).toEqual([`127.0.0.1:${w.port}`]);

    // The other tests need labels, which only a machine added by hand has.
    expect((await api("POST", "/api/admin/machines/w2/drain", {})).status).toBe(200);
    expect((await api("DELETE", "/api/admin/machines/w2")).status).toBe(200);
  });

  it("prepares machines with the join script for an admin to add by hand, probes them and marks them ready", async () => {
    const { accountCommand } = (await api("GET", "/api/admin/join")).body;
    for (const w of workers) {
      // Before joining there is no account: the probe fails and says so.
      if (w.name === "w1") {
        const early = await api("POST", "/api/admin/machines", { name: "early", host: "127.0.0.1", port: w.port });
        expect(early.body.status).toBe("unprobed");
        expect(early.body.error).toMatch(/Permission denied|failed/);
        expect((await api("DELETE", "/api/admin/machines/early")).status).toBe(200);
      }
      // Twice: it is idempotent.
      for (let i = 0; i < 2; i++) expect(await runJoin(w.container, accountCommand).done).toMatchObject({ exit: 0, output: expect.stringContaining("is ready for Slaim") });
      expect(await docker("exec", w.container, "sh", "-c", "wc -l < /home/slaim/.ssh/authorized_keys")).toBe("1");

      const added = await api("POST", "/api/admin/machines", { name: w.name, host: "127.0.0.1", port: w.port, labels: [w.name] });
      expect(added.status).toBe(201);
      expect(added.body).toMatchObject({ status: "ready", error: null, os: "linux", gpus: 0, sshUser: "slaim" });
      expect(["x86_64", "arm64"]).toContain(added.body.arch);
      expect(added.body.cores).toBeGreaterThan(0);
      expect(added.body.memoryMb).toBeGreaterThan(256);
      expect(added.body.freeDiskMb).toBeGreaterThan(0);
      // The probe measured the machine, so the scheduler may use it at once.
      expect(added.body.freeMemoryMb).toBeGreaterThan(0);
      expect(added.body.load1).toBeGreaterThanOrEqual(0);
      expect(added.body.measuredAt).toBeGreaterThan(0);
    }
  });

  it("holds an address to the host key on record at once, whatever connection is open and whoever else vouches for another", async () => {
    const w = workers[0]!;
    // Another name for w1, so that its polls are not disturbed.
    const target = { host: "localhost", port: w.port, user: "slaim", workDir: "slaim" };
    const hostKey = (await docker("exec", w.container, "cut", "-d", " ", "-f", "1,2", "/etc/ssh/ssh_host_ed25519_key.pub")).trim();
    const accepted = () => expect(executor.probe(target)).resolves.toMatchObject({ os: "linux" });
    const refused = () => expect(executor.probe(target)).rejects.toThrow(/Host key verification failed/);
    await accepted(); // no key on record; the connection stays open
    executor.trustHostKey(target, otherKey);
    await refused();
    executor.trustHostKey(target, hostKey);
    await accepted();
    executor.trustHostKey(target, otherKey);
    await refused();
    // A line that ssh skips leaves no key to accept.
    executor.trustHostKey(target, otherKey.replace("AAAAIA", "AAAAIQ"));
    await refused();

    // The machine's true key is known system-wide, but another one is on record.
    const systemWide = join(dataDir, "system_known_hosts");
    writeFileSync(systemWide, `* ${hostKey}\n`);
    const { extraArgs } = head.slaim.settings.get("ssh");
    head.slaim.settings.update("ssh", { extraArgs: [...extraArgs, "-o", `GlobalKnownHostsFile=${systemWide}`] }, "admin");
    executor.trustHostKey(target, otherKey);
    await refused();
    await expect(executor.probe(target, otherKey)).rejects.toThrow(/Host key verification failed/);

    // The admins' arguments name a socket of their own, which would be shared whatever the key.
    head.slaim.settings.update("ssh", { extraArgs: [...extraArgs, "-S", join(dataDir, "%C")] }, "admin");
    executor.trustHostKey(target, hostKey);
    await accepted();
    await expect(executor.probe(target, otherKey)).rejects.toThrow(/Host key verification failed/);
    executor.trustHostKey(target, otherKey);
    await refused();
    head.slaim.settings.update("ssh", { extraArgs }, "admin");
  });

  it("runs a job end to end: upload inputs, fetch them in the task as the instructions say, fetch outputs", async () => {
    const job = await api("POST", "/api/jobs", {
      name: "e2e",
      hold: true,
      resources: { cores: 1, memoryMb: 100 },
      tasks: [
        {
          command: `${PULL_EXAMPLE} &&
            tr a-z A-Z < in.txt > out.txt && mkdir -p deep/er && echo nested > deep/er/file &&
            echo "$GREETING from task $SLAIM_TASK_ID (index $SLAIM_TASK_INDEX) on $SLAIM_OS/$SLAIM_ARCH"`,
          env: { GREETING: "it's \"hello\"" },
        },
      ],
    });
    expect(job.body.state).toBe("held");
    const id = job.body.id;
    expect((await api("PUT", `/api/jobs/${id}/inputs/data/in.txt`, "hello slaim\n")).status).toBe(201);
    const [task] = (await api("GET", `/api/jobs/${id}/tasks`)).body;
    await new Promise((r) => setTimeout(r, 1200));
    expect((await api("GET", `/api/tasks/${task.id}`)).body.state).toBe("queued"); // held
    expect((await api("POST", `/api/jobs/${id}/start`)).status).toBe(200);

    const done = await waitFor(task.id, finished);
    expect(done).toMatchObject({ state: "succeeded", exitCode: 0, machine: "w1", attempt: 0 });
    expect((await api("GET", `/api/jobs/${id}`)).body).toMatchObject({ state: "succeeded", taskCounts: { succeeded: 1 } });

    expect((await api("GET", `/api/tasks/${task.id}/files`)).body.map((f: any) => f.path)).toEqual(["deep/er/file", "in.txt", "out.txt", "stderr", "stdout"]);
    expect((await api("GET", `/api/tasks/${task.id}/files/out.txt`)).body).toBe("HELLO SLAIM\n");
    expect((await api("GET", `/api/tasks/${task.id}/files/deep/er/file`)).body).toBe("nested\n");
    const { arch } = (await api("GET", "/api/machines")).body[0];
    expect((await api("GET", `/api/tasks/${task.id}/files/stdout`)).body).toBe(`it's "hello" from task ${task.id} (index 0) on linux/${arch}\n`);
    expect((await api("GET", `/api/tasks/${task.id}/files/nope`)).status).toBe(404);

    const archive = await fetch(`${head.url}/api/tasks/${task.id}/archive`, { headers: { authorization: `Bearer ${token}` } });
    const listing = execFileSync("tar", ["-tz"], { input: Buffer.from(await archive.arrayBuffer()), encoding: "utf8" });
    expect(listing).toContain("out.txt");
    expect(listing).not.toContain(".slaim");
  });

  it("runs the upload-and-run example of the instructions as written; a second job with the same program needs no transfer", async () => {
    const sent = vi.spyOn(executor, "putInput");
    onTestFinished(() => sent.mockRestore());
    const { arch } = (await api("GET", "/api/machines")).body[0];
    const program = '#!/bin/sh\necho "simulated with $*"\n';
    for (let i = 0; i < 2; i++) {
      const job = await api("POST", "/api/jobs", {
        name: "cache sweep",
        hold: true,
        resources: { cores: 1, memoryMb: 2000 },
        inputs: INPUTS_EXAMPLE.inputs,
        tasks: [{ command: INPUTS_EXAMPLE.command }],
      });
      expect(job.status).toBe(201);
      expect((await api("PUT", `/api/jobs/${job.body.id}/inputs/bin/sim-linux-${arch}`, program)).status).toBe(201);
      await api("POST", `/api/jobs/${job.body.id}/start`);
      const [task] = (await api("GET", `/api/jobs/${job.body.id}/tasks`)).body;
      expect(await waitFor(task.id, finished)).toMatchObject({ state: "succeeded", machine: "w1", attempt: 0 });
      expect((await api("GET", `/api/tasks/${task.id}/files/result.txt`)).body).toBe("simulated with --size 64\n");
      expect(sent).toHaveBeenCalledTimes(1);
    }
    const hash = createHash("sha256").update(program).digest("hex");
    expect(await docker("exec", workers[0]!.container, "ls", "/home/slaim/slaim/cache")).toBe(hash);
  });

  it("records the failure of a task whose environment breaks PATH, once", async () => {
    const res = await api("POST", "/api/jobs", {
      resources: { cores: 1, memoryMb: 100 },
      tasks: [{ command: "echo started; ls; exit 9", env: { PATH: "/nonexistent" } }],
    });
    const [task] = (await api("GET", `/api/jobs/${res.body.id}/tasks`)).body;
    expect(await waitFor(task.id, finished)).toMatchObject({ state: "failed", exitCode: 9, attempt: 0 });
    await new Promise((r) => setTimeout(r, 1500));
    expect((await api("GET", `/api/tasks/${task.id}`)).body).toMatchObject({ state: "failed", attempt: 0 });
    expect((await api("GET", `/api/tasks/${task.id}/files/stdout`)).body).toBe("started\n");
  });

  it("marks a task that exits non-zero as failed and keeps its output", async () => {
    const { jobId, taskId } = await submit("echo boom >&2; exit 7");
    expect(await waitFor(taskId, finished)).toMatchObject({ state: "failed", exitCode: 7, stderrTail: "boom\n", stderrHead: null, stderrBytes: 5, stdoutTail: null, stdoutBytes: 0 });
    expect((await api("GET", `/api/jobs/${jobId}`)).body.state).toBe("failed");
    expect((await api("GET", `/api/tasks/${taskId}/files/stderr`)).body).toBe("boom\n");
    await new Promise((r) => setTimeout(r, 1500));
    expect((await api("GET", `/api/tasks/${taskId}`)).body).toMatchObject({ state: "failed", attempt: 0 }); // not retried
    // Of more than 4 KB the head keeps the start and the end.
    const lines = Array.from({ length: 3000 }, (_, i) => `${i + 1}\n`).join("");
    const long = await submit("seq 3000 >&2; seq 3000; exit 7");
    expect(await waitFor(long.taskId, finished)).toMatchObject({
      state: "failed", stderrHead: lines.slice(0, 1024), stderrTail: lines.slice(-3072), stderrBytes: lines.length, stdoutTail: lines.slice(-1024), stdoutBytes: lines.length,
    });
  });

  it("measures peak memory and shows the mismatch with the declaration", async () => {
    // Holds about 300 MB against 100 MB declared.
    const { jobId, taskId } = await submit(`x=$(head -c 300000000 /dev/zero | tr '\\0' a); sleep 3; echo \${#x}`);
    const running = await waitFor(taskId, started);
    expect(running.machine).toBe("w1");
    const done = await waitFor(taskId, finished);
    expect(done.state).toBe("succeeded");
    expect(done.peakMemoryMb).toBeGreaterThan(250);
    expect(done.peakMemoryMb).toBeLessThan(2000);
    const group = (await api("GET", "/api/memory")).body.find((g: any) => g.jobId === jobId);
    expect(group).toMatchObject({ declaredMb: 100, mismatch: "over" });
    expect(group.scheduledMb).toBeNull(); // none of the group is on a machine any more
    // The poll also brought the machine's load and free memory.
    const [w1] = (await api("GET", "/api/machines")).body;
    expect(w1.load1).toBeGreaterThanOrEqual(0);
    expect(w1.freeMemoryMb).toBeGreaterThan(0);
    expect(w1.measuredAt).toBeGreaterThan(Date.now() - 10_000);
  });

  it("cancels a job and kills its processes on the worker", async () => {
    const { jobId, taskId } = await submit("sh -c 'sleep 311' & sleep 312");
    await waitFor(taskId, started);
    const sleeping = () => spawnSync("docker", ["exec", workers[0]!.container, "pgrep", "-f", "^sleep 31[12]$"], { encoding: "utf8" }).stdout.trim();
    expect(sleeping().split("\n")).toHaveLength(2);
    // Explicitly on w1, while the first job's task is being killed there.
    const other = await submit("sleep 2; echo untouched", { hold: true });
    pinned.set(other.jobId, "w1");
    expect((await api("POST", `/api/jobs/${other.jobId}/start`)).status).toBe(200);

    expect((await api("POST", `/api/jobs/${jobId}/cancel`)).body.state).toBe("cancelled");
    for (let i = 0; i < 50 && sleeping() !== ""; i++) await new Promise((r) => setTimeout(r, 100));
    expect(sleeping()).toBe("");
    expect((await api("GET", `/api/tasks/${taskId}`)).body.state).toBe("cancelled");
    // Another task on the same machine is not hit.
    expect(await waitFor(other.taskId, finished)).toMatchObject({ state: "succeeded", machine: "w1" });
    // No wrapper lingers: the cancelled task's wrapper left once its process group was empty.
    const wrappers = () => spawnSync("docker", ["exec", workers[0]!.container, "pgrep", "-f", "wrapper.sh"], { encoding: "utf8" }).stdout.trim();
    for (let i = 0; i < 50 && wrappers() !== ""; i++) await new Promise((r) => setTimeout(r, 100));
    expect(wrappers()).toBe("");
  });

  it("cancels single tasks of an open job: only their processes stop, and the job goes on", async () => {
    const pgrep = (pattern: string) => spawnSync("docker", ["exec", workers[0]!.container, "pgrep", "-f", pattern], { encoding: "utf8" }).stdout.trim();
    // The third task asks for a machine's every core, so it waits in w1's queue while the others run.
    const { cores } = (await api("GET", "/api/machines")).body.find((m: any) => m.name === "w1");
    const { body: job } = await api("POST", "/api/jobs", {
      open: true,
      constraints: { labels: ["w1"] },
      resources: { cores: 1, memoryMb: 100 },
      tasks: [
        { command: "echo begun; sh -c 'sleep 321' & sleep 322" },
        { command: "sleep 323 & while [ ! -e go ]; do sleep 0.1; done; kill $!; echo kept > out.txt" },
        { command: "echo never; sleep 324", resources: { cores } },
      ],
    });
    const [first, second, queued] = (await api("GET", `/api/jobs/${job.id}/tasks`)).body.map((t: any) => t.id);
    await waitFor(first, started);
    await waitFor(second, started);
    for (let i = 0; i < 50 && pgrep("^sleep 32[123]$").split("\n").length < 3; i++) await new Promise((r) => setTimeout(r, 100));
    expect(pgrep("^sleep 32[123]$").split("\n")).toHaveLength(3);

    expect((await api("POST", `/api/tasks/${queued}/cancel`)).body).toMatchObject({ state: "cancelled", machine: null });
    expect((await api("POST", `/api/tasks/${first}/cancel`)).body).toMatchObject({ state: "cancelled", machine: "w1" });
    expect((await api("POST", `/api/tasks/${first}/cancel`)).status).toBe(200);
    for (let i = 0; i < 50 && pgrep("^sleep 32[12]$") !== ""; i++) await new Promise((r) => setTimeout(r, 100));
    expect(pgrep("^sleep 32[12]$")).toBe("");
    expect(pgrep("^sleep 323$")).not.toBe(""); // the other task runs on
    expect((await api("GET", `/api/tasks/${first}/files/stdout`)).body).toBe("begun\n");

    await docker("exec", workers[0]!.container, "sh", "-c", `touch /home/slaim/slaim/${runDir(store.getJob(job.id)!, store.getTask(second)!)}/go`);
    expect(await waitFor(second, finished)).toMatchObject({ state: "succeeded", attempt: 0 });
    expect((await api("GET", `/api/tasks/${second}/files/out.txt`)).body).toBe("kept\n");
    expect((await api("GET", `/api/jobs/${job.id}`)).body).toMatchObject({ state: "idle", taskCounts: { succeeded: 1, cancelled: 2 } });

    expect((await api("POST", `/api/jobs/${job.id}/tasks`, { batchId: "more", tasks: [{ command: "echo again" }] })).status).toBe(201);
    const [added] = (await api("GET", `/api/jobs/${job.id}/tasks?offset=3`)).body;
    expect(await waitFor(added.id, finished)).toMatchObject({ state: "succeeded" });
    expect((await api("GET", `/api/tasks/${queued}`)).body).toMatchObject({ state: "cancelled", machine: null, startedAt: null });
    expect((await api("POST", `/api/jobs/${job.id}/close`)).body).toMatchObject({ state: "succeeded", taskCounts: { succeeded: 2, cancelled: 2 } });
  });

  it("survives a head restart: the task keeps running and is picked up again", async () => {
    const { taskId } = await submit("sleep 4; echo done > result");
    await waitFor(taskId, started);
    await stopHead(head);
    await new Promise((r) => setTimeout(r, 500));
    head = await startHead(); // same database, new process state
    const after = (await api("GET", `/api/tasks/${taskId}`)).body;
    expect(after.state).toBe("running");
    const done = await waitFor(taskId, finished);
    expect(done).toMatchObject({ state: "succeeded", attempt: 0 });
    expect((await api("GET", `/api/tasks/${taskId}/files/result`)).body).toBe("done\n");
    // A task that ended while the head was away is recorded too.
    const quick = await submit("sleep 1; exit 5");
    await waitFor(quick.taskId, started);
    await stopHead(head);
    await new Promise((r) => setTimeout(r, 2000));
    head = await startHead();
    expect(await waitFor(quick.taskId, finished)).toMatchObject({ state: "failed", exitCode: 5, attempt: 0 });
  });

  it("gives up a worker whose connection goes silent, without holding up the others", async () => {
    const stuck = await submit("sleep 2; echo made it");
    expect((await waitFor(stuck.taskId, started)).machine).toBe("w1");
    await docker("pause", workers[0]!.container); // the connection stays open, but nothing answers
    const pausedAt = Date.now();
    try {
      const status = async () => (await api("GET", "/api/machines")).body.find((m: any) => m.name === "w1").status;
      // The other worker's tasks are followed as if nothing had happened.
      // Two in a row: the first may end within the round of polls that is under way.
      for (let i = 0; i < 2; i++) {
        const other = await submit("echo here", { constraints: { labels: ["w2"] } });
        expect(await waitFor(other.taskId, finished, 5)).toMatchObject({ state: "succeeded", machine: "w2" });
      }
      expect(await status()).toBe("ready"); // not given up yet
      expect(await waitFor(stuck.taskId, finished, 60)).toMatchObject({ state: "succeeded", machine: "w2", attempt: 1 });
      expect(await status()).toBe("unreachable");
      // Two failed polls: 15 s of silence, then 10 s for a new connection. A command may take 60 s.
      expect(Date.now() - pausedAt).toBeLessThan(45_000);
    } finally {
      await docker("unpause", workers[0]!.container);
    }
    for (let i = 0; i < 150; i++) {
      if ((await api("GET", "/api/machines")).body.every((m: any) => m.status === "ready")) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error("w1 did not come back");
  });

  it("starts a task only once the policy agent puts it in a machine's queue, and there", async () => {
    const jobId = (await api("GET", "/api/jobs?limit=1")).body[0].id + 1;
    let decide!: () => void;
    const thinking = new Promise<void>((r) => (decide = r));
    let decided = false;
    const agent = new MockLanguageModelV4({
      doGenerate: async ({ prompt }) => {
        if (prompt.at(-1)!.role === "tool") return say("On w2.");
        if (decided) return say("Nothing to do.");
        await thinking;
        decided = true;
        return call(["enqueue", { entries: [{ machine: "w2", jobId, count: 1 }], reason: "only there" }]);
      },
    });
    const turn = (to: LanguageModel) => ((model = to), head.slaim.policy.settingsChanged());
    turn(agent);
    try {
      const { taskId } = await submit("echo here"); // w1 is free, and first by name
      await new Promise((r) => setTimeout(r, 1500)); // some polls
      expect((await api("GET", `/api/jobs/${jobId}`)).body).toMatchObject({ state: "queued", taskCounts: { queued: 1 } });
      decide();
      expect(await waitFor(taskId, finished)).toMatchObject({ state: "succeeded", machine: "w2" });
      const changes = (await api("GET", `/api/agent/runs?job=${jobId}`)).body.flatMap((r: any) => r.changes);
      expect(changes).toContainEqual(expect.objectContaining({ action: "enqueue", detail: { machine: "w2", jobId, tasks: 1 }, reason: "only there" }));
    } finally {
      turn(placer);
    }
  });

  it("honours constraints and requeues the tasks of a worker that disappears", async () => {
    const pinned = await submit("echo here", { constraints: { labels: ["w2"] } });
    expect(await waitFor(pinned.taskId, finished)).toMatchObject({ state: "succeeded", machine: "w2" });

    const { taskId } = await submit("sleep 3; echo made it");
    expect((await waitFor(taskId, started)).machine).toBe("w1");
    await docker("kill", workers[0]!.container);
    const done = await waitFor(taskId, finished, 60);
    expect(done).toMatchObject({ state: "succeeded", machine: "w2", attempt: 1 });
    expect((await api("GET", `/api/tasks/${taskId}/files/stdout`)).body).toBe("made it\n");
    const [w1] = (await api("GET", "/api/machines")).body;
    expect(w1).toMatchObject({ name: "w1", status: "unreachable" });
  });
});
