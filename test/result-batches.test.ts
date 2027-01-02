import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { MAX_FILES, MAX_RESULT_BYTES, readBatch } from "../src/executor/results.ts";
import type { Target } from "../src/executor/types.ts";
import { collect, type Attempt, type Report } from "../src/source-results.ts";
import { LocalExecutor } from "./local-executor.ts";

const signal = new AbortController().signal;
const target: Target = {
  host: "login", user: "ada", port: null, workDir: "slaim",
  transfer: { cluster: "hpc", owner: "alice", host: "data", port: 2222, limit: 1 },
};
const requests = (...names: string[]) => names.map((name) => ({ runDir: "1-0", name }));

describe("one remote result command", () => {
  it("reads binary, empty and quoted paths, skips missing and oversized files and stops at the byte limit", async () => {
    const executor = new LocalExecutor();
    const folder = executor.dir("1-0");
    mkdirSync(folder, { recursive: true });
    const binary = Buffer.from([0, 1, 10, 255, 0]);
    const name = "a '$HOME' $(false)";
    writeFileSync(join(folder, name), binary);
    writeFileSync(join(folder, "empty"), "");
    writeFileSync(join(folder, "big"), Buffer.alloc(MAX_RESULT_BYTES + 1));
    writeFileSync(join(folder, "full"), Buffer.alloc(MAX_RESULT_BYTES));
    const files = requests("big", "absent", name, "empty", "full");
    expect(await executor.readResults(target, files, signal)).toEqual(["large", "missing", binary, Buffer.alloc(0)]);
    const [last] = await executor.readResults(target, files.slice(4), signal);
    expect(last).toHaveLength(MAX_RESULT_BYTES);
    await expect(executor.readResults(target, Array(MAX_FILES + 1).fill(files[0]), signal)).rejects.toThrow("number");
  });

  it("starts the two-minute read deadline only after a real shared transfer slot opens", async () => {
    const executor = new LocalExecutor();
    mkdirSync(executor.dir("1-0"), { recursive: true });
    writeFileSync(executor.dir("1-0/result"), "ok");
    const attempt: Attempt = {
      run: { id: 1, runId: "r", job: "j", taskId: 1, refusal: null, results: ["result"], state: "succeeded" },
      machine: "batch", giveUpAt: Date.now(), dir: "1-0", target, scope: "hpc",
    };
    const held = await executor.streamOf({ ...target, user: "other" }, "cat /dev/zero");
    const reports: Report[] = [];
    // AbortSignal.timeout uses Node's own clock. Drive those deadlines with the test clock instead.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const abort = new AbortController();
      setTimeout(() => abort.abort(), ms);
      return abort.signal;
    });
    try {
      const done = collect(executor, target, [attempt], signal, () => true, async (r) => { reports.push(r); });
      await vi.advanceTimersByTimeAsync(121_000);
      expect(reports).toHaveLength(0);
      expect(timer).not.toHaveBeenCalled();
      held.destroy();
      await done;
      expect(timer).toHaveBeenCalledWith(120_000);
      expect(reports).toMatchObject([{ files: { result: "b2s=" }, missing: {}, retry: false }]);
    } finally {
      held.destroy();
      timer.mockRestore();
      vi.useRealTimers();
    }
  });

  it("preserves completed results if the next file stalls until timeout", async () => {
    const abort = new AbortController();
    const result = await readBatch("slaim", requests("a", "b", "c"), abort.signal, async (script) => {
      const tag = /echo "([0-9a-f]{32})"/.exec(script)![1];
      const stream = new Readable({ read() {} });
      stream.push(Buffer.from(`ready\n0 2\nok${tag}\n1 3\nab`));
      setImmediate(() => abort.abort(new Error("timeout")));
      return stream;
    });
    expect(result).toEqual([Buffer.from("ok"), "retry"]);
  });

  it("keeps completed frames, discards a truncated file and never shifts a later file into its place", async () => {
    const files = requests("a", "b", "c");
    const read = (tail: string) => readBatch("slaim", files, signal, async (script) => {
      const tag = /echo "([0-9a-f]{32})"/.exec(script)![1];
      return Readable.from((async function* () {
        yield Buffer.from(`ready\n0 2\no`);
        yield Buffer.from(`k${tag}\n${tail}`);
        throw new Error("connection lost");
      })());
    });
    expect(await read("1 4\nabc")).toEqual([Buffer.from("ok"), "retry"]);
    expect(await read("2 missing\n")).toEqual([Buffer.from("ok"), "retry"]);
    expect(await read("1 1\nxNOT A TRAILER\n2 missing\n")).toEqual([Buffer.from("ok"), "retry"]);
    expect(await readBatch("slaim", files, signal, async () => { throw new Error("host unreachable"); })).toEqual(["retry", "retry", "retry"]);
  });
});
