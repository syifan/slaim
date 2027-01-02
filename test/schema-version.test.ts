import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { OLDEST_SCHEMA_VERSION, SCHEMA_VERSION, SchemaVersionError, Store } from "../src/db.ts";
import { FakeExecutor } from "../src/executor/fake.ts";
import { snapshot } from "../src/policy/tools.ts";
import { dir, tempDir, testCluster } from "./helpers.ts";

const versionOf = (path: string) => {
  const db = new DatabaseSync(path, { readOnly: true });
  const { user_version } = db.prepare("PRAGMA user_version").get() as { user_version: number };
  db.close();
  return user_version;
};
/** The schema of an earlier version, as that commit wrote it. */
const schemaOf = (commit: string) => readFileSync(new URL(`fixtures/schema-${commit}.sql`, import.meta.url), "utf8");
const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

describe("the database's schema version", () => {
  it("is written into a new database, also one whose file is there but empty, which opens again", () => {
    const path = join(tempDir(), "slaim.db");
    const empty = join(tempDir(), "slaim.db");
    writeFileSync(empty, "");
    for (const p of [path, empty]) {
      const store = new Store(p);
      store.upsertUser("alice", false);
      store.close();
      expect(versionOf(p)).toBe(SCHEMA_VERSION);
      const again = new Store(p);
      expect(again.getUser("alice")).toBeTruthy();
      again.close();
    }
  });

  it("assigns a persistent registration to earlier cluster settings and keeps it across restarts", () => {
    const path = join(tempDir(), "slaim.db");
    new Store(path).close();
    const legacy = new DatabaseSync(path);
    const settings = { host: "login", port: null, workDir: "slaim", transfer: null, jumpHost: null, transferLimit: 2 };
    legacy.prepare("INSERT INTO slurm_clusters (name, settings) VALUES (?, ?)").run("site", JSON.stringify(settings));
    legacy.close();
    const store = new Store(path);
    const site = store.getCluster("site")!;
    expect(site).toEqual({ ...settings, name: "site", registration: expect.any(String) });
    store.close();
    const again = new Store(path);
    expect(again.getCluster("site")).toEqual(site);
    again.close();
  });

  it("stays the same for a table that came later: a database without it gets it, and keeps what it has", () => {
    const path = join(tempDir(), "slaim.db");
    const store = new Store(path);
    store.addMachine({ name: "m1", host: "m1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    const use = { usedCores: 2, scheduledMemoryMb: 500, load1: 1.5, memoryInUseMb: 800, partition: null };
    store.sampleUsage([{ id: 1, ...use }], 1000);
    store.close();
    const old = new DatabaseSync(path);
    for (const table of ["machine_samples", "source_runs", "source_jobs", "sources"]) old.exec(`DROP TABLE ${table}`);
    old.close();

    const again = new Store(path);
    expect(again.listMachines().map((m) => m.name)).toEqual(["m1"]);
    expect(again.usageHistory(0)).toHaveLength(1);
    expect(again.machineHistory(0)).toEqual({ at: [], machines: {} });
    again.sampleUsage([{ id: 1, ...use }], 1_000_000);
    expect(again.machineHistory(0).machines.m1).toEqual({ usedCores: [2], scheduledMemoryMb: [500], load1: [1.5], memoryInUseMb: [800] });
    again.upsertUser("alice", false);
    const id = again.addSource({ user: "alice", name: "Pool", url: "https://example.com", token: "pool-token" });
    expect(again.listSources()).toMatchObject([{ id, name: "Pool" }]);
    expect(again.openSourceRuns(id)).toEqual([]);
    again.close();
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
  });

  /** The schemas of versions from before they were counted, as those versions wrote them. */
  it.each(["5adc459", "725e750"])("refuses a database of %s and leaves it as it is", (commit) => {
    const path = join(tempDir(), "slaim.db");
    const old = new DatabaseSync(path);
    old.exec("PRAGMA journal_mode = WAL");
    old.exec(schemaOf(commit));
    // Still open, as after a crash: the tables are only in the write-ahead log, which opening it for writing would move.
    const before = [digest(path), digest(`${path}-wal`)];
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(() => new Store(path)).toThrow(/slaim\.db was made by another version.*Start Slaim with a new data directory/);
    expect([digest(path), digest(`${path}-wal`)]).toEqual(before);
    old.close();

    const closed = digest(path);
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(digest(path)).toBe(closed);
  });

  it.each([SCHEMA_VERSION + 1, OLDEST_SCHEMA_VERSION - 1])("refuses a database of version %i", (version) => {
    const path = join(tempDir(), "slaim.db");
    new Store(path).close();
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(versionOf(path)).toBe(version);
  });

  describe("of version 14", () => {
    const batch = {
      partition: "batch", jumpHost: null, setup: "module load slurm", sbatchArgs: null,
      size: { nodes: 4, freeCores: 40, hourStartsAt: 5000, longestStartsAt: null, largestNodes: [{ cores: 32, memoryMb: 128_000 }], maxMinutes: 1440 },
    };
    const fresh = { partition: "long", jumpHost: null, setup: null, sbatchArgs: null, size: null };
    /**
     * A database as version 14 left it: two machines and a third that was removed, a partition and one that was never
     * probed, an open job with a finished, a running, a pending and a queued task, one that waits in Slurm and one that has run there after
     * its time was up once, a run of the agent, a sample of the machines' use, and these rows of `params`.
     */
    const version14 = (params: Record<string, unknown> = {}) => {
      const path = join(tempDir(), "slaim.db");
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(schemaOf("101a2c6"));
      db.exec(`
        INSERT INTO users (login, isAdmin, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO machines (name, host, sshUser, workDir, status, cores, memoryMb, createdAt) VALUES
          ('m1', 'm1', 'slaim', 'slaim', 'ready', 8, 16000, 1), ('gone', 'gone', 'slaim', 'slaim', 'ready', 8, 16000, 1), ('m3', 'm3', 'runner', 'work', 'ready', 4, 8000, 1);
        INSERT INTO machines (name, host, slurm, workDir, capCores, status, os, arch, cores, memoryMb, gpus, createdAt) VALUES
          ('cluster', 'login', '${JSON.stringify(batch)}', 'slaim', 8, 'ready', 'linux', 'x86_64', 128, 512000, 0, 2400), ('fresh', 'login', '${JSON.stringify(fresh)}', 'slaim', 8, 'unprobed', NULL, NULL, NULL, NULL, NULL, 1);
        INSERT INTO slurm_accounts (user, address, username) VALUES ('alice', 'login:22', 'ada');
        INSERT INTO slurm_access (user, machineId, checkedAt) VALUES ('alice', 4, 1);
        INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', 'soon, please', 1);
        INSERT INTO jobs (user, name, sessionId, token, acceptsTasks, defaultResources, defaultEstimateMinutes, defaultInputs, waitingSince, createdAt)
          VALUES ('alice', 'sweep', 1, 't', 1, '{"cores":1,"memoryMb":100}', 5, '{"sim":"bin/sim"}', 1, 1);
        INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, estimateMinutes, fingerprint, commandKey, state, machine, queuePos, enqueuedAt, peakMemoryMb, placedAt, startedAt, finishedAt, bookedMemoryMb) VALUES
          (1, 0, './sim 0', 2, 100, 0, 0, 2.5, './sim _', 'a', 'succeeded', 'm1', NULL, 500, 90, 1000, 1000, 61000, 150),
          (1, 1, './sim 1', 1, 200, 0, 0, NULL, './sim _', 'b', 'running', 'm1', NULL, 500, 70, 2000, 2000, NULL, 250),
          (1, 2, './sim 2', 1, 300, 0, 0, NULL, './sim _', 'c', 'pending', 'm1', 1, 600, NULL, NULL, NULL, NULL, 350),
          (1, 3, './sim 3', 1, 400, 0, 0, NULL, './sim _', 'd', 'queued', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL),
          (1, 4, './sim 4', 3, 500, 0, 0, NULL, './sim _', 'e', 'running', 'cluster', 1, 700, NULL, 3000, NULL, NULL, 550),
          (1, 5, './sim 5', 2, 500, 0, 0, NULL, './sim _', 'f', 'succeeded', 'cluster', NULL, 700, 90, 3000, 63000, 64000, 550);
        UPDATE tasks SET attempt = 1, node = 'n7' WHERE id = 6;
        INSERT INTO task_events (taskId, jobId, attempt, at, state, reason, machine, bookedMemoryMb, askedMinutes, expectedWaitMs, waitedMs) VALUES
          (2, 1, 0, 2000, 'running', 'started', 'm1', 250, NULL, NULL, NULL), (5, 1, 0, 3000, 'running', 'handed_to_slurm', 'cluster', 550, 1440, NULL, NULL),
          (6, 1, 0, 2500, 'running', 'handed_to_slurm', 'cluster', 550, 60, 0, NULL), (6, 1, 0, 2600, 'queued', 'time_limit', 'cluster', 550, NULL, NULL, NULL),
          (6, 1, 1, 3000, 'running', 'handed_to_slurm', 'cluster', 550, 1440, 7000, NULL), (6, 1, 1, 63000, 'running', 'started', 'cluster', 550, 1440, 7000, 60000);
        INSERT INTO agent_runs (startedAt, finishedAt, attempt, provider, model, instructions, prompt, summary) VALUES (1, 3, 1, 'openai', 'some-model', 'i', 'p', 'Done.');
        INSERT INTO agent_steps (runId, step, at, text, toolCalls, inputTokens, outputTokens) VALUES (1, 1, 2, 'Done.', '[]', 100, 10);
        INSERT INTO usage_samples (at, running, waiting) VALUES (5000, 1, 2);
        INSERT INTO machine_samples (at, machineId, usedCores, scheduledMemoryMb, load1, memoryInUseMb) VALUES (5000, 1, 1, 250, 0.5, 900), (5000, 3, 0, 0, 0, 100);
        INSERT INTO machine_samples (at, machineId, usedCores, scheduledMemoryMb, waitingCores, takenCores) VALUES (5000, 4, 3, 550, 3, 88);
        DELETE FROM machines WHERE name = 'gone';
        PRAGMA user_version = 14;
      `);
      const insert = db.prepare("INSERT INTO params (key, value) VALUES (?, ?)");
      for (const [key, value] of Object.entries(params)) insert.run(key, JSON.stringify(value));
      return { path, db };
    };

    it("leaves conflicting registrations ungrouped without changing the accounts or attempts", () => {
      const { path, db } = version14();
      db.exec("UPDATE machines SET workDir = 'different' WHERE name = 'fresh'");
      db.close();
      for (let restart = 0; restart < 2; restart++) {
        const store = new Store(path);
        expect(store.clusters()).toEqual([]);
        const registrations = store.partitionsAt("login:22");
        expect(registrations.map((m) => [m.id, m.cluster, m.workDir])).toEqual([[4, undefined, "slaim"], [5, undefined, "different"]]);
        expect(store.slurmAccess(registrations[0]!)).toMatchObject([{ username: "ada", checkedAt: 1 }]);
        expect(store.getTask(5)).toMatchObject({ state: "running", machine: "cluster", runTag: null });
        store.close();
      }
    });

    it("is converted where it is, and keeps all that it holds", () => {
      const others = {
        ssh: { user: "runner", workDir: "w", extraArgs: ["-v"] },
        monitor: { pollIntervalSeconds: 30, unreachableAfterPolls: 3, longWaitMinutes: 60, reprobeMinutes: 5 },
        scheduler: { maxLoadFactor: 1.5 },
        globalNote: "alice goes first",
        agent: { maxSteps: 7, wakeMinutes: 15 },
        agentModels: { lastId: 2, models: [{ id: 2, provider: "chatgpt", account: "client-1" }] },
        chatgpt: { hostId: "urn:uuid:1", accounts: [{ id: "client-1", subject: "user-ada", email: "ada@example.com" }] },
      };
      const { path, db } = version14(others);
      db.close();
      const store = new Store(path);
      for (const [key, value] of Object.entries(others)) expect(store.getParam(key), key).toEqual(value);
      expect(store.getUser("alice")).toMatchObject({ isAdmin: true });
      expect(store.listMachines()).toMatchObject([
        { id: 4, name: "cluster", sshUser: null, capCores: 8, status: "ready", cores: 128, memoryMb: 512_000 },
        { id: 5, name: "fresh", sshUser: null, slurm: fresh, status: "unprobed" },
        { id: 1, name: "m1", sshUser: "slaim", workDir: "slaim", slurm: null, status: "ready", cores: 8, memoryMb: 16000 },
        { id: 3, name: "m3", sshUser: "runner", workDir: "work", slurm: null, status: "ready", cores: 4, memoryMb: 8000 },
      ]);
      expect(store.getMachine("cluster")!.slurm).toEqual(batch);
      expect(store.clusters()).toEqual([{ registration: expect.any(String), name: "login:22", host: "login", port: null, jumpHost: null, workDir: "slaim", transfer: null, transferLimit: 3 }]);
      expect(store.partitionsAt("login:22").map((m) => m.cluster)).toEqual(["login:22", "login:22"]);
      expect(store.hasSlurmAccess({ id: 4 }, "alice")).toBe(true);
      // What refers to machines still does.
      const { at, machines } = store.machineHistory(0);
      expect(at).toEqual([5000]);
      expect(machines).toEqual({
        m1: { usedCores: [1], scheduledMemoryMb: [250], load1: [0.5], memoryInUseMb: [900] },
        m3: { usedCores: [0], scheduledMemoryMb: [0], load1: [0], memoryInUseMb: [100] },
        cluster: { usedCores: [3], scheduledMemoryMb: [550], load1: [null], memoryInUseMb: [null], partition: { waitingCores: [3], takenCores: [88] } },
      });
      expect(store.getJobSummary(1)).toMatchObject({
        name: "sweep", intent: "soon, please", defaultResources: { cores: 1, memoryMb: 100 }, defaultEstimateMinutes: 5,
        defaultInputs: { sim: "bin/sim" }, taskCounts: { succeeded: 2, running: 2, pending: 1, queued: 1 }, waitingInSlurm: 1,
      });
      const tasks = store.listTasks({ jobId: 1, limit: 10 });
      expect(tasks).toMatchObject([
        { command: "./sim 0", state: "succeeded", peakMemoryMb: 90, finishedAt: 61000, estimateMinutes: 2.5, bookedMemoryMb: 150, inputs: {}, node: null },
        { command: "./sim 1", state: "running", peakMemoryMb: 70, startedAt: 2000, bookedMemoryMb: 250, waitsInSlurm: false, node: null },
        { command: "./sim 2", state: "pending", enqueuedAt: 600, bookedMemoryMb: 350, inputs: {} },
        { command: "./sim 3", state: "queued", bookedMemoryMb: null, inputs: {} },
        { command: "./sim 4", state: "running", placedAt: 3000, startedAt: null, bookedMemoryMb: 550, waitsInSlurm: true, node: null, slurmReason: null, slurmStartsAt: null },
        { command: "./sim 5", state: "succeeded", node: "n7" },
      ]);
      // The agent decided for none of them how long Slurm is asked to let it run.
      expect(tasks.map((t) => t.askMinutes)).toEqual(Array(6).fill(null));
      expect(store.taskHistory(2)).toMatchObject([{ state: "running", reason: "started", bookedMemoryMb: 250, waitedMs: null, askedMinutes: null }]);
      expect(store.taskHistory(6).map((e) => [e.reason, e.askedMinutes, e.waitedMs])).toEqual([["handed_to_slurm", 60, null], ["time_limit", null, null], ["handed_to_slurm", 1440, null], ["started", 1440, 60000]]);
      expect(store.slurmStarts("cluster", 0, 10)).toEqual([{ at: 63000, jobId: 1, tasks: 1, cores: 2, askedMinutes: 1440, expectedWaitMs: 7000, waitedMs: 60000 }]);
      // What ran out of time before counts too.
      expect(snapshot(store, (x) => x).activeJobs).toMatchObject([{ id: 1, ranOutOfTime: 1 }]);
      store.deleteMachine("m3");
      expect(Object.keys(store.machineHistory(0).machines).sort()).toEqual(["cluster", "m1"]);
      const notKnown = { cachedInputTokens: null, cacheWriteTokens: null, costUsd: null };
      expect(store.getAgentRun(1)).toMatchObject({ summary: "Done.", inputTokens: 100, outputTokens: 10, ...notKnown, steps: [{ text: "Done.", inputTokens: 100, outputTokens: 10, ...notKnown }] });
      store.close();
      expect(versionOf(path)).toBe(SCHEMA_VERSION);
      new Store(path).close(); // and is not converted again
    });

    it("has the same tables, columns and indexes afterwards as a new one", () => {
      const { path, db } = version14();
      db.close();
      const fresh = join(tempDir(), "slaim.db");
      for (const p of [path, fresh]) new Store(p).close();
      const shape = (p: string) => {
        const db = new DatabaseSync(p, { readOnly: true });
        const columns = db.prepare(`SELECT m.name AS tableName, c.name, c.type, c."notnull", c.dflt_value, c.pk
          FROM sqlite_master m, pragma_table_info(m.name) c WHERE m.type = 'table' ORDER BY 1, 2`).all();
        const indexes = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' ORDER BY name").all();
        db.close();
        return { columns, indexes };
      };
      expect(shape(path)).toEqual(shape(fresh));
    });

    it("is converted whole or not at all", () => {
      const { path, db } = version14();
      // In the way of an index that is made after the conversion's own step.
      db.exec("CREATE TABLE task_events_time_limit (x)");
      db.close();
      expect(() => new Store(path)).toThrow(/already a table named task_events_time_limit/);
      expect(versionOf(path)).toBe(14);
      const after = new DatabaseSync(path, { readOnly: true });
      // Nothing of the step before it stays.
      expect(after.prepare("SELECT count(*) AS n FROM pragma_table_info('tasks') WHERE name = 'askMinutes'").get()).toEqual({ n: 0 });
      after.close();
    });

    it("is converted with what is still in its write-ahead log, as after a crash", () => {
      const { path, db } = version14();
      const store = new Store(path);
      expect(store.countTasks({})).toBe(6);
      store.close();
      db.close();
    });
  });

  /** Version 20: a job had one briefing, on all of its waiting tasks. */
  it("of version 20 is converted, and each task has the briefing that its job had", () => {
    const path = join(tempDir(), "slaim.db");
    const db = new DatabaseSync(path);
    db.exec(schemaOf("b54ac67"));
    db.exec(`
      INSERT INTO users (login, createdAt) VALUES ('alice', 1);
      INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1), ('alice', 2, 1), ('alice', 3, 1);
      INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', '', 1), (2, 'alice', '', 1), (3, 'alice', '', 1);
      INSERT INTO jobs (user, sessionId, token, defaultResources, waitingSince, createdAt) VALUES ('alice', 1, 't', '{}', 1, 1), ('alice', 2, 't', '{}', 1, 1), ('alice', 3, 't', '{}', 1, 1);
      INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, fingerprint, commandKey, state, attempt) VALUES
        (1, 0, './x 0', 1, 100, 0, 0, './x _', 'a', 'queued', 0), (1, 1, './x 1', 1, 100, 0, 0, './x _', 'b', 'queued', 1), (1, 2, './x 2', 1, 100, 0, 0, './x _', 'c', 'queued', 0),
        (2, 0, './x 0', 1, 100, 0, 0, './x _', 'd', 'queued', 0), (3, 0, './x 0', 1, 100, 0, 0, './x _', 'e', 'queued', 0);
      INSERT INTO agent_runs (attempt, startedAt, provider, model, instructions, prompt, briefs) VALUES (1, 5, 'p', 'm', '', '', 2), (1, 7, 'p', 'm', '', '', 1);
      INSERT INTO briefings VALUES (1, 2, 7, 'SELECT 1', '[{"kind":"a","text":"ran out of time"}]'), (2, 1, 5, 'SELECT 2', '[]');
      INSERT INTO task_briefings VALUES (1, 0, 'a', 70, 'kind'), (2, 0, 'a', 80, 'kind'), (4, 0, 'b', NULL, 'nothing');
      PRAGMA user_version = 20;
    `);
    db.close();
    const store = new Store(path);
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(store.briefings(1)).toEqual([{ id: 2, runId: 2, at: 7, estimate: "SELECT 1", notes: [{ kind: "a", text: "ran out of time" }], indices: [0] }]);
    expect(store.briefings(2)).toMatchObject([{ id: 1, runId: 1, indices: [0] }]);
    // One came back since, one came since, and of the third job nothing was written.
    expect(store.tasksForAgent()).toEqual(new Map([[1, [0]], [2, [0]]]));
    expect([1, 2, 3].map((id) => store.tasksToBrief(id, [], 100))).toEqual([[1, 2], [], [0]]);
    store.close();
  });

  /** Version 18: the policy agent could not say that somebody has to act on a message. */
  it("of version 18 is converted, and no message that is there needs anybody", () => {
    const path = join(tempDir(), "slaim.db");
    const db = new DatabaseSync(path);
    db.exec(schemaOf("f78dd20"));
    db.exec(`
      INSERT INTO users (login, createdAt) VALUES ('alice', 1);
      INSERT INTO sessions (user, openingId, status, createdAt) VALUES ('alice', 1, 'open', 1);
      INSERT INTO messages (sessionId, author, text, question, at) VALUES (1, 'alice', 'keep off m1', 0, 1), (1, NULL, 'Until when?', 1, 2);
      PRAGMA user_version = 18;
    `);
    db.close();
    const store = new Store(path);
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    expect(store.listMessages({ session: 1, limit: 10 })).toMatchObject([{ id: 1, question: false, needsAction: false }, { id: 2, question: true, needsAction: false }]);
    store.setWebhook({ user: "alice", url: "https://example.com/", secret: "whsec_x" });
    expect(store.toTell("webhook")).toEqual([]);
    expect(store.addMessage(1, { text: "m1 is down", needsAction: true })).toMatchObject({ id: 3, needsAction: true });
    expect(store.notices("webhook", "alice")).toMatchObject([{ messageId: 3 }]);
    store.close();
  });

  /** Version 17, of v0.1.3 and v0.1.4: of a failed task only 500 bytes of stderr were kept, and only the same line made a group. */
  it("of version 17 is converted, and an error that shows before and after is one group", async () => {
    const dataDir = tempDir();
    const path = join(dataDir, "slaim.db");
    const db = new DatabaseSync(path);
    db.exec(schemaOf("b19a0a4"));
    db.exec(`
      INSERT INTO users (login, createdAt) VALUES ('alice', 1);
      INSERT INTO machines (name, host, sshUser, workDir, status, cores, memoryMb, gpus, createdAt) VALUES ('m1', 'm1', 'slaim', 'slaim', 'ready', 8, 16000, 0, 1);
      INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1);
      INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', '', 1);
      INSERT INTO jobs (user, sessionId, token, defaultResources, waitingSince, createdAt) VALUES ('alice', 1, 't', '{}', 1, 1);
      INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, fingerprint, commandKey, state, machine, attempt, runTag, exitCode, startedAt, finishedAt, stderrTail, errorLine, failureKey) VALUES
        (1, 0, './x 0', 1, 100, 0, 0, './x _', 'a', 'failed', 'm1', 0, 'aa', 1, 2, 3, 'step 4 failed', 'step 4 failed', 'old-1'),
        (1, 1, './x 1', 1, 100, 0, 0, './x _', 'b', 'failed', 'm1', 0, 'bb', 1, 2, 4, 'step 5 failed', 'step 5 failed', 'old-2'),
        (1, 2, './x 2', 1, 100, 0, 0, './x _', 'c', 'failed', 'm1', 0, 'cc', 2, 2, 5, NULL, NULL, 'old-3'),
        (1, 3, './x 3', 1, 100, 0, 0, './x _', 'd', 'failed', NULL, 0, NULL, NULL, NULL, 6, NULL, 'no input file in/3.txt was uploaded for the job', 'old-4'),
        (1, 4, './x 4', 1, 100, 0, 0, './x _', 'e', 'succeeded', 'm1', 0, 'ee', 0, 2, 7, 'a warning', 'a warning', NULL),
        (1, 5, './x 5', 1, 100, 0, 0, './x _', 'f', 'running', 'm1', 0, 'ff', NULL, 2, NULL, NULL, NULL, NULL);
      PRAGMA user_version = 17;
    `);
    db.close();
    const store = new Store(path);
    expect(versionOf(path)).toBe(SCHEMA_VERSION);
    store.finishTask(6, 1, { stderrTail: "starting\nstep 6 failed\n", stderrBytes: 23, stdoutTail: "6\n", stdoutBytes: 2 });
    expect(store.jobProgress(1)!.failureGroups).toMatchObject([
      { exitCode: 1, errorLine: "step 6 failed", tasks: 3 }, { exitCode: null, errorLine: "no input file in/3.txt was uploaded for the job", tasks: 1 }, { exitCode: 2, errorLine: null, tasks: 1 },
    ]);
    const unknown = { stderrHead: null, stderrBytes: null, stdoutTail: null, stdoutBytes: null };
    expect(store.getTask(1)).toMatchObject({ stderrTail: "step 4 failed", errorLine: "step 4 failed", ...unknown });
    expect(store.getTask(5)).toMatchObject({ stderrTail: "a warning", failureKey: null, ...unknown });
    store.close();
    const keys = () => {
      const again = new Store(path);
      const keys = [1, 2, 3, 4, 5, 6].map((id) => again.getTask(id)!.failureKey);
      again.close();
      return keys;
    };
    expect(keys()).toEqual([expect.stringMatching(/^[\w-]{16}$/), keys()[0], expect.any(String), expect.any(String), null, keys()[0]]);
  });

  /** Version 15, of v0.1.0: the directory of an attempt was named only by the task and the attempt. */
  it("of version 15 is converted, and what is on the machines is found where it is", async () => {
    const dataDir = tempDir();
    const db = new DatabaseSync(join(dataDir, "slaim.db"));
    db.exec(schemaOf("77cfddf"));
    // Tasks: one succeeded, one runs, one was lost and waits in m1's queue again, and one was taken back from Slurm.
    db.exec(`
      INSERT INTO users (login, createdAt) VALUES ('alice', 1);
      INSERT INTO machines (name, host, sshUser, workDir, status, cores, memoryMb, gpus, createdAt) VALUES ('m1', 'm1', 'slaim', 'slaim', 'ready', 8, 16000, 0, 1);
      INSERT INTO machines (name, host, slurm, workDir, createdAt) VALUES ('cluster', 'login', '{"partition":"batch","jumpHost":null,"setup":null,"sbatchArgs":null,"size":null}', 'slaim', 1);
      INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1);
      INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', '', 1);
      INSERT INTO jobs (user, sessionId, token, defaultResources, waitingSince, createdAt) VALUES ('alice', 1, 't', '{}', 1, 1);
      INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, fingerprint, commandKey, state, machine, queuePos, enqueuedAt, attempt, exitCode, placedAt, startedAt, finishedAt, bookedMemoryMb) VALUES
        (1, 0, './x 0', 1, 100, 0, 0, './x _', 'a', 'succeeded', 'm1', NULL, 1, 1, 0, 2, 2, 3, 100),
        (1, 1, './x 1', 1, 100, 0, 0, './x _', 'b', 'running', 'm1', NULL, 1, 0, NULL, 2, 2, NULL, 100),
        (1, 2, './x 2', 1, 100, 0, 0, './x _', 'c', 'pending', 'm1', 1, 1, 1, NULL, NULL, NULL, NULL, 100),
        (1, 3, './x 3', 1, 100, 0, 0, './x _', 'd', 'queued', NULL, NULL, NULL, 1, NULL, NULL, NULL, NULL, NULL);
      INSERT INTO pending_kills VALUES ('m1', 'users/alice/jobs/1/3-0'), ('cluster', 'users/alice/jobs/1/4-0');
      PRAGMA user_version = 15;
    `);
    db.close();
    const executor = new FakeExecutor();
    const old = (attempt: string) => `users/alice/jobs/1/${attempt}`;
    const { tasks, killed } = executor.addWorker("m1");
    for (const attempt of ["1-1", "2-0", "3-0"]) {
      tasks.set(old(attempt), { spec: { runDir: old(attempt), command: "", env: {} }, status: { state: "running", peakMemoryMb: null, memoryMb: null }, files: new Map([["result", `of ${attempt}`]]) });
    }

    const c = testCluster({ dataDir, executor });
    expect(versionOf(join(dataDir, "slaim.db"))).toBe(SCHEMA_VERSION);
    expect(c.slaim.store.awaitingKill()).toEqual(new Map([[4, "cluster"]]));
    await c.tick();
    expect(killed).toEqual([old("3-0")]);
    expect((await c.api("alice", "GET", "/api/tasks/1/files/result")).body).toBe("of 1-1");
    executor.finish(old("2-0"), 0);
    await c.tick();
    expect((await c.api("alice", "GET", "/api/tasks/2")).body).toMatchObject({ state: "succeeded", attempt: 0, runTag: null });
    expect((await c.api("alice", "GET", "/api/tasks/2/files/result")).body).toBe("of 2-0");
    // The first attempt since then has a directory of the new kind.
    expect((await c.api("alice", "GET", "/api/tasks/3")).body).toMatchObject({ state: "running", attempt: 1 });
    expect([...tasks.keys()]).toEqual([old("1-1"), old("2-0"), old("3-0"), dir("3-1")]);
    await c.slaim.stop();
  });
});
