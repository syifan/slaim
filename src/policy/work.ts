import type { Store } from "../db.ts";
import { schedulerInput } from "../dispatcher.ts";
import { learntMemory, runningUsage, type Resources } from "../scheduler.ts";

/** What a machine has to do: its running tasks and those in its queue. */
export interface Work {
  /** For how long that keeps the machine busy, as far as the tasks' durations can be expected. */
  minutes: number;
  /** Tasks of which nothing tells how long they take: they are not in `minutes`. */
  tasksWithoutEstimate: number;
}

/** Minutes as the agent is shown them: three digits, also for tasks of a few seconds. */
export const minutes = (ms: number): number => Number((ms / 60_000).toPrecision(3));

/**
 * How much work each machine has. A task's share of a resource is how long it
 * takes times what it needs of what the machine has; the tasks' shares add
 * up, and the resource of which most is taken tells the minutes: cores, GPUs,
 * or the memory the dispatcher books. Of a running task what is left counts,
 * nothing once it takes longer than expected. A rough figure, as if the tasks
 * filled the machine without gaps: a task that needs one of many cores counts
 * as few minutes, however long it runs.
 */
export function work(store: Store, now = Date.now()): Map<string, Work> {
  const input = schedulerInput(store, now);
  const memory = learntMemory(input);
  const booked = runningUsage(input, memory);
  const expected = store.expectedDurations();
  const machines = new Map(input.machines.map((m) => [m.name, { capacity: m.capacity, ms: { cores: 0, memoryMb: 0, gpus: 0 }, tasksWithoutEstimate: 0 }]));
  const add = (machine: string, need: Resources, ms: number | null) => {
    const m = machines.get(machine);
    if (!m) return;
    if (ms === null) return void m.tasksWithoutEstimate++;
    for (const r of ["cores", "memoryMb", "gpus"] as const) if (m.capacity[r] > 0) m.ms[r] += (ms * need[r]) / m.capacity[r];
  };
  for (const t of input.running) {
    const ms = expected.get(t.id) ?? null;
    add(t.machine, booked.get(t.id)!, ms === null ? null : Math.max(ms - (t.startedAt === null ? 0 : now - t.startedAt), 0));
  }
  for (const t of input.pending) add(t.machine, { ...t.declared, memoryMb: memory.bookedMb(t) }, expected.get(t.id) ?? null);
  return new Map([...machines].map(([name, { ms, tasksWithoutEstimate }]) => [name, { minutes: minutes(Math.max(...Object.values(ms))), tasksWithoutEstimate }]));
}
