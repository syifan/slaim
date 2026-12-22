import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { dir, job, testCluster } from "./helpers.ts";

describe("job submission", () => {
  it("accepts a job as JSON with explicit tasks", async () => {
    const c = testCluster();
    const res = await c.api("alice", "POST", "/api/jobs", {
      name: "sweep",
      intent: "urgent",
      resources: { cores: 2, memoryMb: 4000, gpus: 1, diskMb: 100 },
      constraints: { os: "linux", arch: "arm64", labels: ["gpu"] },
      tasks: [{ command: "./a --x 1", env: { K: "v" } }, { command: "./a --x 2" }],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: 1, user: "alice", name: "sweep", intent: "urgent",
      taskResources: { min: { cores: 2, memoryMb: 4000, gpus: 1, diskMb: 100 }, max: { cores: 2, memoryMb: 4000, gpus: 1, diskMb: 100 } },
      os: "linux", arch: "arm64", labels: ["gpu"],
      state: "queued", taskCounts: { queued: 2 }, pendingOn: [],
    });
    const tasks = (await c.api("alice", "GET", "/api/jobs/1/tasks")).body;
    expect(tasks.map((t: any) => [t.idx, t.command, t.env, t.fingerprint])).toEqual([
      [0, "./a --x 1", { K: "v" }, "./a --x _"],
      [1, "./a --x 2", {}, "./a --x _"],
    ]);
  });

  it("accepts a job as JSON Lines", async () => {
    const c = testCluster();
    const lines = [
      JSON.stringify({ name: "jsonl", resources: { cores: 1, memoryMb: 100 } }),
      JSON.stringify({ command: "echo 1" }),
      "",
      JSON.stringify({ command: "echo 2", env: { A: "b" } }),
    ].join("\n");
    const res = await c.api("alice", "POST", "/api/jobs", lines, { "content-type": "application/x-ndjson" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ name: "jsonl", taskCounts: { queued: 2 } });
  });

  it("takes resources from the task, and what it leaves out from the job", async () => {
    const c = testCluster();
    const res = await c.api("alice", "POST", "/api/jobs", {
      resources: { cores: 1, memoryMb: 500, diskMb: 10 },
      tasks: [{ command: "a" }, { command: "b", resources: { memoryMb: 8000 } }, { command: "c", resources: { cores: 4, gpus: 1, diskMb: 0 } }],
    });
    expect(res.status).toBe(201);
    const declared = (await c.api("alice", "GET", "/api/jobs/1/tasks")).body.map((t: any) => [t.cores, t.memoryMb, t.gpus, t.diskMb]);
    expect(declared).toEqual([[1, 500, 0, 10], [1, 8000, 0, 10], [4, 500, 1, 0]]);
    // The job need not say anything if every task does.
    expect((await c.api("alice", "POST", "/api/jobs", { tasks: [{ command: "a", resources: { cores: 1, memoryMb: 1 } }] })).status).toBe(201);
  });

  it("takes how long a task is expected to take from the task, else from the job, else from nobody", async () => {
    const c = testCluster();
    const estimates = async (body: Record<string, unknown>) => {
      const res = await c.api("alice", "POST", "/api/jobs", { resources: { cores: 1, memoryMb: 1 }, ...body });
      expect(res.status).toBe(201);
      const tasks = (await c.api("alice", "GET", `/api/jobs/${res.body.id}/tasks`)).body;
      return [res.body.defaultEstimateMinutes, tasks.map((t: any) => t.estimateMinutes)];
    };
    expect(await estimates({ estimateMinutes: 45, tasks: [{ command: "a" }, { command: "b", estimateMinutes: 0.25 }] })).toEqual([45, [45, 0.25]]);
    expect(await estimates({ tasks: [{ command: "a" }, { command: "b", estimateMinutes: 90 }] })).toEqual([null, [null, 90]]);
    for (const estimateMinutes of [0, -5, "10", null]) {
      expect((await c.api("alice", "POST", "/api/jobs", job(1, { estimateMinutes }))).status, String(estimateMinutes)).toBe(400);
      expect((await c.api("alice", "POST", "/api/jobs", job(1, { tasks: [{ command: "a", estimateMinutes }] }))).status, String(estimateMinutes)).toBe(400);
    }
  });

  it("refuses the whole job if one task is left without cores or memory, and names it", async () => {
    const c = testCluster();
    const res = await c.api("alice", "POST", "/api/jobs", { resources: { cores: 1 }, tasks: [{ command: "a", resources: { memoryMb: 1 } }, { command: "b" }] });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("tasks[1] has no memoryMb");
    expect((await c.api("alice", "POST", "/api/jobs", { tasks: [{ command: "a" }] })).body.error).toContain("tasks[0] has no cores and memoryMb");
    expect((await c.api("alice", "POST", "/api/jobs", job(1, { tasks: [{ command: "a", resources: { cores: 0 } }] }))).status).toBe(400);
    expect((await c.api("alice", "GET", "/api/jobs")).body).toEqual([]);
  });

  it("rejects malformed jobs", async () => {
    const c = testCluster();
    const bad = async (body: unknown, headers?: Record<string, string>) => (await c.api("alice", "POST", "/api/jobs", body, headers)).status;
    expect(await bad({ resources: { cores: 1, memoryMb: 1 }, tasks: [] })).toBe(400);
    expect(await bad({ tasks: [{ command: "x" }] })).toBe(400);
    expect(await bad(job(1, { resources: { cores: 0, memoryMb: 1 } }))).toBe(400);
    expect(await bad(job(1, { tasks: [{ command: "x", env: { "BAD NAME": "1" } }] }))).toBe(400);
    expect(await bad(job(1, { template: "x {i}" }))).toBe(400); // no templating, no unknown fields
    expect(await bad("{not json")).toBe(400);
    expect(await bad("{not json", { "content-type": "application/jsonl" })).toBe(400);
    expect((await c.api("alice", "GET", "/api/jobs")).body).toEqual([]);
  });

  it("lists and filters jobs and tasks", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.api("bob", "POST", "/api/jobs", job(3, { name: "training" }));
    c.slaim.store.setParams({ slowStartTasks: 10 });
    c.enqueue(1, "m1");
    c.enqueue(2, "m1", 2);
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    const ids = async (query: string) => (await c.api("alice", "GET", `/api/jobs${query}`)).body.map((j: any) => j.id);
    expect(await ids("")).toEqual([2, 1]);
    expect(await ids("?user=alice")).toEqual([1]);
    expect(await ids("?active=true")).toEqual([2]);
    expect((await c.api("alice", "GET", "/api/jobs/2/tasks?state=running")).body).toHaveLength(2);
    expect((await c.api("alice", "GET", "/api/jobs/2/tasks?state=queued")).body.map((t: any) => t.idx)).toEqual([2]);
    expect((await c.api("alice", "GET", "/api/jobs/2/tasks?state=waiting")).body.map((t: any) => t.idx)).toEqual([2]);
    expect((await c.api("alice", "GET", "/api/jobs/2/tasks?limit=1&offset=2")).body.map((t: any) => t.idx)).toEqual([2]);
    expect((await c.api("alice", "GET", "/api/tasks?state=running")).body).toHaveLength(2);
    expect((await c.api("alice", "GET", "/api/tasks?state=lost")).status).toBe(400);
    expect((await c.api("alice", "GET", "/api/jobs/2")).body).toMatchObject({ state: "running", taskCounts: { running: 2, queued: 1 }, pendingOn: [] });
    // Logins are case-insensitive in filters too.
    expect(await ids("?user=ALICE")).toEqual([1]);
    await c.api("bob", "POST", "/api/sessions", { text: "anything" });
    expect((await c.api("alice", "GET", "/api/sessions?user=Bob")).body).toMatchObject([{ id: 3, user: "bob", jobId: null, jobName: null, status: "open" }, { id: 2, jobId: 2, jobName: "training", status: null }]); // also its job's
    expect((await c.api("alice", "GET", "/api/sessions?user=Bob&kind=standalone")).body.map((s: any) => s.id)).toEqual([3]);
    expect((await c.api("alice", "GET", "/api/sessions?user=alice&kind=standalone")).body).toHaveLength(0);
    expect((await c.api("alice", "GET", "/api/sessions?kind=job")).body.map((s: any) => s.id)).toEqual([2, 1]);
    expect((await c.api("alice", "GET", "/api/jobs/99")).status).toBe(404);
    expect((await c.api("alice", "GET", "/api/tasks/99")).status).toBe(404);
    expect((await c.api("alice", "GET", "/api/nothing")).status).toBe(404);
  });
});

describe("files", () => {
  it("stores uploaded inputs and serves them to users and to the job's tasks", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1, { hold: true }));
    const put = await c.api("alice", "PUT", `/api/jobs/${j.id}/inputs/bin/sim-linux-x86_64`, "BINARY\n");
    expect(put).toMatchObject({ status: 201, body: { size: 7 } });
    await c.api("alice", "PUT", `/api/jobs/${j.id}/inputs/config.json`, "{}");
    expect((await c.api("alice", "GET", `/api/jobs/${j.id}/inputs`)).body).toEqual([
      { path: "bin/sim-linux-x86_64", size: 7 },
      { path: "config.json", size: 2 },
    ]);
    // On the head: one directory per user, in it one per job.
    expect(readFileSync(join(c.dataDir, `users/alice/jobs/${j.id}/inputs/bin/sim-linux-x86_64`), "utf8")).toBe("BINARY\n");
    expect((await c.api("alice", "GET", "/api/jobs/99/inputs")).status).toBe(404);
    expect((await c.api("bob", "PUT", `/api/jobs/${j.id}/inputs/x`, "no")).status).toBe(403);
    expect((await c.api("alice", "PUT", `/api/jobs/${j.id}/inputs/a/%2e%2e/%2e%2e/escape`, "no")).status).toBe(404); // dot segments never reach the route
    expect((await c.api("alice", "PUT", `/api/jobs/${j.id}/inputs/a/..%2f..%2fescape`, "no")).status).toBe(400);

    // A task pulls with the job token from its environment.
    await c.api("alice", "POST", `/api/jobs/${j.id}/start`);
    c.enqueue(j.id, "m1");
    await c.slaim.dispatcher.settled();
    const jobToken = c.executor.task(dir("1-0"))!.spec.env.SLAIM_JOB_TOKEN!;
    const pull = (path: string, token: string | null, jobId = j.id) =>
      c.api(null, "GET", `/api/jobs/${jobId}/inputs/${path}`, undefined, token ? { authorization: `Bearer ${token}` } : {});
    expect(await pull("bin/sim-linux-x86_64", jobToken)).toMatchObject({ status: 200, body: "BINARY\n" });
    expect((await pull("config.json", null)).status).toBe(401);
    expect((await pull("config.json", "slaim_job_wrong")).status).toBe(401);
    expect((await pull("missing", jobToken)).status).toBe(404);
    expect((await c.api("bob", "GET", `/api/jobs/${j.id}/inputs/config.json`)).status).toBe(200); // any user may read

    // The job token opens nothing else.
    const { body: other } = await c.api("bob", "POST", "/api/jobs", job(1, { hold: true }));
    await c.api("bob", "PUT", `/api/jobs/${other.id}/inputs/secret`, "s");
    expect((await pull("secret", jobToken, other.id)).status).toBe(401);
    expect((await c.api(null, "GET", `/api/jobs/${j.id}`, undefined, { authorization: `Bearer ${jobToken}` })).status).toBe(401);
    expect((await c.api(null, "GET", `/api/jobs/${j.id}/inputs`, undefined, { authorization: `Bearer ${jobToken}` })).status).toBe(401);
  });

  it("lists a file named *.part, and leaves nothing behind when an upload breaks off", async () => {
    const c = testCluster();
    const { body: j } = await c.api("alice", "POST", "/api/jobs", job(1, { hold: true }));
    await c.api("alice", "PUT", `/api/jobs/${j.id}/inputs/data.part`, "a real file");
    expect((await c.api("alice", "GET", `/api/jobs/${j.id}/inputs`)).body).toEqual([{ path: "data.part", size: 11 }]);

    const { token } = (await c.api(null, "POST", "/api/auth/dev-login", { login: "alice" })).body;
    const broken = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("half of the fi"));
        controller.error(new Error("connection reset"));
      },
    });
    const res = await c.slaim.app.request(`/api/jobs/${j.id}/inputs/big.bin`, {
      method: "PUT",
      headers: { authorization: `Bearer ${token}` },
      body: broken,
      duplex: "half",
    } as RequestInit);
    expect(res.status).toBe(400);
    expect((await c.api("alice", "GET", `/api/jobs/${j.id}/inputs`)).body).toEqual([{ path: "data.part", size: 11 }]);
    expect((await c.api("alice", "GET", `/api/jobs/${j.id}/inputs/big.bin`)).status).toBe(404);
    expect(readdirSync(join(c.dataDir, "staging"))).toEqual([]); // no staged file left
    // An upload that replaces a file is complete or not there at all.
    await c.api("alice", "PUT", `/api/jobs/${j.id}/inputs/data.part`, "replaced");
    expect((await c.api("alice", "GET", `/api/jobs/${j.id}/inputs/data.part`)).body).toBe("replaced");
  });

  it("streams a task's output files from its worker", async () => {
    const c = testCluster();
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.enqueue(1, "m1");
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 0, 10, { stdout: "hello\n", "out/result.csv": "a,b\n1,2\n" });
    await c.tick();

    expect((await c.api("alice", "GET", "/api/tasks/1/files")).body).toEqual([
      { path: "stdout", size: 6 },
      { path: "out/result.csv", size: 8 },
    ]);
    expect(await c.api("alice", "GET", "/api/tasks/1/files/out/result.csv")).toMatchObject({ status: 200, body: "a,b\n1,2\n" });
    expect((await c.api("alice", "GET", "/api/tasks/1/files/nope")).status).toBe(404);
    expect((await c.api("alice", "GET", "/api/tasks/1/files/../../etc/passwd")).status).not.toBe(200);
    expect((await c.api("alice", "GET", "/api/tasks/1/archive")).body).toBe(`archive of ${dir("1-0")} on m1`);

    c.executor.workers.get("m1")!.reachable = false;
    expect((await c.api("alice", "GET", "/api/tasks/1/files/stdout")).status).toBe(502);
    expect((await c.api("alice", "GET", "/api/tasks/1/archive")).status).toBe(502);

    // The directory is gone from the worker: the archive is a 404 like the files, not an empty download.
    c.executor.workers.get("m1")!.reachable = true;
    c.executor.workers.get("m1")!.tasks.clear();
    expect((await c.api("alice", "GET", "/api/tasks/1/files")).status).toBe(404);
    expect((await c.api("alice", "GET", "/api/tasks/1/archive")).status).toBe(404);
  });
});

describe("admin and public pages", () => {
  it("shows the head's key and a join command to admins, and serves the join script", async () => {
    const c = testCluster();
    expect((await c.api("alice", "GET", "/api/admin/join")).status).toBe(403);
    expect((await c.api("admin", "GET", "/api/admin/join")).body).toEqual({
      publicKey: "ssh-ed25519 AAAATEST slaim-head",
      sshUser: "slaim",
      workDir: "slaim",
      command: "curl -fsSL http://head.test/join.sh | sudo sh",
      accountCommand: "curl -fsSL http://head.test/join.sh | sudo sh -s -- --account-only",
    });
    const script = (await c.api(null, "GET", "/join.sh")).body;
    expect(script).toContain("account='slaim'");
    expect(script).toContain("key='ssh-ed25519 AAAATEST slaim-head'");
    expect(script).toContain("Remote Login");
  });

  it("serves the instructions for agents as plain text", async () => {
    const c = testCluster();
    const res = await c.slaim.app.request("/llms.txt");
    expect(res.headers.get("content-type")).toContain("text/plain");
    const text = await res.text();
    for (const needle of ["http://head.test/api/jobs", "SLAIM_JOB_TOKEN", "/api/sessions", "/api/messages", "/api/note", "/files/stdout", "/api/tokens"]) {
      expect(text).toContain(needle);
    }
  });

  it("gives only JSON that parses in its instructions for agents", async () => {
    const text = await (await testCluster().slaim.app.request("/llms.txt")).text();
    // Each object that opens with a key, as in a body to send or an answer: up to its closing brace, strings skipped.
    const objects: string[] = [];
    for (let i = text.indexOf('{"'); i !== -1; i = text.indexOf('{"', i + 1)) {
      let depth = 0;
      let j = i;
      for (let inString = false; j < text.length; j++) {
        const ch = text[j];
        if (inString) {
          if (ch === "\\") j++;
          else if (ch === '"') inString = false;
        } else if (ch === '"') inString = true;
        else if (ch === "{") depth++;
        else if (ch === "}" && --depth === 0) break;
      }
      objects.push(text.slice(i, j + 1));
      i = j;
    }
    expect(objects.length).toBeGreaterThan(10);
    for (const object of objects) expect(() => JSON.parse(object), object).not.toThrow();
  });

  it("lets admins write the global note, which everybody reads, and scheduler parameters", async () => {
    const c = testCluster();
    expect((await c.api("alice", "GET", "/api/note")).body).toEqual({ note: "" });
    expect((await c.api("alice", "PUT", "/api/admin/note", { note: "x", expected: "" })).status).toBe(403);
    expect((await c.api("admin", "PUT", "/api/admin/note", { note: " use the x86 machines first\n", expected: "" })).body).toEqual({ note: "use the x86 machines first" });
    expect((await c.api("alice", "GET", "/api/note")).body).toEqual({ note: "use the x86 machines first" });
    // An edit that began before a newer one is refused, and changes nothing.
    const stale = await c.api("admin", "PUT", "/api/admin/note", { note: "use any machine", expected: "" });
    expect([stale.status, stale.body.error]).toEqual([409, expect.stringContaining("changed meanwhile")]);
    expect(c.slaim.store.getGlobalNote()).toBe("use the x86 machines first");
    expect((await c.api("admin", "PUT", "/api/admin/note", { note: "", expected: "use the x86 machines first" })).body).toEqual({ note: "" });
    expect((await c.api("admin", "PUT", "/api/admin/note", { note: "x".repeat(8001), expected: "" })).status).toBe(400);
    // Without the note it replaces, nothing is overwritten blindly.
    expect((await c.api("admin", "PUT", "/api/admin/note", { note: "use any machine" })).status).toBe(400);
    expect((await c.api("alice", "GET", "/api/note")).body).toEqual({ note: "" });
    expect((await c.api("admin", "GET", "/api/admin/audit")).body.filter((e: any) => e.key === "globalNote.note")).toMatchObject([
      { user: "admin", oldValue: '"use the x86 machines first"', newValue: '""' },
      { user: "admin", oldValue: '""', newValue: '"use the x86 machines first"' },
    ]);

    expect((await c.api("admin", "PUT", "/api/admin/params", { slowStartTasks: 5 })).body).toMatchObject({ slowStartTasks: 5, memoryMargin: 1.2 });
    expect((await c.api("alice", "GET", "/api/params")).body.slowStartTasks).toBe(5);
    expect((await c.api("admin", "PUT", "/api/admin/params", { memoryMargin: 0.5 })).status).toBe(400);
    expect((await c.api("admin", "POST", "/api/admin/machines", { name: "bad name!" })).status).toBe(400);
    // ssh would take it for an option.
    expect((await c.api("admin", "POST", "/api/admin/machines", { name: "m1", host: "-Econfig.json" })).status).toBe(400);
    expect((await c.api("admin", "POST", "/api/admin/machines", { name: "-Econfig.json" })).status).toBe(400); // its host too
  });

  it("refuses the machine names . and .., which an address would swallow, and takes others with dots", async () => {
    const c = testCluster();
    for (const name of [".", ".."]) {
      const refused = await c.api("admin", "POST", "/api/admin/machines", { name, host: "m1" });
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain('must not be "." or ".."');
    }
    await c.addMachine("m1.lab");
    expect(c.slaim.store.listMachines().map((m) => m.name)).toEqual(["m1.lab"]);
  });
});
