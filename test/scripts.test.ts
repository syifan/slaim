import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { describe, expect, it, vi } from "vitest";
import { putInputScript } from "../src/executor/scripts.ts";
import { SshExecutor } from "../src/executor/ssh.ts";
import { NOTHING_KEPT, type Target, type TaskStatus } from "../src/executor/types.ts";
import { tempDir } from "./helpers.ts";
import { LocalExecutor } from "./local-executor.ts";

const here: Target = { host: "localhost", port: null, user: "nobody", workDir: "slaim" };

/** A run directory as the head makes them: per user, per job. */
const nested = "users/alice/jobs/3/7-0";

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

  it("sends no start that is no longer wanted when its turn comes", async () => {
    const executor = new LocalExecutor();
    expect(await executor.startTask(here, { runDir: "30-0", command: "true", env: {} }, () => false)).toBe(false);
    expect(await executor.listFiles(here, "30-0")).toBeNull();
    expect(await executor.startTask(here, { runDir: "30-1", command: "true", env: {} }, () => true)).toBe(true);
    expect(await executor.listFiles(here, "30-1")).not.toBeNull();
  });

  it("runs a task, captures its output and exit code, and serves its files", async () => {
    const executor = new LocalExecutor();
    await executor.startTask(here, {
      runDir: nested,
      // Quotes, a variable from the environment, a here-document and a subdirectory.
      command: `echo "it's $GREETING" && cat > note.txt <<EOF\nline one\nEOF\nmkdir -p out && echo data > out/result.csv; echo oops >&2; exit 3`,
      env: { GREETING: `hello 'world' "quoted" $HOME`, SLAIM_TASK_ID: "7" },
    });
    const status = await until(executor, nested, (s) => s.state === "exited");
    expect(status).toMatchObject({ state: "exited", exitCode: 3, stderrTail: "oops\n" });

    const read = async (path: string) => {
      const stream = await executor.readFile(here, nested, path);
      return stream && text(stream);
    };
    expect(await read("stdout")).toBe(`it's hello 'world' "quoted" $HOME\n`);
    expect(await read("stderr")).toBe("oops\n");
    expect(await read("out/result.csv")).toBe("data\n");
    expect(await read("missing")).toBeNull();
    // The files are where the layout says, under the machine's work directory.
    expect(readFileSync(join(executor.home, "slaim/users/alice/jobs/3/7-0/out/result.csv"), "utf8")).toBe("data\n");
    expect(await executor.listFiles(here, nested)).toEqual([
      { path: "note.txt", size: 9 },
      { path: "out/result.csv", size: 5 },
      { path: "stderr", size: 5 },
      { path: "stdout", size: 34 },
    ]);
    expect(await executor.listFiles(here, "99-0")).toBeNull();
    expect(await executor.archive(here, "99-0")).toBeNull();

    const archive = join(tempDir(), "task.tgz");
    const chunks: Buffer[] = [];
    for await (const chunk of (await executor.archive(here, nested))!) chunks.push(chunk as Buffer);
    writeFileSync(archive, Buffer.concat(chunks));
    const listing = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" });
    expect(listing).toContain("out/result.csv");
    expect(listing).not.toContain(".slaim");
  });

  it("brings back only the end of a long stderr of a task that succeeded, any bytes intact", async () => {
    const executor = new LocalExecutor();
    await executor.startTask(here, { runDir: "14-0", command: `echo done; i=0; while [ $i -lt 200 ]; do echo "line $i" >&2; i=$((i+1)); done; printf 'ünïcode end\\n' >&2`, env: {} });
    const status = await until(executor, "14-0", (s) => s.state === "exited");
    if (status.state !== "exited") throw new Error("not exited");
    expect(Buffer.byteLength(status.stderrTail!)).toBeLessThanOrEqual(500 + 3);
    expect(status.stderrTail!.endsWith("line 199\nünïcode end\n")).toBe(true);
    expect(status).toMatchObject({ stderrHead: null, stderrBytes: null, stdoutTail: null, stdoutBytes: null });
    // A task that wrote nothing to stderr has no tail.
    await executor.startTask(here, { runDir: "15-0", command: "true", env: {} });
    expect(await until(executor, "15-0", (s) => s.state === "exited")).toMatchObject({ stderrTail: null });
  });

  it("brings back more of what a failed task wrote: a stderr of up to 4 KB whole, of a longer one the start and the end, the end of stdout, and how long both are", async () => {
    const executor = new LocalExecutor();
    /** What an attempt that exited with 1 has left. */
    const leave = (dir: string, files: Record<string, string | Buffer>) => {
      mkdirSync(join(executor.dir(dir), ".slaim"), { recursive: true });
      for (const [name, content] of Object.entries({ ".slaim/exit_code": "1\n", ...files })) writeFileSync(join(executor.dir(dir), name), content);
    };
    const long = (bytes: number) => Array.from({ length: bytes }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    for (const bytes of [4095, 4096, 4097, 10_000]) leave(`${bytes}-0`, { stderr: long(bytes), stdout: long(bytes) });
    leave("1-0", { stderr: "", stdout: "only here\n" });
    leave("2-0", {});
    // All bytes there are, and cuts inside of a character.
    leave("3-0", { stderr: Buffer.from(Array.from({ length: 256 }, (_, i) => i)), stdout: "ü".repeat(600) + "." });
    leave("4-0", { stderr: `.${"ü".repeat(4000)}.` });
    const { tasks } = await executor.poll(here, ["4095-0", "4096-0", "4097-0", "10000-0", "1-0", "2-0", "3-0", "4-0"], []);
    const of = (dir: string) => tasks.get(dir)!;
    const exited = { state: "exited", exitCode: 1 };
    for (const bytes of [4095, 4096]) expect(of(`${bytes}-0`)).toMatchObject({ ...exited, stderrTail: long(bytes), stderrHead: null, stderrBytes: bytes, stdoutTail: long(bytes).slice(-1024), stdoutBytes: bytes });
    for (const bytes of [4097, 10_000]) expect(of(`${bytes}-0`)).toMatchObject({ ...exited, stderrTail: long(bytes).slice(-3072), stderrHead: long(bytes).slice(0, 1024), stderrBytes: bytes });
    expect(of("1-0")).toMatchObject({ ...exited, stderrTail: null, stderrHead: null, stderrBytes: 0, stdoutTail: "only here\n", stdoutBytes: 10 });
    expect(of("2-0")).toMatchObject({ ...exited, stderrTail: null, stderrBytes: null, stdoutTail: null, stdoutBytes: null });
    expect(of("3-0")).toMatchObject({ stderrTail: Buffer.from(Array.from({ length: 256 }, (_, i) => i)).toString("utf8"), stderrBytes: 256, stdoutTail: `\ufffd${"ü".repeat(511)}.`, stdoutBytes: 1201 });
    expect(of("4-0")).toMatchObject({ stderrHead: `.${"ü".repeat(511)}\ufffd`, stderrTail: `\ufffd${"ü".repeat(1535)}.`, stderrBytes: 8002 });
  });

  it("does not read a stderr, stdout or peak memory record that is a FIFO or a link: the poll of the other tasks and the machine comes back", async () => {
    const executor = new LocalExecutor();
    await executor.startTask(here, { runDir: "16-0", command: `rm stderr stdout && mkfifo stderr stdout; exit 4`, env: {} });
    await executor.startTask(here, { runDir: "17-0", command: `rm stderr stdout && ln -s /etc/passwd stderr && ln -s /etc/passwd stdout; exit 5`, env: {} });
    // A FIFO where the wrapper keeps the peak memory, made once the task has exited.
    await executor.startTask(here, { runDir: "19-0", command: "exit 6", env: {} });
    await executor.startTask(here, { runDir: "18-0", command: "echo fine >&2; exit 1", env: {} });
    await until(executor, "18-0", (s) => s.state === "exited");
    await until(executor, "16-0", (s) => s.state === "exited");
    await until(executor, "19-0", (s) => s.state === "exited");
    const peak = join(executor.dir("19-0"), ".slaim", "peak_kb");
    rmSync(peak, { force: true });
    execFileSync("mkfifo", [peak]);
    const poll = await Promise.race([
      executor.poll(here, ["16-0", "17-0", "18-0", "19-0"], []),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the poll hung")), 5000)),
    ]);
    // Of such short ones the memory may not have been measured.
    expect(poll.tasks.get("16-0")).toMatchObject({ state: "exited", exitCode: 4, ...NOTHING_KEPT });
    expect(poll.tasks.get("17-0")).toMatchObject({ state: "exited", exitCode: 5, ...NOTHING_KEPT });
    expect(poll.tasks.get("18-0")).toMatchObject({ state: "exited", exitCode: 1, stderrTail: "fine\n" });
    expect(poll.tasks.get("19-0")).toMatchObject({ state: "exited", exitCode: 6, peakMemoryMb: null });
    expect(poll.freeDiskMb).toBeGreaterThan(0);
  });

  it("reports a running task and measures its peak memory", async () => {
    const executor = new LocalExecutor();
    // Holds about 40 MB in a shell variable for a few seconds.
    await executor.startTask(here, { runDir: "8-0", command: `x=$(head -c 40000000 /dev/zero | tr '\\0' a); sleep 3; echo \${#x}`, env: {} });
    const first = (await executor.poll(here, ["8-0", "9-0"], [])).tasks;
    expect(first.get("8-0")!.state).toBe("running");
    expect(first.get("9-0")).toEqual({ state: "gone", peakMemoryMb: null });
    // What it uses now is told as well, of all its processes together.
    const now = await until(executor, "8-0", (s) => s.state !== "running" || (s.memoryMb ?? 0) > 35);
    if (now.state !== "running") throw new Error("it was not seen to use its memory");
    expect(now.memoryMb).toBeLessThan(500);
    const done = await until(executor, "8-0", (s) => s.state === "exited");
    expect(done).toMatchObject({ state: "exited", exitCode: 0 });
    expect(done.peakMemoryMb).toBeGreaterThan(35);
    expect(done.peakMemoryMb).toBeLessThan(500);
  }, 15_000); // the task alone takes over 3 s, near the default 5 s when the whole suite runs

  it("runs a task with a broken PATH and still records its failure, once", async () => {
    const executor = new LocalExecutor();
    // The task's environment must not reach the wrapper, which needs ps, awk, mv and so on.
    await executor.startTask(here, { runDir: "13-0", command: "echo started; ls; echo unreachable-tool-result=$?; /bin/sleep 1; exit 9", env: { PATH: "/nonexistent" } });
    const status = await until(executor, "13-0", (s) => s.state !== "running");
    expect(status).toMatchObject({ state: "exited", exitCode: 9 });
    expect(status.peakMemoryMb).toBeGreaterThan(0); // the sampler worked too
    expect(readFileSync(join(executor.dir("13-0"), "stdout"), "utf8")).toBe("started\nunreachable-tool-result=127\n");
    expect(readFileSync(join(executor.dir("13-0"), ".slaim/exit_code"), "utf8")).toBe("9\n");
  });

  it("fails a download that breaks off instead of passing it for complete", async () => {
    const executor = new LocalExecutor();
    const partial = await executor.streamOf(here, "printf 'first half'; exit 3");
    const chunks: string[] = [];
    const failure = await new Promise<Error | null>((resolve) => {
      partial.on("data", (d) => chunks.push(String(d)));
      partial.on("error", resolve);
      partial.on("end", () => resolve(null));
    });
    expect(chunks.join("")).toBe("first half");
    expect(failure?.message).toMatch(/broke off \(exit 3\)/);
    // A complete one ends normally.
    expect(await text(await executor.streamOf(here, "printf whole"))).toBe("whole");
  });

  it("keeps polling a worker while downloads from it are open", async () => {
    const executor = new LocalExecutor();
    // More long downloads than there are stream sessions; none is read.
    const streams = await Promise.race([
      Promise.all([1, 2, 3].map(() => executor.streamOf(here, "sleep 4"))),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("streams did not open")), 2000)),
    ]);
    const waiting = [executor.streamOf(here, "sleep 4"), executor.streamOf(here, "sleep 4")]; // these queue up
    const begun = Date.now();
    await executor.poll(here, [], []);
    await executor.probe(here);
    await executor.startTask(here, { runDir: "14-0", command: "true", env: {} });
    expect(Date.now() - begun).toBeLessThan(2000); // well before any download ends
    for (const s of streams) s.destroy();
    for (const s of await Promise.all(waiting)) s.destroy();
  });

  it("downloads again after downloads that could not even start", async () => {
    const executor = new LocalExecutor();
    executor.failure = new Error("the host key cannot be read");
    // More than there are stream sessions.
    for (let i = 0; i < 4; i++) await expect(executor.streamOf(here, "printf whole")).rejects.toThrow("the host key cannot be read");
    executor.failure = null;
    expect(await text(await executor.streamOf(here, "printf whole"))).toBe("whole");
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
    expect(existsSync(join(executor.dir("10-0"), ".slaim/exit_code"))).toBe(false);

    expect(await until(executor, "11-0", (s) => s.state === "exited")).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(executor.dir("11-0"), "stdout"), "utf8")).toBe("survived\n");
    // Killing a finished or unknown task does nothing.
    await executor.poll(here, [], ["11-0", "12-0"]);
  });

  it("does not signal a process group named by a stale record", async () => {
    const executor = new LocalExecutor();
    await executor.startTask(here, { runDir: "20-0", command: "sleep 30", env: {} });
    await until(executor, "20-0", (s) => s.state === "running");
    // A record as left by a task from before a reboot: its pid and process
    // group now belong to something else (here: to the live task 20-0), and
    // only the recorded start time tells them apart.
    // The live task goes on writing there: a file may be gone before it is copied.
    await vi.waitFor(() => cpSync(executor.dir("20-0"), executor.dir("21-0"), { recursive: true }));
    writeFileSync(join(executor.dir("21-0"), ".slaim/ident"), "Thu Jan  1 00:00:00 1970\n");

    const polled = await executor.poll(here, ["20-0", "21-0"], ["21-0"]);
    expect(polled.tasks.get("21-0")!.state).toBe("gone"); // not mistaken for running either
    await new Promise((r) => setTimeout(r, 6000)); // past the delayed SIGKILL
    expect((await executor.poll(here, ["20-0"], [])).tasks.get("20-0")!.state).toBe("running");

    // The genuine record still kills its own group.
    await executor.poll(here, [], ["20-0"]);
    expect((await until(executor, "20-0", (s) => s.state !== "running")).state).toBe("gone");
  }, 20_000);

  it("kills a task that ignores SIGTERM with SIGKILL", async () => {
    const executor = new LocalExecutor();
    const marker = `slaim-stubborn-${process.pid}-${Date.now()}`;
    await executor.startTask(here, { runDir: "22-0", command: `trap '' TERM; sh -c 'trap "" TERM; sleep 600; : ${marker}' & wait`, env: {} });
    await until(executor, "22-0", (s) => s.state === "running");
    await new Promise((r) => setTimeout(r, 300)); // let the traps be set
    await executor.poll(here, [], ["22-0"]);
    await new Promise((r) => setTimeout(r, 1500));
    expect((await executor.poll(here, ["22-0"], [])).tasks.get("22-0")!.state).toBe("running"); // SIGTERM was ignored
    const gone = await until(executor, "22-0", (s) => s.state !== "running");
    expect(gone.state).toBe("gone");
    const left = execFileSync("sh", ["-c", `ps -A -o args= | grep -c "[:] ${marker}" || true`], { encoding: "utf8" }).trim();
    expect(left).toBe("0");
  }, 20_000);

  it("kills a descendant that ignores SIGTERM even when the command's shell has exited", async () => {
    const executor = new LocalExecutor();
    const marker = `slaim-orphan-${process.pid}-${Date.now()}`;
    const alive = () => execFileSync("sh", ["-c", `ps -A -o args= | grep -c "[:] ${marker}" || true`], { encoding: "utf8" }).trim();
    // The command's shell dies of SIGTERM as usual; its child ignores it.
    await executor.startTask(here, { runDir: "23-0", command: `sh -c 'trap "" TERM; sleep 600; : ${marker}' & wait`, env: {} });
    await until(executor, "23-0", (s) => s.state === "running");
    await new Promise((r) => setTimeout(r, 300)); // let the trap be set
    await executor.poll(here, [], ["23-0"]);
    await new Promise((r) => setTimeout(r, 1500));
    expect(alive()).toBe("1"); // the child survived SIGTERM; the wrapper waits with it
    for (let i = 0; i < 80 && alive() !== "0"; i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe("0"); // SIGKILL reached the group
    expect((await executor.poll(here, ["23-0"], [])).tasks.get("23-0")!.state).toBe("gone");
    expect(existsSync(join(executor.dir("23-0"), ".slaim/exit_code"))).toBe(false);

    // A cancelled task whose processes all end on SIGTERM leaves nothing behind, and quickly.
    await executor.startTask(here, { runDir: "24-0", command: "sleep 600", env: {} });
    await until(executor, "24-0", (s) => s.state === "running");
    const wrapper = readFileSync(join(executor.dir("24-0"), ".slaim/pid"), "utf8").trim();
    await executor.poll(here, [], ["24-0"]);
    await until(executor, "24-0", (s) => s.state === "gone");
    await new Promise((r) => setTimeout(r, 1500));
    expect(spawnSync("kill", ["-0", wrapper]).status).not.toBe(0);
  }, 30_000);
});

describe("input files on this machine", () => {
  const never = new AbortController().signal;
  const fileOf = (content: Buffer) => ({ hash: createHash("sha256").update(content).digest("hex"), size: content.length });
  const put = async (executor: SshExecutor, content: Buffer) => {
    const file = fileOf(content);
    await executor.putInput(here, file, Readable.from([content]), never);
    return file;
  };
  const cached = (executor: LocalExecutor) => readdirSync(executor.dir("cache")).sort();

  it("reach the tasks as they are, whatever bytes they hold and whatever they are called, as copies that a task may change", async () => {
    const executor = new LocalExecutor();
    // The first of them would do harm if a shell took it for its script.
    const text = Buffer.from("exit 7\n'\"$(exit 8)\n\0\r\n\\");
    const contents = [text, Buffer.concat([Buffer.from(Array.from({ length: 256 }, (_, i) => i)), randomBytes(3_000_000)]), Buffer.alloc(0)];
    const program = Buffer.from("#!/bin/sh\necho \"ran with $1\"\n");
    const files = [...contents, program].map(fileOf);
    expect(await executor.missingInputs(here, files, never)).toEqual(files.map((f) => f.hash));
    await Promise.all([...contents, program].map((c) => put(executor, c)));
    expect(await executor.missingInputs(here, files, never)).toEqual([]);
    expect(cached(executor)).toEqual(files.map((f) => f.hash).sort());

    const names = ["plain", "a dir/it's \"in\" $HOME/x y", "-rf", "bin/run"];
    const start = (runDir: string, command: string) => executor.startTask(here, { runDir, command, env: {}, inputs: names.map((name, i) => ({ name, hash: files[i]!.hash })) });
    await start("40-0", "bin/run here && echo more >> bin/run && rm ./-rf && : > plain");
    expect(await until(executor, "40-0", (s) => s.state === "exited")).toMatchObject({ exitCode: 0 });
    expect(readFileSync(join(executor.dir("40-0"), "stdout"), "utf8")).toBe("ran with here\n");
    expect(readFileSync(join(executor.dir("40-0"), names[1]!)).equals(contents[1]!)).toBe(true);
    // The next one gets what was uploaded, not what the first made of it.
    await start("41-0", "true");
    for (const [i, content] of [...contents, program].entries()) expect(readFileSync(join(executor.dir("41-0"), names[i]!)).equals(content), names[i]).toBe(true);
  });

  it("are in the cache whole or not at all, and one that was cut short there is sent again", async () => {
    const executor = new LocalExecutor();
    const content = Buffer.from("0123456789");
    const file = fileOf(content);
    await expect(executor.putInput(here, file, Readable.from([content.subarray(0, 9)]), never)).rejects.toThrow(/only part of the file arrived/);
    const breaks = Readable.from((async function* () {
      yield content.subarray(0, 5);
      throw new Error("read error");
    })());
    await expect(executor.putInput(here, file, breaks, never)).rejects.toThrow(/only part of the file arrived/);
    expect(cached(executor)).toEqual([]);

    await put(executor, content);
    writeFileSync(join(executor.dir("cache"), file.hash), "01234"); // as after a crash of the machine
    expect(await executor.missingInputs(here, [file], never)).toEqual([file.hash]);
    await put(executor, content);
    expect(readFileSync(join(executor.dir("cache"), file.hash), "utf8")).toBe("0123456789");
  });

  it("leave nothing behind when the connection breaks, and with it whoever reads what the script says", async () => {
    const executor = new LocalExecutor();
    const script = putInputScript(here.workDir, { hash: "a".repeat(64), size: 10 });
    const child = spawn("sh", ["-c", script], { env: { ...process.env, HOME: executor.home } });
    const exited = once(child, "exit");
    child.stderr.destroy();
    await once(child.stderr, "close");
    child.stdin.write("01234");
    await vi.waitFor(() => expect(cached(executor)).toHaveLength(1));
    child.stdin.end();
    expect(await exited).toEqual([1, null]);
    expect(cached(executor)).toEqual([]);
  });

  it("can be broken off while they are sent", async () => {
    const executor = new LocalExecutor();
    const abort = new AbortController();
    const file = { hash: "a".repeat(64), size: 1_000_000 };
    const endless = new Readable({ read() {} });
    endless.push("the beginning");
    const sending = executor.putInput(here, file, endless, abort.signal);
    await vi.waitFor(() => expect(cached(executor)).toHaveLength(1));
    abort.abort();
    await expect(sending).rejects.toThrow(/abort/);
    expect(await executor.missingInputs(here, [file], never)).toEqual([file.hash]);
    await expect(executor.putInput(here, file, endless, abort.signal)).rejects.toThrow(/abort/);
  });

  it.each([
    ["takes nothing in", "sleep 5; :"],
    ["takes all in and does not end", "cat > /dev/null; sleep 5; :"],
  ])("are given up when nothing moves for as long as a command may take, on a machine that %s", async (_, command) => {
    const executor = new LocalExecutor({ timeoutMs: 300 });
    executor.instead = command;
    const began = performance.now();
    await expect(put(executor, randomBytes(3_000_000))).rejects.toThrow("sending an input file to localhost failed: no progress for 0.3 s");
    expect(performance.now() - began).toBeLessThan(4000); // not only once `sleep`, which is not killed with its shell, has ended
  });

  it("may take longer than a command as long as they move", async () => {
    const executor = new LocalExecutor({ timeoutMs: 1000 });
    const content = randomBytes(1_000_000);
    const file = fileOf(content);
    // 200 kB each 0.4 s.
    const slowly = "perl -e 'while (read(STDIN, $b, 200_000)) { print $b; select(undef, undef, undef, 0.4) }' >";
    executor.instead = putInputScript(here.workDir, file).replace("cat >", () => slowly);
    const chunks = Array.from({ length: 10 }, (_, i) => content.subarray(i * 100_000, (i + 1) * 100_000));
    const began = performance.now();
    await executor.putInput(here, file, Readable.from(chunks), never);
    expect(performance.now() - began).toBeGreaterThan(1500);
    expect(readFileSync(join(executor.dir("cache"), file.hash)).equals(content)).toBe(true);
  });

  it("are deleted from the cache once no start has used them for long, when another one comes, and nothing else is", async () => {
    const executor = new LocalExecutor();
    const [used, unused, recent] = await Promise.all(["used", "unused", "recent"].map((s) => put(executor, Buffer.from(s))));
    const age = (name: string, days: number) => {
      const at = Date.now() / 1000 - days * 86_400;
      utimesSync(join(executor.dir("cache"), name), at, at);
    };
    const part = `${"c".repeat(64)}.0123456789abcdef.part`; // of a transfer that broke
    // Files that slaim did not put there, as the directory was there before.
    const others = ["notes.part", `${"c".repeat(64)}.bak`, `sub/${"c".repeat(64)}`];
    mkdirSync(executor.dir("cache/sub"));
    for (const name of [part, ...others]) writeFileSync(join(executor.dir("cache"), name), "old");
    for (const name of [used!.hash, unused!.hash, part, ...others]) age(name, 16);
    age(recent!.hash, 13);
    expect(await executor.missingInputs(here, [used!], never)).toEqual([]);
    const added = await put(executor, Buffer.from("new"));
    expect(readdirSync(executor.dir("cache"), { recursive: true }).sort()).toEqual([used!.hash, recent!.hash, added.hash, "sub", ...others].sort());
    expect(statSync(join(executor.dir("cache"), added.hash)).mode & 0o777).toBe(0o755);
  });

  it("must be there for a start: without one, nothing runs", async () => {
    const executor = new LocalExecutor();
    const start = executor.startTask(here, { runDir: "42-0", command: "true", env: {}, inputs: [{ name: "x", hash: "b".repeat(64) }] });
    await expect(start).rejects.toThrow(/No such file/);
    expect((await executor.poll(here, ["42-0"], [])).tasks.get("42-0")).toMatchObject({ state: "gone" });
  });
});
