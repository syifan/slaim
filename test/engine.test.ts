import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { Store, type AgentEvent } from "../src/db.ts";
import { PolicyEngine, SOON_MS, type AgentRunner, type Gaps } from "../src/policy/engine.ts";
import { urgency, type PolicyEvent } from "../src/policy/events.ts";
import { anySize, newJob, tempDir, testCluster } from "./helpers.ts";

/** When the policy agent runs: what starts a run, how soon, and with which events. */

const MINUTE = 60_000;
const finished: PolicyEvent = { type: "tasks_finished", jobId: 1, machine: "m1", succeeded: 1, failed: 0, cancelled: 0 };
const added: PolicyEvent = { type: "tasks_queued", jobId: 1, tasks: 1 };
const lost: PolicyEvent = { type: "tasks_lost", jobId: 1, machine: "m1", tasks: 1 };
const note: PolicyEvent = { type: "global_note_changed" };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** An engine with an agent that takes no time: `runs` tells when each run began, in minutes from the start of the test, and what it was given. */
function engine(options: { store?: Store; gaps?: () => Gaps; retry?: { pausesMs: number[]; roundPauseMs: number } } = {}) {
  const store = options.store ?? new Store(join(tempDir(), "slaim.db"));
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
    retry: options.retry,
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
    policy.emit(lost);
    await pass(0.7);
    expect(runs).toHaveLength(2);
    await pass(0.05);
    expect(runs[2]).toEqual([11, "tasks_finished", "tasks_lost"]); // the more urgent one takes the other along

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
    policy.emit(lost);
    await pass(0);
    expect(runs).toEqual([[0, "global_note_changed"], [5, "tasks_lost"]]);
  });

  it("no later for an event that is less urgent than one that waits", async () => {
    const { policy, runs } = engine();
    policy.emit(note);
    await pass(0);
    policy.emit(lost);
    policy.emit(finished);
    await pass(1);
    expect(runs[1]).toEqual([1, "tasks_lost", "tasks_finished"]);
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
    policy.emit(lost);
    await pass(1.9);
    expect(runs).toHaveLength(2);
    await pass(0.1);
    expect(runs[2]).toEqual([13, "tasks_lost"]);
    await pass(1);
    policy.emit(note);
    await pass(2);
    expect(runs[3]).toEqual([16, "global_note_changed"]);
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
    const { policy, runs, agent } = engine({ retry: { pausesMs: [2 * MINUTE, 3 * MINUTE], roundPauseMs: 60 * MINUTE } });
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
    policy.emit(lost);
    policy.emit(note);
    await pass(30);
    expect(runs).toHaveLength(1);
    agent.on = true;
    policy.settingsChanged();
    await pass(0);
    expect(runs[1]!.slice(0, 3)).toEqual([32, "tasks_finished", "tasks_lost"]);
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

describe("while the main provider can only fail", () => {
  /** Its attempts find out the first time, as with the limit of a ChatGPT plan; from then on it is `unusable` until that is changed. */
  function limited(providers: ("main" | "backup")[]) {
    const store = new Store(join(tempDir(), "slaim.db"));
    store.createJob(newJob(1));
    const start = performance.now();
    const runs: [minute: number, provider: string, ...events: string[]][] = [];
    const main = { spent: true, unusable: false };
    const runners = (): AgentRunner[] =>
      providers.map((provider) =>
        Object.assign(async (events: AgentEvent[]) => {
          runs.push([Math.round(((performance.now() - start) / MINUTE) * 100) / 100, provider, ...events.map((e) => e.event.type)]);
          const id = store.startAgentRun({ eventIds: events.map((e) => e.id), provider, model: "m", instructions: "", prompt: "" });
          const fails = provider === "main" && main.spent;
          main.unusable = main.spent;
          store.finishAgentRun(id, fails ? { error: "the limit was reached" } : { summary: "Done." });
          return !fails;
        }, { unusable: provider === "main" && main.unusable }));
    const policy = new PolicyEngine(store, runners, { redact: (x) => x, gaps: () => ({ soon: SOON_MS, routine: 60 * MINUTE }) });
    return { policy, runs, main };
  }

  it("the backup's attempt follows at once, and later runs are its own and come as often as ever", async () => {
    const { policy, runs, main } = limited(["main", "backup"]);
    policy.emit(finished);
    await pass(0);
    expect(runs).toEqual([[0, "main", "tasks_finished"], [0, "backup", "tasks_finished"]]);
    await pass(5);
    policy.emit(finished);
    await pass(54);
    expect(runs).toHaveLength(2);
    await pass(1);
    expect(runs[2]).toEqual([60, "backup", "tasks_finished"]);
    policy.emit(note);
    await pass(0);
    expect(runs[3]).toEqual([60, "backup", "global_note_changed"]);
    main.spent = main.unusable = false;
    await pass(10);
    policy.emit(note);
    await pass(100);
    expect(runs.slice(4)).toEqual([[70, "main", "global_note_changed"]]);
  });

  it("without a backup the attempts follow the pauses between them, neither faster nor put off by the interval", async () => {
    const { policy, runs, main } = limited(["main"]);
    policy.emit(finished);
    await pass(25);
    policy.emit(finished); // joins what waits, and hurries nothing
    await pass(5);
    const minutes = [0, 0.17, 1.17, 11.17, 11.33, 12.33, 22.33, 22.5, 23.5];
    expect(runs.map(([at]) => at)).toEqual(minutes);
    main.spent = main.unusable = false;
    await pass(3.4);
    expect(runs).toHaveLength(minutes.length);
    await pass(0.1);
    expect(runs.at(-1)).toEqual([33.5, "main", "tasks_finished", "tasks_finished"]);
    await pass(100);
    expect(runs).toHaveLength(minutes.length + 1);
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
    c.slaim.store.setParams({ slowStartTasks: 1000 });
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

  it("that is empty makes added tasks more urgent, if the machine takes any", async () => {
    const c = await cluster();
    const { store } = c.slaim;
    const how = (event: PolicyEvent) => urgency(event, () => store.someQueueIsEmpty());
    expect(how(added)).toBe("soon");
    expect(how(finished)).toBe("routine");
    const id = store.createJob(newJob(2));
    for (const machine of ["m1", "m2"]) store.enqueue({ machine, jobId: id, count: 1, fit: anySize });
    expect(how(added)).toBe("routine");
    const [t] = store.listTasks({ machine: "m2", limit: 1 });
    store.startTask(t!.id);
    expect(how(added)).toBe("soon");
    store.updateMachine("m2", { draining: true });
    expect(how(added)).toBe("routine");
  });
});
