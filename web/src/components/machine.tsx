/** What the pages that show machines share. */
import { withQuery } from "../api/client.ts";
import { SAMPLE_MS, useApiQuery } from "../api/hooks.ts";
import type { Machine, MachineHistory, MachineUse } from "../api/types.ts";
import type { CapacityData } from "./charts.tsx";

export const MACHINES = "/api/machines";
/** What a change of a machine makes stale: its state shows on the Cluster page, in the job lists and in the task lists. */
export const MACHINE_CHANGED = [MACHINES, "/api/jobs", "/api/tasks", "/api/cluster"];

/** A machine's page. Names are letters, digits, "_", "." and "-", and not "." or "..", so they go into an address as they are. */
export const machinePath = (name: string): string => `/machines/${name}`;

export const statusOf = (m: Machine): string => (m.status !== "ready" ? m.status : m.draining ? "draining" : "ready");

/**
 * A machine's use now, as the history has it for earlier times. What it
 * measured is of the whole machine, other processes than slaim's included.
 * An unreachable machine has not answered a poll for a while, and an unprobed
 * one is not polled, so what they measured last is not shown.
 */
export function currentUse(m: Machine): MachineUse {
  const measured = m.status !== "unreachable" && m.status !== "unprobed";
  return {
    usedCores: m.usedCores,
    scheduledMemoryMb: m.scheduledMemoryMb,
    load1: measured ? m.load1 : null,
    memoryInUseMb: measured && m.memoryMb !== null && m.freeMemoryMb !== null ? m.memoryMb - m.freeMemoryMb : null,
  };
}

/** The use of all machines over the last `hours`, or of one. Read a little more often than it is sampled, so that the latest sample is never two intervals old, which would look like a gap. */
export const useMachineHistory = (hours: number, machine?: string) => useApiQuery<MachineHistory>(withQuery(`${MACHINES}/history`, { hours, machine }), { poll: 0.8 * SAMPLE_MS });

/**
 * A machine's cores and memory over the last `hours`, ending with what the
 * machine list says of it now. The head's clock may be ahead of this one:
 * samples from now on are left out, so that the last time is that of now alone.
 */
export function capacityOver(m: Machine, history: MachineHistory | undefined, hours: number): { cores: CapacityData; memory: CapacityData } {
  const to = Date.now();
  // Only its own entry: a machine may be named "constructor", which every object answers to.
  const past = history && Object.hasOwn(history.machines, m.name) ? history.machines[m.name] : undefined;
  const at = past ? history!.at.filter((t) => t < to) : [];
  const now = currentUse(m);
  const values = (key: keyof MachineUse) => [...(past?.[key].slice(0, at.length) ?? []), now[key]];
  const window = { times: [...at, to], from: to - hours * 3_600_000, to, sampleMs: SAMPLE_MS };
  return {
    cores: { ...window, scheduled: values("usedCores"), measured: values("load1"), total: m.capacity.cores },
    memory: { ...window, scheduled: values("scheduledMemoryMb"), measured: values("memoryInUseMb"), total: m.capacity.memoryMb },
  };
}
