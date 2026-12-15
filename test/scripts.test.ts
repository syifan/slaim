import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, it } from "vitest";
import { SshExecutor } from "../src/executor/ssh.ts";
import type { Target, TaskStatus } from "../src/executor/types.ts";
import { tempDir } from "./helpers.ts";

/**
 * Runs the worker scripts with the local `sh` instead of over SSH, in a
 * temporary home directory. This exercises the scripts on the OS the tests
 * run on (the Docker integration tests cover only Linux). Like sshd, it
 * gives every command its own session and process group.
 */
class LocalExecutor extends SshExecutor {
  home = tempDir();
  constructor() {
    super({ keyPath: "/dev/null", workDir: "slaim", controlDir: tempDir() });
  }
  protected override argv(): string[] {
    return ["perl", "-MPOSIX", "-e", "setsid(); exec @ARGV", "env", `HOME=${this.home}`, "sh"];
  }
}

const here: Target = { host: "localhost", port: null, user: "nobody" };

async function until(executor: SshExecutor, dir: string, done: (s: TaskStatus) => boolean): Promise<TaskStatus> {
  for (let i = 0; i < 100; i++) {
    const status = (await executor.poll(here, [dir], [])).tasks.get(dir)!;
    if (done(status)) return status;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`task ${dir} did not reach the expected state`);
}

describe("worker scripts on this machine", () => {
  it("probes the machine", async () => {
    const probe = await new LocalExecutor().probe(here);
    expect(probe.os).toBe(process.platform === "darwin" ? "macos" : "linux");
    expect(["x86_64", "arm64"]).toContain(probe.arch);
    expect(probe.cores).toBeGreaterThan(0);
    expect(probe.memoryMb).toBeGreaterThan(256);
    expect(probe.freeDiskMb).toBeGreaterThan(0);
    expect(probe.gpus).toBeGreaterThanOrEqual(0);
    expect(probe.missingTools).toEqual([]);
  });

  it("runs a task, captures its output and exit code, and serves its files", async () => {
    const executor = new LocalExecutor();
    await executor.startTask(here, {
      runDir: "7-0",
      // Quotes, a variable from the environment, a here-document and a subdirectory.
      command: `echo "it's $GREETING" && cat > note.txt <<EOF\nline one\nEOF\nmkdir -p out && echo data > out/result.csv; echo oops >&2; exit 3`,
      env: { GREETING: `hello 'world' "quoted" $HOME`, SLAIM_TASK_ID: "7" },
    });
    const status = await until(executor, "7-0", (s) => s.state === "exited");
    expect(status).toMatchObject({ state: "exited", exitCode: 3 });

    const read = async (path: string) => {
      const stream = await executor.readFile(here, "7-0", path);
      return stream && text(stream);
    };
    expect(await read("stdout")).toBe(`it's hello 'world' "quoted" $HOME\n`);
    expect(await read("stderr")).toBe("oops\n");
    expect(await read("out/result.csv")).toBe("data\n");
    expect(await read("missing")).toBeNull();
    expect(await executor.listFiles(here, "7-0")).toEqual([
      { path: "note.txt", size: 9 },
      { path: "out/result.csv", size: 5 },
      { path: "stderr", size: 5 },
      { path: "stdout", size: 34 },
    ]);
    expect(await executor.listFiles(here, "99-0")).toBeNull();

    const archive = join(tempDir(), "task.tgz");
    const chunks: Buffer[] = [];
    for await (const chunk of await executor.archive(here, "7-0")) chunks.push(chunk as Buffer);
    writeFileSync(archive, Buffer.concat(chunks));
    const listing = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listing).toContain("out/result.csv");
    expect(listing).not.toContain(".slaim");
  });

  it("reports a running task and measures its peak memory", async () => {
    const executor = new LocalExecutor();
    // Holds about 40 MB in a shell variable for a few seconds.
    await executor.startTask(here, { runDir: "8-0", command: `x=$(head -c 40000000 /dev/zero | tr '\\0' a); sleep 3; echo \${#x}`, env: {} });
    const first = (await executor.poll(here, ["8-0", "9-0"], [])).tasks;
    expect(first.get("8-0")!.state).toBe("running");
    expect(first.get("9-0")).toEqual({ state: "gone", peakMemoryMb: null });
    const done = await until(executor, "8-0", (s) => s.state === "exited");
    expect(done).toMatchObject({ state: "exited", exitCode: 0 });
    expect(done.peakMemoryMb).toBeGreaterThan(35);
    expect(done.peakMemoryMb).toBeLessThan(500);
  });

  it("reports load, free memory and free disk", async () => {
    const result = await new LocalExecutor().poll(here, [], []);
    expect(result.load1).toBeGreaterThanOrEqual(0);
    expect(result.freeMemoryMb).toBeGreaterThan(0);
    expect(result.freeDiskMb).toBeGreaterThan(0);
  });

  it("kills a task's whole process group and nothing else", async () => {
    const executor = new LocalExecutor();
    const marker = `slaim-test-${process.pid}-${Date.now()}`;
    // The task has a child of its own that must die with it.
    await executor.startTask(here, { runDir: "10-0", command: `sh -c 'sleep 600; : ${marker}' & wait`, env: {} });
    await executor.startTask(here, { runDir: "11-0", command: "sleep 2; echo survived", env: {} });
    await until(executor, "10-0", (s) => s.state === "running");
    const alive = () => execFileSync("sh", ["-c", `ps -A -o args= | grep -c "[:] ${marker}" || true`], { encoding: "utf8" }).trim();
    expect(alive()).toBe("1");

    await executor.poll(here, [], ["10-0"]);
    const killed = await until(executor, "10-0", (s) => s.state !== "running");
    expect(killed.state).toBe("gone"); // no exit code: it did not end by itself
    expect(alive()).toBe("0");
    expect(existsSync(join(executor.home, "slaim/tasks/10-0/.slaim/exit_code"))).toBe(false);

    expect(await until(executor, "11-0", (s) => s.state === "exited")).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(executor.home, "slaim/tasks/11-0/stdout"), "utf8")).toBe("survived\n");
    // Killing a finished or unknown task does nothing.
    await executor.poll(here, [], ["11-0", "12-0"]);
  });
});
