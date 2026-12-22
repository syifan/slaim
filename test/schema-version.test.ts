import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { contentHash, SCHEMA_VERSION, SchemaVersionError, Store } from "../src/db.ts";
import { tempDir } from "./helpers.ts";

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

  it("stays the same for a table that came later: a database without it gets it, and keeps what it has", () => {
    const path = join(tempDir(), "slaim.db");
    const store = new Store(path);
    store.addMachine({ name: "m1", host: "m1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null });
    const use = { usedCores: 2, scheduledMemoryMb: 500, load1: 1.5, memoryInUseMb: 800 };
    store.sampleUsage([{ id: 1, ...use }], 1000);
    store.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE machine_samples");
    old.close();

    const again = new Store(path);
    expect(again.listMachines().map((m) => m.name)).toEqual(["m1"]);
    expect(again.usageHistory(0)).toHaveLength(1);
    expect(again.machineHistory(0)).toEqual({ at: [], machines: {} });
    again.sampleUsage([{ id: 1, ...use }], 1_000_000);
    expect(again.machineHistory(0).machines.m1).toEqual({ usedCores: [2], scheduledMemoryMb: [500], load1: [1.5], memoryInUseMb: [800] });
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
    expect(() => new Store(path)).toThrow(/slaim\.db was made by another version.*Start slaim with a new data directory/);
    expect([digest(path), digest(`${path}-wal`)]).toEqual(before);
    old.close();

    const closed = digest(path);
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(digest(path)).toBe(closed);
  });

  it.each([SCHEMA_VERSION + 1, SCHEMA_VERSION - 2])("refuses a database of version %i", (version) => {
    const path = join(tempDir(), "slaim.db");
    new Store(path).close();
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${version}`);
    db.close();
    expect(() => new Store(path)).toThrow(SchemaVersionError);
    expect(versionOf(path)).toBe(version);
  });

  describe("of version 6", () => {
    /** A database as version 6 left it: an open job with a finished, a running and a queued task, and a batch. */
    const version6 = () => {
      const path = join(tempDir(), "slaim.db");
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(schemaOf("d747b0b"));
      db.exec(`
        INSERT INTO users (login, isAdmin, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO machines (name, host, sshUser, workDir, status, cores, memoryMb, createdAt) VALUES ('m1', 'm1', 'slaim', 'slaim', 'ready', 8, 16000, 1);
        INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', 'soon, please', 1);
        INSERT INTO jobs (user, name, sessionId, token, acceptsTasks, defaultResources, waitingSince, createdAt)
          VALUES ('alice', 'sweep', 1, 't', 1, '{"cores":1,"memoryMb":100}', 1, 1);
        INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, fingerprint, commandKey, state, machine, peakMemoryMb, placedAt, startedAt, finishedAt) VALUES
          (1, 0, './sim 0', 2, 100, 0, 0, './sim _', 'a', 'succeeded', 'm1', 90, 1000, 1000, 61000),
          (1, 1, './sim 1', 1, 100, 0, 0, './sim _', 'b', 'running', 'm1', NULL, 2000, 2000, NULL),
          (1, 2, './sim 2', 1, 100, 0, 0, './sim _', 'c', 'queued', NULL, NULL, NULL, NULL, NULL);
        -- The hash as version 6 made it.
        INSERT INTO batches (jobId, batchId, firstIndex, count, contentHash, createdAt) VALUES (1, 'b1', 0, 1, 'lSIphtIGA0x3_oHSHLVuirxgYETCg28Y__4Vl62u9aQ', 1);
        INSERT INTO params (key, value) VALUES ('agent', '{"provider":"openai","maxSteps":7}');
        PRAGMA user_version = 6;
      `);
      return { path, db };
    };

    it("is converted where it is, and keeps all that it holds", () => {
      const { path, db } = version6();
      db.close();
      const store = new Store(path);
      expect(store.getUser("alice")).toMatchObject({ isAdmin: true });
      expect(store.getMachine("m1")).toMatchObject({ status: "ready", cores: 8 });
      expect(store.getParam("agent")).toEqual({ provider: "openai", maxSteps: 7 });
      expect(store.getJobSummary(1)).toMatchObject({
        name: "sweep", intent: "soon, please", defaultResources: { cores: 1, memoryMb: 100 }, defaultEstimateMinutes: null,
        taskCounts: { succeeded: 1, running: 1, queued: 1 },
      });
      expect(store.listTasks({ jobId: 1, limit: 10 })).toMatchObject([
        { command: "./sim 0", state: "succeeded", peakMemoryMb: 90, finishedAt: 61000, estimateMinutes: null },
        { command: "./sim 1", state: "running", startedAt: 2000, estimateMinutes: null },
        { command: "./sim 2", state: "queued", estimateMinutes: null },
      ]);
      // A client that sends a batch from before again is still recognized.
      const again = contentHash([{ command: "./sim 0", env: { A: "1" }, resources: { cores: 2 } }]);
      expect(store.appendTasks(1, "b1", again, () => [])).toMatchObject({ outcome: "replayed" });
      // New tasks have what is new.
      const added = { command: "./sim 3", env: {}, fingerprint: "./sim _", cores: 1, memoryMb: 100, gpus: 0, diskMb: 0, estimateMinutes: 2.5 };
      expect(store.appendTasks(1, "b2", "x", () => [added])).toMatchObject({ outcome: "added", batch: { firstIndex: 3 } });
      store.close();
      expect(versionOf(path)).toBe(SCHEMA_VERSION);

      const reopened = new Store(path);
      expect(reopened.listTasks({ jobId: 1, limit: 10 }).map((t) => t.estimateMinutes)).toEqual([null, null, null, 2.5]);
      reopened.close();
    });

    it("has the same tables, columns and indexes afterwards as a new one", () => {
      const { path, db } = version6();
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
      const { path, db } = version6();
      // Something in the way of the second of the new columns.
      db.exec("ALTER TABLE tasks ADD COLUMN estimateMinutes TEXT");
      db.close();
      expect(() => new Store(path)).toThrow(/duplicate column/);
      expect(versionOf(path)).toBe(6);
      const after = new DatabaseSync(path, { readOnly: true });
      expect(after.prepare("SELECT count(*) AS n FROM pragma_table_info('jobs') WHERE name = 'defaultEstimateMinutes'").get()).toEqual({ n: 0 });
      expect(after.prepare("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 3 });
      after.close();
    });

    it("is converted with what is still in its write-ahead log, as after a crash", () => {
      const { path, db } = version6();
      const store = new Store(path);
      expect(store.countTasks({})).toBe(3);
      store.close();
      db.close();
    });
  });
});
