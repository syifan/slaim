import { expect, test } from "vitest";
import { targetsFor } from "./GoTo.tsx";

test("a number is a job or a task; t12 only a task; other text a machine, then a search", () => {
  expect(targetsFor("  ", [])).toEqual([]);
  expect(targetsFor("#42", [])).toEqual([{ kind: "job", id: 42 }, { kind: "task", id: 42 }]);
  expect(targetsFor("t12", [])).toEqual([{ kind: "task", id: 12 }]);
  expect(targetsFor("task #12", [])).toEqual([{ kind: "task", id: 12 }]);
  // An exact name comes first.
  expect(targetsFor("epyc-1", ["epyc-10", "epyc-1", "gpu-1"])).toEqual([
    { kind: "machine", name: "epyc-1" },
    { kind: "machine", name: "epyc-10" },
    { kind: "search", text: "epyc-1" },
  ]);
  expect(targetsFor("cache sweep", ["epyc-1"])).toEqual([{ kind: "search", text: "cache sweep" }]);
});
