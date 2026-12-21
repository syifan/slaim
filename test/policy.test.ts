import { join } from "node:path";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it, vi } from "vitest";
import { Store } from "../src/db.ts";
import { wakesAgent, type PolicyEvent } from "../src/policy/events.ts";
import { INTERRUPTED } from "../src/policy/agent.ts";
import { PolicyEngine } from "../src/policy/engine.ts";
import { dir, job, tempDir, testCluster } from "./helpers.ts";
import { call, release, say, scripted } from "./model.ts";

/** What the model was shown in its n-th call, as text. */
const shown = (model: MockLanguageModelV4, n = 0) => JSON.stringify(model.doGenerateCalls[n]!.prompt);

describe("event filter", () => {
  it("wakes the agent for the events that need judgement only", () => {
    const wakes = (e: PolicyEvent) => wakesAgent(e);
    expect(wakes({ type: "session_started", sessionId: 1, messageId: 1, user: "a", text: "x" })).toBe(true);
    expect(wakes({ type: "global_note_changed" })).toBe(true);
    expect(wakes({ type: "session_ended", sessionId: 1, user: "a" })).toBe(true);
    expect(wakes({ type: "reservation_expired", reservationId: 1, machine: "m", user: "a" })).toBe(true);
    expect(wakes({ type: "job_waiting_long", jobId: 1 })).toBe(true);
    expect(wakes({ type: "job_submitted", jobId: 1, sessionId: 1, messageId: 1, user: "a", intent: "urgent" })).toBe(true);
    expect(wakes({ type: "job_submitted", jobId: 1, sessionId: 1, user: "a", intent: "" })).toBe(true);
    expect(wakes({ type: "message_posted", messageId: 1, user: "a", sessionId: 1, jobId: 1 })).toBe(true);
    expect(wakes({ type: "message_posted", messageId: 2, user: "a", sessionId: 2 })).toBe(true);
    expect(wakes({ type: "machine_note_changed", machine: "m" })).toBe(true);
    expect(wakes({ type: "task_finished", taskId: 1, jobId: 1, exitCode: 0, firstFailureOfJob: false })).toBe(false);
    expect(wakes({ type: "task_finished", taskId: 1, jobId: 1, exitCode: 1, firstFailureOfJob: true })).toBe(true);
    expect(wakes({ type: "task_finished", taskId: 2, jobId: 1, exitCode: 1, firstFailureOfJob: false })).toBe(false);
  });
});

describe("coalescing", () => {
  it("runs one agent at a time and batches what arrives meanwhile", async () => {
    const batches: PolicyEvent[][] = [];
    let release!: () => void;
    let active = 0;
    let changes = 0;
    const store = new Store(join(tempDir(), "slaim.db"));
    const engine = new PolicyEngine(
      store,
      () => [async (events) => {
        expect(++active).toBe(1);
        batches.push(events.map((e) => e.event));
        const run = store.startAgentRun({ eventIds: events.map((e) => e.id), provider: "p", model: "m", instructions: "", prompt: "" });
        if (batches.length === 1) await new Promise<void>((r) => (release = r));
        store.finishAgentRun(run, { summary: "" });
        active--;
        return true;
      }],
      () => changes++,
      { redact: (x) => x },
    );
    const session = (sessionId: number): PolicyEvent => ({ type: "session_started", sessionId, messageId: sessionId, user: "a", text: "x" });

    engine.emit(session(1));
    engine.emit(session(2)); // same instant: same batch
    await new Promise((r) => setTimeout(r, 5));
    expect(batches).toHaveLength(1);
    engine.emit(session(3)); // during the run
    engine.emit({ type: "task_finished", taskId: 1, jobId: 1, exitCode: 0, firstFailureOfJob: false }); // filtered out
    engine.emit({ type: "global_note_changed" });
    await new Promise((r) => setTimeout(r, 5));
    expect(batches).toHaveLength(1);
    release();
    await engine.idle();

    expect(batches.map((b) => b.map((e) => (e.type === "session_started" ? e.sessionId : e.type)))).toEqual([[1, 2], [3, "global_note_changed"]]);
    expect(changes).toBe(2);
    engine.emit(session(4)); // idle again: a new run
    await engine.idle();
    expect(batches).toHaveLength(3);
  });

  it("ignores everything when no agent is configured", async () => {
    const c = testCluster();
    expect((await c.api(null, "GET", "/api/info")).body.agentEnabled).toBe(false);
    const { body: r } = await c.api("alice", "POST", "/api/sessions", { text: "please" });
    await c.slaim.policy.idle();
    expect((await c.api("alice", "GET", `/api/sessions/${r.id}`)).body.status).toBe("open");
  });
});

describe("agent", () => {
  it("answers a session by reserving a machine, with reasons on record", async () => {
    const endsAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const model = scripted(
      call(["create_reservation", { machine: "m1", user: "alice", endsAt, reason: "alice asked for two days of exclusive use" }]),
      call(["resolve_session", { sessionId: 1, status: "done", reason: "m1 is yours for two days" }]),
      say("Reserved m1 for alice."),
      call(["release_jobs", { jobIds: [1], reason: "nothing against it" }]),
      say("Released job 1."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1");
    await c.addMachine("m2", { cores: 1 });
    c.slaim.store.setGlobalNote("alice may reserve machines");
    const { body: r } = await c.api("alice", "POST", "/api/sessions", { text: "I need m1 exclusively for two days" });
    expect(r).toMatchObject({ id: 1, status: "open", user: "alice", jobId: null, text: "I need m1 exclusively for two days", messages: 1 });
    await c.slaim.policy.idle();

    // The model saw the session, the global note and the cluster state.
    const first = shown(model);
    expect(first).toContain("I need m1 exclusively for two days");
    expect(first).toContain("## Global note");
    expect(first).toContain("alice may reserve machines");
    expect(first).toContain("openSessions");

    const resolved = (await c.api("alice", "GET", "/api/sessions/1")).body;
    expect(resolved).toMatchObject({ status: "done", resolution: "m1 is yours for two days", agentSummary: "Reserved m1 for alice." });
    expect(resolved.agentChanges.map((e: any) => [e.action, e.reason])).toEqual([
      ["create_reservation", "alice asked for two days of exclusive use"],
      ["resolve_session", "m1 is yours for two days"],
    ]);
    expect((await c.api("bob", "GET", "/api/reservations")).body).toMatchObject([{ machine: "m1", user: "alice", status: "active" }]);

    // The scheduler obeys: bob's tasks stay off m1.
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("bob", "POST", "/api/jobs", job(3));
    await c.slaim.policy.idle();
    await c.slaim.dispatcher.settled();
    const machines = (await c.api("bob", "GET", "/api/tasks?state=running")).body.map((t: any) => t.machine);
    expect(machines).toEqual(["m2"]);

    // The agent log shows the run.
    const runs = (await c.api("bob", "GET", "/api/agent/runs")).body;
    expect(runs[1]).toMatchObject({ summary: "Reserved m1 for alice.", error: null });
    expect(runs[1].events).toMatchObject([{ type: "session_started", sessionId: 1, messageId: 1 }]);
    expect(runs[1].changes).toHaveLength(2);
  });

  it("sees what each task of a mixed job declares, and an open job without tasks", async () => {
    const model = scripted(call(["query_state", {}], ["query_job", { jobId: 1 }], ["query_job", { jobId: 2 }], ["release_jobs", { jobIds: [1, 2], reason: "x" }]), say("Looked."));
    const c = testCluster({ model });
    await c.api("alice", "POST", "/api/jobs", {
      resources: { cores: 1, memoryMb: 500 },
      tasks: [{ command: "./small" }, { command: "./big", resources: { cores: 8, memoryMb: 64000, gpus: 2, diskMb: 900 } }],
    });
    await c.api("alice", "POST", "/api/jobs", { open: true });
    await c.api("admin", "PUT", "/api/admin/note", { note: "look around" });
    await c.slaim.policy.idle();

    const results = model.doGenerateCalls[1]!.prompt.flatMap((m) => (m.role === "tool" ? m.content : []))
      .map((part) => ((part as any).output.value) as any);
    const [state, mixed, empty] = results;
    expect(state.activeJobs).toMatchObject([
      { id: 2, state: "idle", acceptsTasks: true, perTask: null },
      { id: 1, perTask: { min: { cores: 1, memoryMb: 500, gpus: 0 }, max: { cores: 8, memoryMb: 64000, gpus: 2 } } },
    ]);
    expect(mixed.tasks).toMatchObject([
      { command: "./small", cores: 1, memoryMb: 500, gpus: 0, diskMb: 0 },
      { command: "./big", cores: 8, memoryMb: 64000, gpus: 2, diskMb: 900 },
    ]);
    expect(empty).toMatchObject({ job: { state: "idle", taskResources: null }, tasks: [] });
  });

  it("raises a job's priority on its intent, and scheduling follows", async () => {
    const model = scripted(
      call(["release_jobs", { jobIds: [1], reason: "nothing against it" }]),
      say("Released job 1."),
      call(["set_job_priority", { jobId: 2, priority: 50, reason: "paper deadline on Friday" }]),
      call(["release_jobs", { jobIds: [2], reason: "nothing against it" }]),
      say("Raised job 2."),
    );
    const c = testCluster({ model });
    await c.addMachine("m1", { cores: 1 });
    c.slaim.store.setParams({ slowStartTasks: 10 });
    await c.api("alice", "POST", "/api/jobs", { ...job(2), tasks: [{ command: "./a 1" }, { command: "./a 2" }] });
    await c.slaim.policy.idle();
    await c.slaim.dispatcher.settled();
    await c.api("bob", "POST", "/api/jobs", { ...job(1), intent: "urgent, paper deadline Friday", tasks: [{ command: "./b" }] });
    await c.slaim.policy.idle();
    expect(shown(model, 2)).toContain("urgent, paper deadline Friday");
    expect((await c.api("bob", "GET", "/api/jobs/2")).body.priority).toBe(50);

    c.executor.finish(dir("1-0"), 0);
    await c.tick();
    // bob's job jumps ahead of alice's second task.
    expect((await c.api("bob", "GET", "/api/tasks/3")).body.state).toBe("running");
    expect((await c.api("bob", "GET", "/api/tasks/2")).body.state).toBe("pending");
    // The ordinary completion did not wake the agent again.
    await c.slaim.policy.idle();
    expect(model.doGenerateCalls).toHaveLength(5);
  });

  it("sets quotas and tunes slow start, and reports tool errors to the model", async () => {
    const model = scripted(
      call(
        ["set_user_quota", { user: "bob", maxCores: 4, reason: "policy: bob is limited to 4 cores" }],
        ["set_scheduler_params", { slowStartTasks: 1, memoryMargin: 1.5, reason: "be careful with memory" }],
        ["set_job_priority", { jobId: 999, priority: 1, reason: "no such job" }],
        ["create_reservation", { machine: "nope", user: "bob", endsAt: new Date(Date.now() + 1000).toISOString(), reason: "x" }],
        ["cancel_reservation", { reservationId: 5, reason: "x" }],
        ["query_state", {}],
      ),
      say("Done."),
    );
    const c = testCluster({ model });
    await c.api("admin", "PUT", "/api/admin/note", { note: "limit bob to 4 cores; be careful with memory", expected: "" });
    await c.slaim.policy.idle();

    expect(c.slaim.store.getUser("bob")!.quotaCores).toBe(4);
    expect(c.slaim.store.getParams()).toMatchObject({ slowStartTasks: 1, memoryMargin: 1.5 });
    const [run] = (await c.api("admin", "GET", "/api/agent/runs")).body;
    expect(run.events).toEqual([{ type: "global_note_changed" }]);
    // Only the changes that happened are logged, each with its reason.
    expect(run.changes.map((e: any) => [e.action, e.reason])).toEqual([
      ["set_user_quota", "policy: bob is limited to 4 cores"],
      ["set_scheduler_params", "be careful with memory"],
    ]);
    expect(run.changes[1].detail.before.slowStartTasks).toBe(2);
    // The failures went back to the model as tool results.
    const second = shown(model, 1);
    expect(second).toContain("no job 999");
    expect(second).toContain("no machine nope");
    expect(second).toContain("no active reservation 5");
    expect(second).toContain("schedulerParams");
  });

  it("applies 'use the x86 machines before the arm64 ones' with machine preferences", async () => {
    const model = scripted(
      call(
        ["set_machine_preference", { machine: "x86", preference: 10, reason: "policy: x86 machines first" }],
        ["set_machine_preference", { machine: "ghost", preference: 10, reason: "x" }],
      ),
      say("Preferred the x86 machine."),
      call(["release_jobs", { jobIds: [1], reason: "x" }]), say("Released."),
      call(["release_jobs", { jobIds: [2], reason: "x" }]), say("Released."),
    );
    const c = testCluster({ model });
    await c.addMachine("arm", { arch: "arm64" });
    await c.addMachine("x86");
    await c.api("admin", "PUT", "/api/admin/note", { note: "use the x86 machines before the arm64 ones" });
    await c.slaim.policy.idle();
    expect(shown(model, 1)).toContain("no machine ghost");
    const [run] = (await c.api("admin", "GET", "/api/agent/runs")).body;
    expect(run.changes).toMatchObject([
      { action: "set_machine_preference", detail: { machine: "x86", preference: 10, before: 0 }, reason: "policy: x86 machines first" },
    ]);

    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.policy.idle();
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/1")).body.machine).toBe("x86");

    // Admins can set it directly as well.
    expect((await c.api("alice", "POST", "/api/admin/machines/arm/preference", { preference: 20 })).status).toBe(403);
    expect((await c.api("admin", "POST", "/api/admin/machines/arm/preference", { preference: 20 })).body.preference).toBe(20);
    await c.api("alice", "POST", "/api/jobs", job(1));
    await c.slaim.policy.idle();
    await c.slaim.dispatcher.settled();
    expect((await c.api("alice", "GET", "/api/tasks/2")).body.machine).toBe("arm");
  });

  it("makes no change whose reason could not be logged", async () => {
    const model = scripted(
      call(
        ["set_job_priority", { jobId: 1, priority: 70, reason: "urgent" }],
        ["set_user_quota", { user: "bob", maxCores: 2, reason: "limit bob" }],
        ["set_scheduler_params", { slowStartTasks: 9, reason: "faster" }],
      ),
      say("Tried."),
    );
    const c = testCluster({ model });
    await c.api("alice", "POST", "/api/jobs", job(1));
    c.slaim.store.logAgentAction = () => {
      throw new Error("database is full");
    };
    await c.api("alice", "POST", "/api/sessions", { text: "make job 1 urgent" });
    await c.slaim.policy.idle();
    expect(model.doGenerateCalls).toHaveLength(2);
    expect(shown(model, 1)).toContain("database is full");
    expect(c.slaim.store.getJob(1)!.priority).toBe(0);
    expect(c.slaim.store.getUser("bob")!.quotaCores).toBeNull();
    expect(c.slaim.store.getParams().slowStartTasks).toBe(2);
    expect((await c.api("alice", "GET", "/api/agent/runs")).body[0].changes).toEqual([]);
  });

  it("offers the model no tool that places tasks, runs commands or reads files", async () => {
    const model = scripted(say("Nothing to do."));
    const c = testCluster({ model });
    await c.api("alice", "POST", "/api/sessions", { text: "hello" });
    await c.slaim.policy.idle();
    const tools = (model.doGenerateCalls[0]!.tools ?? []).map((t) => t.name).sort();
    expect(tools).toEqual([
      "cancel_job", "cancel_reservation", "cancel_wakeup", "create_reservation", "end_session", "hold_job", "list_jobs", "pause_machine", "query_job", "query_session", "query_state",
      "release_jobs", "resolve_session", "resume_machine", "schedule_wakeup", "send_message", "set_global_note", "set_job_machines", "set_job_priority", "set_machine_note", "set_machine_preference", "set_scheduler_params", "set_user_quota",
    ]);
  });

  it("wakes on a job's first failed task only, and records a failing run", async () => {
    const c = testCluster({ model: scripted(release(1), say("Released."), new Error("model unavailable")) });
    await c.addMachine("m1");
    await c.api("alice", "POST", "/api/jobs", job(2));
    await c.slaim.policy.idle();
    await c.slaim.dispatcher.settled();
    c.executor.finish(dir("1-0"), 2);
    await c.tick();
    await c.slaim.policy.idle();
    c.executor.finish(dir("2-0"), 2);
    await c.tick();
    await c.slaim.policy.idle();
    const runs = (await c.api("alice", "GET", "/api/agent/runs")).body;
    expect(runs).toHaveLength(2); // the next attempt comes after a pause
    expect(runs[0].events).toMatchObject([{ type: "task_finished", taskId: 1, exitCode: 2 }]);
    expect(runs[0].error).toContain("model unavailable");
  });

  it("on shutdown, places and sends no more tasks, stops a running agent, and waits for the starts already sent", async () => {
    const model = new MockLanguageModelV4({ doGenerate: () => new Promise(() => {}) }); // thinks for ever, and heeds no signal
    let on = false; // at first, so that the jobs need not wait for the agent
    const c = testCluster({ agentModel: () => (on ? model : null) });
    await c.addMachine("m1");
    c.slaim.store.setUserQuota("alice", 0.5); // alice's job cannot start until the agent lifts this
    await c.api("alice", "POST", "/api/jobs", job(1));
    const realStart = c.executor.startTask.bind(c.executor);
    const gate = () => {
      let open!: () => void;
      return { opened: new Promise<void>((r) => (open = r)), open };
    };
    const [answer, session] = [gate(), gate()];
    c.executor.startTask = async (target, spec, stillWanted) => {
      if (spec.runDir === dir("2-0", 2, "bob")) {
        const sent = await realStart(target, spec, stillWanted); // sent at once; the answer takes its time
        await answer.opened;
        return sent;
      }
      await session.opened; // waits for a free session to the worker
      return realStart(target, spec, stillWanted);
    };
    await c.api("bob", "POST", "/api/jobs", job(1)); // task 2: its start command is sent
    await c.api("bob", "POST", "/api/jobs", job(1, { tasks: [{ command: "./other" }] })); // task 3: its start is queued
    on = true;
    c.slaim.policy.settingsChanged();
    await c.api("alice", "POST", "/api/sessions", { text: "please lift my quota" });

    await vi.waitFor(() => expect(model.doGenerateCalls).toHaveLength(1));
    const stopped = c.slaim.stop(); // the agent is still thinking; must not close the database under the start
    session.open();
    await vi.waitFor(() => expect(c.slaim.store.listAgentRuns({ limit: 10 })).toMatchObject([{ error: INTERRUPTED }]));
    answer.open();
    await stopped;

    const steps = [call(["set_user_quota", { user: "alice", maxCores: null, reason: "lift the limit" }]), say("Lifted.")];
    const again = testCluster({ dataDir: c.dataDir, executor: c.executor, model: scripted(...steps) });
    // The start already sent was awaited and confirmed before the database closed.
    expect(again.slaim.store.getTask(2)!).toMatchObject({ state: "running", machine: "m1" });
    expect(again.slaim.store.getTask(2)!.startedAt).not.toBeNull();
    // The queued start was never sent (its task could not have fetched inputs): the task waits again.
    expect(again.slaim.store.getTask(3)!).toMatchObject({ state: "pending", machine: null, attempt: 1 });
    expect(c.executor.task(dir("3-0", 3, "bob"))).toBeUndefined();
    expect(again.slaim.store.pendingKills("m1")).toEqual([]);
    expect(again.slaim.store.getTask(1)!.state).toBe("pending");
    // What the agent was asked still waits for it: the next head's agent does it, and the task starts.
    expect(again.slaim.store.listAgentRuns({ limit: 10 })).toMatchObject([{ attempt: 1, error: INTERRUPTED }]);
    again.slaim.policy.start();
    await again.slaim.policy.idle();
    expect(again.slaim.store.getUser("alice")!.quotaCores).toBeNull();
    await again.tick();
    expect(again.slaim.store.getTask(1)!).toMatchObject({ state: "running", machine: "m1" });
    expect(again.slaim.store.getTask(3)!).toMatchObject({ state: "running", machine: "m1" });
    expect(c.executor.task(dir("3-1", 3, "bob"))).toBeDefined();
    await again.slaim.stop();
  });

  it("picks up sessions that were open when the head stopped", async () => {
    const first = testCluster();
    await first.api("alice", "POST", "/api/sessions", { text: "left over" });
    await first.slaim.stop();
    const model = scripted(call(["resolve_session", { sessionId: 1, status: "declined", reason: "cannot do that" }]), say("Declined."));
    const second = testCluster({ dataDir: first.dataDir, model });
    second.slaim.start();
    await second.slaim.policy.idle();
    expect((await second.api("alice", "GET", "/api/sessions/1")).body).toMatchObject({ status: "declined", resolution: "cannot do that" });
    await second.slaim.stop();
  });
});
