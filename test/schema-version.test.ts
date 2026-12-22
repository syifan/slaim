import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { SCHEMA_VERSION, SchemaVersionError, Store } from "../src/db.ts";
import { tempDir, testCluster } from "./helpers.ts";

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

  describe("of version 8", () => {
    /** A database as version 8 left it (its tables are those of version 7): an open job with a finished, a running and a queued task, and these rows of `params`. */
    const version8 = (params: Record<string, unknown> = {}) => {
      const path = join(tempDir(), "slaim.db");
      const db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(schemaOf("9cd4c62"));
      db.exec(`
        INSERT INTO users (login, isAdmin, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO machines (name, host, sshUser, workDir, status, cores, memoryMb, createdAt) VALUES ('m1', 'm1', 'slaim', 'slaim', 'ready', 8, 16000, 1);
        INSERT INTO sessions (user, openingId, createdAt) VALUES ('alice', 1, 1);
        INSERT INTO messages (sessionId, author, text, at) VALUES (1, 'alice', 'soon, please', 1);
        INSERT INTO jobs (user, name, sessionId, token, acceptsTasks, defaultResources, defaultEstimateMinutes, waitingSince, createdAt)
          VALUES ('alice', 'sweep', 1, 't', 1, '{"cores":1,"memoryMb":100}', 5, 1, 1);
        INSERT INTO tasks (jobId, idx, command, cores, memoryMb, gpus, diskMb, estimateMinutes, fingerprint, commandKey, state, machine, peakMemoryMb, placedAt, startedAt, finishedAt) VALUES
          (1, 0, './sim 0', 2, 100, 0, 0, 2.5, './sim _', 'a', 'succeeded', 'm1', 90, 1000, 1000, 61000),
          (1, 1, './sim 1', 1, 100, 0, 0, NULL, './sim _', 'b', 'running', 'm1', NULL, 2000, 2000, NULL),
          (1, 2, './sim 2', 1, 100, 0, 0, NULL, './sim _', 'c', 'queued', NULL, NULL, NULL, NULL, NULL);
        PRAGMA user_version = 8;
      `);
      const insert = db.prepare("INSERT INTO params (key, value) VALUES (?, ?)");
      for (const [key, value] of Object.entries(params)) insert.run(key, JSON.stringify(value));
      return { path, db };
    };
    /** The same rows after the conversion. */
    const converted = (params: Record<string, unknown>) => {
      const { path, db } = version8(params);
      db.close();
      new Store(path).close();
      const after = new DatabaseSync(path, { readOnly: true });
      const rows = after.prepare("SELECT key, value FROM params").all() as { key: string; value: string }[];
      after.close();
      return Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)])) as Record<string, any>;
    };

    it("is converted where it is, and keeps all that it holds", () => {
      const others = {
        ssh: { user: "runner", workDir: "w", extraArgs: ["-v"] },
        monitor: { pollIntervalSeconds: 30, unreachableAfterPolls: 3, longWaitMinutes: 60, reprobeMinutes: 5 },
        scheduler: { memoryMargin: 1.5 },
        globalNote: "alice goes first",
        agent: { maxSteps: 7, wakeMinutes: 15 },
      };
      const { path, db } = version8(others);
      db.close();
      const store = new Store(path);
      for (const [key, value] of Object.entries(others)) expect(store.getParam(key), key).toEqual(value);
      expect(store.getUser("alice")).toMatchObject({ isAdmin: true });
      expect(store.getMachine("m1")).toMatchObject({ status: "ready", cores: 8 });
      expect(store.getJobSummary(1)).toMatchObject({
        name: "sweep", intent: "soon, please", defaultResources: { cores: 1, memoryMb: 100 }, defaultEstimateMinutes: 5,
        taskCounts: { succeeded: 1, running: 1, queued: 1 },
      });
      expect(store.listTasks({ jobId: 1, limit: 10 })).toMatchObject([
        { command: "./sim 0", state: "succeeded", peakMemoryMb: 90, finishedAt: 61000, estimateMinutes: 2.5 },
        { command: "./sim 1", state: "running", startedAt: 2000 },
        { command: "./sim 2", state: "queued" },
      ]);
      store.close();
      expect(versionOf(path)).toBe(SCHEMA_VERSION);
      new Store(path).close(); // and is not converted again
    });

    const main = { id: 1, provider: "anthropic", model: "m", baseURL: "https://proxy.test/v1", apiKey: "sk-main-0123456789" };
    const backup = { id: 4, provider: "openai", apiKey: "sk-backup-0123456789" };
    const plan = { id: 2, provider: "chatgpt" };
    const other = { id: 5, provider: "chatgpt", model: "gpt-6.1-sol" };
    const hostId = "urn:uuid:1";
    const account = { subject: "user-ada", email: "ada@example.com" };
    const session = { since: 5, tokens: { access: "a", refresh: "r", accessUntil: 1, renewedAt: 1 } };
    const agentModels = (...models: unknown[]) => ({ lastId: 5, models });

    it.each<[what: string, before: Record<string, unknown>, after: Record<string, unknown>]>([
      ["who is signed in stays so, and each model on the subscription names the account",
        { chatgpt: { hostId, clientId: "client-1", ...account, ...session }, agentModels: agentModels(plan, main, other, backup) },
        { chatgpt: { hostId, accounts: [{ id: "client-1", ...account, ...session }] }, agentModels: agentModels({ ...plan, account: "client-1" }, main, { ...other, account: "client-1" }, backup) }],
      ["a session that OpenAI has ended is still one to sign in to again",
        { chatgpt: { hostId, clientId: "client-1", ...account, since: 5, askAgain: true }, agentModels: agentModels(plan) },
        { chatgpt: { hostId, accounts: [{ id: "client-1", ...account, since: 5, askAgain: true }] }, agentModels: agentModels({ ...plan, account: "client-1" }) }],
      ["the account is kept without a session, but no model that nobody had signed in for",
        { chatgpt: { hostId, clientId: "client-1", ...account }, agentModels: agentModels(main, plan, backup) },
        { chatgpt: { hostId, accounts: [{ id: "client-1", ...account }] }, agentModels: agentModels(main, backup) }],
      ["a registration that no account is known of is not kept",
        { chatgpt: { hostId, clientId: "client-1" }, agentModels: agentModels(plan) }, { chatgpt: { hostId, accounts: [] }, agentModels: agentModels() }],
      ["nobody ever signed in", { chatgpt: { hostId }, agentModels: agentModels(main) }, { chatgpt: { hostId, accounts: [] }, agentModels: agentModels(main) }],
      ["nor began to", { agentModels: agentModels(plan, main) }, { agentModels: agentModels(main) }],
      ["there is no model", { agentModels: agentModels() }, { agentModels: agentModels() }],
      ["there never was one", {}, {}],
    ])("has several ChatGPT accounts afterwards: %s", (_, before, after) => {
      expect(converted(before)).toEqual(after);
    });

    it("is used afterwards as if nothing had happened: the agent goes on with the same session", async () => {
      const { path, db } = version8({ chatgpt: { hostId, clientId: "client-1", ...account, since: 5, tokens: { ...session.tokens, accessUntil: Date.now() + 3600_000, renewedAt: Date.now() } }, agentModels: agentModels(plan) });
      db.close();
      const { slaim, api } = testCluster({ dataDir: dirname(path) });
      expect(slaim.policy.enabled).toBe(true);
      expect((await api("admin", "GET", "/api/admin/settings")).body).toMatchObject({
        agentModels: [{ id: 2, provider: "chatgpt", account: "client-1" }],
        chatgpt: { accounts: [{ id: "client-1", state: "connected", email: "ada@example.com" }], signIn: null },
      });
      expect(await slaim.chatgpt.account("client-1").accessToken(5)).toBe("a");
      await slaim.stop();
    });

    it("has the same tables, columns and indexes afterwards as a new one", () => {
      const { path, db } = version8();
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
      const { path, db } = version8({ agentModels: agentModels(plan), chatgpt: { hostId } });
      // In the way of the last step of the conversion.
      db.exec("CREATE TRIGGER t BEFORE UPDATE ON params WHEN OLD.key = 'chatgpt' BEGIN SELECT RAISE(ABORT, 'in the way'); END");
      db.close();
      expect(() => new Store(path)).toThrow(/in the way/);
      expect(versionOf(path)).toBe(8);
      const after = new DatabaseSync(path, { readOnly: true });
      expect(after.prepare("SELECT key, value FROM params ORDER BY key").all()).toEqual([
        { key: "agentModels", value: JSON.stringify(agentModels(plan)) },
        { key: "chatgpt", value: JSON.stringify({ hostId }) },
      ]);
      after.close();
    });

    it("is converted with what is still in its write-ahead log, as after a crash", () => {
      const { path, db } = version8();
      const store = new Store(path);
      expect(store.countTasks({})).toBe(3);
      store.close();
      db.close();
    });
  });
});
