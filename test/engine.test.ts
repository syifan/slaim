import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { Store, type AgentEvent } from "../src/db.ts";
import { PolicyEngine, SOON_MS, type AgentRunner, type Gaps } from "../src/policy/engine.ts";
import { urgency, type PolicyEvent } from "../src/policy/events.ts";
import { anySize, newJob, tempDir, testCluster, withoutBriefings } from "./helpers.ts";

/** When the policy agent runs: what starts a run, how soon, and with which events. */

const MINUTE = 60_000;
const finished: PolicyEvent = { type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 1, failed: 0, cancelled: 0 };
const added: PolicyEvent = { type: "tasks_queued", jobId: 1, tasks: 1 };
const ready: PolicyEvent = { type: "machine_changed", machine: "m1", status: "ready" };
const note: PolicyEvent = { type: "global_note_changed" };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** An engine with an agent that takes no time: `runs` tells when each run began, in minutes from the start of the test, and what it was given. */
function engine(options: { store?: Store; gaps?: () => Gaps; pausesMs?: number[] } = {}) {
  const store = options.store ?? new Store(join(tempDir(), "slaim.db"));
  if (!options.store) withoutBriefings(store);
  if (!store.getJob(1)) store.createJob(newJob(1));
  const start = performance.now();
  const runs: [minute: number, ...events: string[]][] = [];
  const agent = {
    on: true,
    /** What a run does before it ends; it fails if this throws. */
    act: (() => {}) as () => void | Promise<void>,
  };
  const run = async (events: AgentEvent[]) => {
    runs.push([(performance.now() - start) / MINUTE, ...events.map((e) => e.event.type)]);
    const id = store.startAgentRun({ eventIds: events.map((e) => e.id), provider: "p", model: "m", instructions: "", prompt: "" });
    try {
      await agent.act();
      store.finishAgentRun(id, { summary: "Done." });
      return true;
    } catch (e) {
      store.finishAgentRun(id, { error: String(e) });
      return false;
    }
  };
  const policy = new PolicyEngine(store, () => (agent.on ? [run] : []), {
    redact: (x) => x,
    pausesMs: options.pausesMs,
    gaps: options.gaps ?? (() => ({ soon: SOON_MS, routine: 10 * MINUTE })),
  });
  return { store, policy, runs, agent };
}
const pass = (minutes: number) => vi.advanceTimersByTimeAsync(minutes * MINUTE);

describe("a run starts", () => {
  it("at once for any event after a quiet time", async () => {
    const { policy, runs } = engine();
    policy.emit(finished);
    await pass(0);
    await pass(12);
    policy.emit(finished);
    await pass(0);
    expect(runs).toEqual([[0, "tasks_finished"], [12, "tasks_finished"]]);
  });

  it("at once, soon or after the interval, counted from when the last run began, and takes all that waits", async () => {
    const { policy, runs } = engine();
    policy.emit(note);
    await pass(3);
    policy.emit(finished);
    await pass(2);
    policy.emit(finished);
    policy.emit(added);
    await pass(4.9);
    expect(runs).toHaveLength(1);
    await pass(0.1);
    expect(runs).toEqual([[0, "global_note_changed"], [10, "tasks_finished", "tasks_queued"]]);

    await pass(0.25);
    policy.emit(finished);
    policy.emit(ready);
    await pass(0.7);
    expect(runs).toHaveLength(2);
    await pass(0.05);
    expect(runs[2]).toEqual([11, "tasks_finished", "machine_changed"]); // the more urgent one takes the other along

    policy.emit(finished);
    await pass(0.5);
    policy.emit(note);
    await pass(0);
    expect(runs[3]).toEqual([11.5, "tasks_finished", "global_note_changed"]);
    await pass(100);
    expect(runs).toHaveLength(4); // nothing is left over
  });

  it("at once for a soon event if the last run began longer than a minute ago", async () => {
    const { policy, runs } = engine();
    policy.emit(note);
    await pass(5);
    policy.emit(ready);
    await pass(0);
    expect(runs).toEqual([[0, "global_note_changed"], [5, "machine_changed"]]);
  });

  it("no later for an event that is less urgent than one that waits", async () => {
    const { policy, runs } = engine();
    policy.emit(note);
    await pass(0);
    policy.emit(ready);
    policy.emit(finished);
    await pass(1);
    expect(runs[1]).toEqual([1, "machine_changed", "tasks_finished"]);
  });

  it("after the present one, at once or when it is due, for what comes during it", async () => {
    const { policy, runs, agent } = engine();
    const waits = () => new Promise<void>((resolve) => setTimeout(resolve, 3 * MINUTE));
    agent.act = waits;
    policy.emit(note);
    await pass(1);
    policy.emit(finished);
    await pass(8); // the run ended at 3
    expect(runs).toHaveLength(1);
    await pass(1);
    expect(runs[1]).toEqual([10, "tasks_finished"]);
    await pass(1);
    policy.emit(ready);
    await pass(1.9);
    expect(runs).toHaveLength(2);
    await pass(0.1);
    expect(runs[2]).toEqual([13, "machine_changed"]);
    await pass(1);
    policy.emit(note);
    await pass(2);
    expect(runs[3]).toEqual([16, "global_note_changed"]);
  });

  it("not for a job's tasks that wait for a briefing, but once they have one: at once for a person's, else after the interval", async () => {
    const store = new Store(join(tempDir(), "slaim.db"));
    const { policy, runs } = engine({ store });
    const [task] = store.listTasks({ jobId: 1, limit: 1 });
    policy.emit({ type: "job_submitted", jobId: 1, sessionId: 1, user: "alice", intent: "" });
    policy.emit(added);
    await pass(30);
    expect(runs).toEqual([]);
    store.addBriefing(1, { runId: store.startAgentRun({ eventIds: [], briefs: 1, provider: "p", model: "m", instructions: "", prompt: "" }), at: Date.now(), estimate: "", notes: [], tasks: [{ taskId: task!.id, attempt: 0, kind: "x", memoryMb: 100, basis: "kind" }] });
    const briefed: PolicyEvent = { type: "tasks_briefed", jobId: 1, tasks: 1 };
    policy.emit(briefed);
    await pass(0);
    expect(runs).toEqual([[30, "job_submitted", "tasks_queued", "tasks_briefed"]]);

    await pass(0.5);
    policy.emit(briefed);
    await pass(0.5);
    expect(runs[1]).toEqual([31, "tasks_briefed"]);
    store.upsertUser("alice", false);
    store.addSourceJob(store.addSource({ user: "alice", name: "s", url: "http://s", token: "t" }), "j", 1);
    policy.emit(briefed);
    await pass(9.9);
    expect(runs).toHaveLength(2);
    await pass(0.1);
    expect(runs[2]).toEqual([41, "tasks_briefed"]);
  });

  it("only by what people do, a wake-up that is due, new room on machines and a person's tasks sooner than after the interval", () => {
    const store = new Store(join(tempDir(), "slaim.db"));
    withoutBriefings(store);
    store.createJob(newJob(1));
    const how = (...events: PolicyEvent[]) => [...new Set(events.map((e) => urgency(e, store)))];
    const ids = { jobId: 1, machine: "m1", tasks: 1 };
    expect(how(note, { type: "machine_note_changed", machine: "m1" }, { type: "job_submitted", jobId: 1, sessionId: 1, user: "alice", intent: "" })).toEqual(["now"]);
    expect(how(ready, { type: "tasks_briefed", ...ids })).toEqual(["soon"]);
    expect(how(added, finished, { type: "queue_empty", machine: "m1" }, { type: "tasks_lost", ...ids }, { type: "tasks_returned", ...ids })).toEqual(["routine"]);
  });

  it("at once with what one run could not take", async () => {
    const { policy, runs, store } = engine();
    policy.emit(note);
    await pass(1);
    for (let i = 0; i < 205; i++) store.addAgentEvent({ type: "machine_changed", machine: `m${i}`, status: "ready" });
    policy.emit(finished);
    await pass(9);
    expect(runs.map(([at, ...events]) => [at, events.length])).toEqual([[0, 1], [10, 100], [10, 100], [10, 6]]);
    await pass(100);
    expect(runs).toHaveLength(4);
  });

  it("after the pause, and not before, once an attempt has failed, whatever comes meanwhile", async () => {
    const { policy, runs, agent } = engine({ pausesMs: [2 * MINUTE, 3 * MINUTE] });
    vi.spyOn(console, "error").mockImplementation(() => {});
    agent.act = () => Promise.reject(new Error("unavailable"));
    policy.emit(finished);
    await pass(1);
    policy.emit(note);
    await pass(0.9);
    expect(runs).toHaveLength(1);
    await pass(0.1);
    expect(runs[1]).toEqual([2, "tasks_finished", "global_note_changed"]); // though little urgent and within the interval
    agent.act = () => {};
    await pass(3);
    expect(runs[2]).toEqual([5, "tasks_finished", "global_note_changed"]);
    policy.emit(finished);
    await pass(9);
    expect(runs).toHaveLength(3);
    await pass(1);
    expect(runs[3]).toEqual([15, "tasks_finished"]);
  });

  it("at once with what waited, when the head starts and when the agent's settings change", async () => {
    const first = engine();
    first.policy.emit(note);
    await pass(1);
    first.policy.emit(finished);
    await first.policy.stop();
    await pass(20);
    expect(first.runs).toHaveLength(1);

    const second = engine({ store: first.store });
    await pass(1);
    expect(second.runs).toEqual([]); // not before the start
    second.policy.start();
    await pass(0);
    expect(second.runs).toMatchObject([[1, "tasks_finished", "job_submitted"]]);

    second.policy.emit(finished);
    await pass(1);
    second.policy.settingsChanged();
    await pass(0);
    expect(second.runs[1]).toEqual([2, "tasks_finished"]);
    second.policy.settingsChanged();
    await pass(100);
    expect(second.runs).toHaveLength(2); // nothing waited
  });

  it("only while the agent is on, and at once when it is turned on again", async () => {
    const { policy, runs, agent } = engine();
    policy.emit(note);
    await pass(1);
    policy.emit(finished);
    agent.on = false;
    policy.settingsChanged();
    await pass(1);
    policy.emit(ready);
    policy.emit(note);
    await pass(30);
    expect(runs).toHaveLength(1);
    agent.on = true;
    policy.settingsChanged();
    await pass(0);
    expect(runs[1]!.slice(0, 3)).toEqual([32, "tasks_finished", "machine_changed"]);
  });

  it("by the interval as it is set when the event comes", async () => {
    let routine = 30 * MINUTE;
    const { policy, runs } = engine({ gaps: () => ({ soon: SOON_MS, routine }) });
    policy.emit(note);
    await pass(1);
    policy.emit(finished);
    await pass(28);
    expect(runs).toHaveLength(1);
    await pass(1);
    expect(runs).toHaveLength(2);
    routine = 2 * MINUTE;
    policy.emit(finished);
    await pass(2);
    expect(runs[2]).toEqual([32, "tasks_finished"]);
  });

  it("when it is due, also if the clock was set back", async () => {
    const { policy, runs } = engine();
    policy.emit(note);
    await pass(1);
    vi.setSystemTime(Date.now() - 1000 * MINUTE);
    policy.emit(finished);
    await pass(9);
    expect(runs[1]).toEqual([10, "tasks_finished"]);
  });
});

describe("the agent's models", () => {
  interface Model {
    name: string;
    /** Its attempts fail. */
    down?: boolean;
    /** Its attempts find out that it is of no use for a while, as with the limit of a ChatGPT subscription: it is `unusable` from then on. */
    spent?: boolean;
    unusable?: boolean;
  }
  /** An engine with these models, which can be changed on the way: `runs` tells when each attempt began, in minutes from the start of the test, and with which one. */
  function engineOf(...models: Model[]) {
    const store = new Store(join(tempDir(), "slaim.db"));
    store.createJob(newJob(1));
    const start = performance.now();
    const runs: [minute: number, model: string][] = [];
    const attempt = async (model: Model, events: AgentEvent[]) => {
      runs.push([Math.round(((performance.now() - start) / MINUTE) * 100) / 100, model.name]);
      const id = store.startAgentRun({ eventIds: events.map((e) => e.id), provider: "p", model: model.name, instructions: "", prompt: "" });
      if (model.spent) model.unusable = true;
      const fails = model.down || model.spent;
      store.finishAgentRun(id, fails ? { error: "down" } : { summary: "Done." });
      return !fails;
    };
    const runners = (): AgentRunner[] => models.map((m) => Object.assign((events: AgentEvent[]) => attempt(m, events), { unusable: m.unusable ?? false }));
    const policy = new PolicyEngine(store, runners, { redact: (x) => x, gaps: () => ({ soon: SOON_MS, routine: 60 * MINUTE }) });
    return { policy, runs, models };
  }
  const names = (runs: [number, string][]) => runs.map(([, name]) => name).join("");

  it("are tried from the first to the last at once, and again after 10 s, 1 min and then every 10 min, for ever", async () => {
    const { policy, runs } = engineOf({ name: "a", down: true }, { name: "b", down: true }, { name: "c", down: true });
    policy.emit(note);
    await pass(35);
    expect(names(runs)).toBe("abc".repeat(6));
    expect(runs.map(([at]) => at)).toEqual([0, 0.17, 1.17, 11.17, 21.17, 31.17].flatMap((at) => [at, at, at]));
  });

  it("begin with the first one again after a success, and the pauses with the shortest", async () => {
    const { policy, runs, models } = engineOf({ name: "a", down: true }, { name: "b", down: true });
    policy.emit(note);
    await pass(1);
    models[1]!.down = false;
    await pass(1);
    expect(runs).toEqual([[0, "a"], [0, "b"], [0.17, "a"], [0.17, "b"], [1.17, "a"], [1.17, "b"]]);
    policy.emit(note);
    models[1]!.down = true;
    await pass(0.2);
    expect(runs.slice(6)).toEqual([[2, "a"], [2, "b"], [2.17, "a"], [2.17, "b"]]);
    models[0]!.down = false;
    await pass(1);
    policy.emit(note);
    await pass(0);
    expect(runs.slice(10)).toEqual([[3.17, "a"], [3.2, "a"]]);
  });

  it("are passed over while they can only fail, and later runs come as often as ever", async () => {
    const { policy, runs, models } = engineOf({ name: "a", spent: true }, { name: "b" });
    policy.emit(finished);
    await pass(5);
    expect(runs).toEqual([[0, "a"], [0, "b"]]);
    policy.emit(finished);
    await pass(54);
    expect(runs).toHaveLength(2);
    await pass(1);
    policy.emit(note);
    await pass(10);
    expect(runs.slice(2)).toEqual([[60, "b"], [60, "b"]]);
    models[0] = { name: "a" };
    policy.emit(note);
    await pass(100);
    expect(runs.slice(4)).toEqual([[70, "a"]]);
  });

  it("are passed over in the middle and at the end of the list too: the round ends with the last that can be used", async () => {
    const { policy, runs, models } = engineOf({ name: "a", down: true }, { name: "b", spent: true }, { name: "c", down: true }, { name: "d", spent: true });
    policy.emit(note);
    await pass(1.5);
    expect(names(runs)).toBe("abcd" + "ac" + "ac");
    expect(runs[4]).toEqual([0.17, "a"]);
    models[1] = { name: "b", down: true };
    await pass(10);
    expect(names(runs.slice(8))).toBe("abc");
  });

  it("each have their turn if none can be used, after the same pauses, neither faster nor put off by the interval", async () => {
    const { policy, runs, models } = engineOf({ name: "a", spent: true }, { name: "b", spent: true });
    policy.emit(finished);
    await pass(5);
    policy.emit(finished); // joins what waits, and hurries nothing
    await pass(10);
    expect(names(runs)).toBe("ab".repeat(4));
    expect(runs.at(-1)).toEqual([11.17, "b"]);
    models[1] = { name: "b" };
    await pass(6);
    expect(runs).toHaveLength(8);
    await pass(0.2);
    expect(runs.slice(8)).toEqual([[21.17, "b"]]);
    await pass(100);
    expect(runs).toHaveLength(9);
  });

  it("begin with the first one at once when the list changes, also during a pause, and the pauses with the shortest", async () => {
    const { policy, runs, models } = engineOf({ name: "a", down: true }, { name: "b", down: true });
    policy.emit(note);
    await pass(5);
    models.reverse();
    policy.settingsChanged();
    await pass(0.2);
    expect(names(runs)).toBe("ababab" + "baba");
    expect(runs.slice(6).map(([at]) => at)).toEqual([5, 5, 5.17, 5.17]);
    models.splice(0, 2, { name: "c" });
    policy.settingsChanged();
    await pass(100);
    expect(runs.slice(10)).toEqual([[5.2, "c"]]);
  });

  it("are tried from the first of the new list on, without a pause, after an attempt during which it changed", async () => {
    const { policy, runs, models } = engineOf({ name: "a", down: true }, { name: "b", down: true }, { name: "c", down: true });
    const [a] = models;
    // Its attempt ends only after the change.
    Object.defineProperty(a, "down", { get: () => (models[0] === a && (models.splice(0, 3, { name: "d", down: true }, { name: "e" }), policy.settingsChanged()), true) });
    policy.emit(note);
    await pass(100);
    expect(runs).toEqual([[0, "a"], [0, "d"], [0, "e"]]);
  });
});

describe("while events wait until they are due", () => {
  it("the engine is idle and not retrying, and stops at once", async () => {
    const { policy, runs, store } = engine();
    policy.emit(note);
    await policy.idle();
    policy.emit(finished);
    await policy.idle();
    expect(runs).toHaveLength(1);
    expect(policy.status).toEqual({ enabled: true, failing: null });
    await policy.stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(store.takeAgentEvents(10).map((e) => e.event)).toEqual([finished]);
  });
});

describe("a machine's queue", () => {
  const empties = (store: Store) => store.takeAgentEvents(100).flatMap((e) => (e.event.type === "queue_empty" ? [e.event.machine] : []));
  /** A head whose agent is off: the events are recorded, and no run takes them. */
  const cluster = async () => {
    vi.useRealTimers();
    const c = testCluster();
    await c.addMachine("m1", { cores: 2 });
    await c.addMachine("m2", { cores: 2 });
    return c;
  };

  it("is told of when its last task starts while others wait in the global queue, once", async () => {
    const c = await cluster();
    const { store } = c.slaim;
    const id = store.createJob(newJob(6));
    c.enqueue(id, "m1", 3);
    await c.slaim.dispatcher.settled();
    expect(empties(store)).toEqual([]); // one waits still
    const running = store.runningTasks("m1");
    store.finishTask(running[0]!.id, 0);
    c.slaim.dispatcher.schedule();
    expect(empties(store)).toEqual(["m1"]);
    c.slaim.dispatcher.schedule();
    store.finishTask(running[1]!.id, 0);
    c.slaim.dispatcher.schedule();
    expect(empties(store)).toEqual(["m1"]); // still that one
    c.enqueue(id, "m1", 1);
    c.enqueue(id, "m2", 1);
    expect(empties(store)).toEqual(["m1", "m2"]); // two of a machine are one
  });

  it("is not told of when nothing is left to put in it, or only tasks of jobs that their owners hold", async () => {
    const c = await cluster();
    const { store } = c.slaim;
    store.createJob(newJob(3, { held: true }));
    const id = store.createJob(newJob(2));
    c.enqueue(id, "m1", 2);
    expect(store.runningTasks("m1")).toHaveLength(2);
    expect(empties(store)).toEqual([]);
  });

  it("is not told of when the agent takes its tasks back", async () => {
    const c = await cluster();
    const { store } = c.slaim;
    const id = store.createJob(newJob(4));
    store.enqueue({ machine: "m1", jobId: id, count: 4, fit: anySize });
    store.dequeue({ machine: "m1" });
    c.slaim.dispatcher.schedule();
    expect(store.runningTasks()).toEqual([]);
    expect(empties(store)).toEqual([]);
  });
});
