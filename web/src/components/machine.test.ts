import { expect, test, vi } from "vitest";
import { SAMPLE_MS } from "../api/hooks.ts";
import { busy } from "../test/machines.ts";
import { capacityOver } from "./machine.tsx";

test("a machine's use ends with what is so now, also when the head's clock is ahead", () => {
  const now = 1_800_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const history = {
      at: [now - SAMPLE_MS, now, now + SAMPLE_MS],
      machines: { "marin-1": { usedCores: [5, 6, 7], load1: [1, null, 3], scheduledMemoryMb: [10, 20, 30], memoryInUseMb: [1, 2, 3] } },
    };
    const m = busy(); // 2 cores and 20,480 MB scheduled, load 4.38, 18,432 MB in use
    const { cores, memory } = capacityOver(m, history, 6);
    expect(cores).toMatchObject({ times: [now - SAMPLE_MS, now], scheduled: [5, 2], measured: [1, 4.38], from: now - 6 * 3_600_000, to: now, total: 8 });
    expect(memory).toMatchObject({ times: [now - SAMPLE_MS, now], scheduled: [10, 20_480], measured: [1, 18_432], to: now, total: 24_576 });
    // Without history, or without any of this machine, now is all there is.
    for (const none of [undefined, { at: history.at, machines: {} }]) expect(capacityOver(m, none, 6).cores).toMatchObject({ times: [now], scheduled: [2], measured: [4.38] });
    // Nor is a name that every object answers to taken for samples.
    for (const name of ["constructor", "toString", "__proto__"]) expect(capacityOver(busy({ name }), { at: history.at, machines: {} }, 6).cores).toMatchObject({ times: [now], scheduled: [2], measured: [4.38] });
  } finally {
    clock.mockRestore();
  }
});
