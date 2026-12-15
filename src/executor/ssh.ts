import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { userInfo } from "node:os";
import type { Readable } from "node:stream";
import * as scripts from "./scripts.ts";
import type { Executor, OutputFile, PollResult, ProbeResult, Target, TaskSpec } from "./types.ts";

export interface SshOptions {
  /** Private key of the head. */
  keyPath: string;
  /** Task directory on workers, relative to the SSH user's home. */
  workDir: string;
  /** Directory for ControlMaster sockets. Socket paths are limited to about 100 characters. */
  controlDir?: string;
  extraArgs?: string[];
  /** Kills a command (other than a file stream) that takes longer. */
  timeoutMs?: number;
}

/** sshd accepts 10 sessions per connection by default (MaxSessions); stay well below. */
const MAX_SESSIONS_PER_HOST = 4;

/**
 * Runs sh scripts on workers through the system `ssh` binary, so the head's
 * ~/.ssh/config and Tailscale host names work. Connections are multiplexed
 * with ControlMaster: after the first command, a command costs one channel
 * rather than one handshake.
 */
export class SshExecutor implements Executor {
  private controlDir: string;
  private targets = new Map<string, Target>();
  private sessions = new Map<string, { active: number; waiting: (() => void)[] }>();

  private options: SshOptions;

  constructor(options: SshOptions) {
    this.options = options;
    this.controlDir = options.controlDir ?? `/tmp/slaim-ssh-${userInfo().uid}`;
    mkdirSync(this.controlDir, { recursive: true, mode: 0o700 });
  }

  /** The command line that gives a POSIX shell on the target, reading its script from stdin. */
  protected argv(target: Target, ...sshArgs: string[]): string[] {
    return [
      "ssh",
      "-o", "BatchMode=yes",
      "-o", "ConnectTimeout=10",
      "-o", "ServerAliveInterval=15",
      "-o", "StrictHostKeyChecking=accept-new",
      "-o", "ControlMaster=auto",
      "-o", `ControlPath=${this.controlDir}/%C`,
      "-o", "ControlPersist=120",
      "-i", this.options.keyPath,
      ...(target.port ? ["-p", String(target.port)] : []),
      ...(this.options.extraArgs ?? []),
      ...sshArgs,
      "-l", target.user,
      target.host,
      "sh",
    ];
  }

  private async acquire(target: Target): Promise<() => void> {
    const key = `${target.user}@${target.host}:${target.port}`;
    this.targets.set(key, target);
    let s = this.sessions.get(key);
    if (!s) this.sessions.set(key, (s = { active: 0, waiting: [] }));
    const slot = s;
    if (slot.active >= MAX_SESSIONS_PER_HOST) await new Promise<void>((resolve) => slot.waiting.push(resolve));
    else slot.active++;
    return () => {
      const next = slot.waiting.shift();
      if (next) next();
      else slot.active--;
    };
  }

  private spawnShell(target: Target, script: string): ChildProcess {
    const [command, ...args] = this.argv(target);
    const child = spawn(command!, args, { stdio: ["pipe", "pipe", "pipe"] });
    child.stdin!.on("error", () => {}); // the exit status reports a dead connection
    child.stdin!.end(script + "\n");
    return child;
  }

  /** Runs a script to completion; resolves with its exit status and stdout. */
  private async run(target: Target, script: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const release = await this.acquire(target);
    try {
      return await new Promise((resolve, reject) => {
        const child = this.spawnShell(target, script);
        let stdout = "";
        let stderr = "";
        child.stdout!.on("data", (d) => (stdout += d));
        child.stderr!.on("data", (d) => (stderr += d));
        const timer = setTimeout(() => child.kill("SIGKILL"), this.options.timeoutMs ?? 60_000);
        child.on("error", reject);
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === null) reject(new Error(`ssh to ${target.host} timed out`));
          else resolve({ code, stdout, stderr });
        });
      });
    } finally {
      release();
    }
  }

  private async runOk(target: Target, script: string): Promise<string> {
    const r = await this.run(target, script);
    if (r.code !== 0) throw new Error(`command on ${target.host} failed (exit ${r.code}): ${r.stderr.trim()}`);
    return r.stdout;
  }

  /** Streams a script's stdout. Holds one of the host's session slots until the stream ends. */
  private async stream(target: Target, script: string): Promise<Readable> {
    const release = await this.acquire(target);
    const child = this.spawnShell(target, script);
    child.stderr!.resume();
    const out = child.stdout!;
    child.on("error", (e) => out.destroy(e));
    child.on("close", (code) => {
      release();
      if (code !== 0) out.destroy(new Error(`stream from ${target.host} ended with exit ${code}`));
    });
    out.on("close", () => child.kill());
    return out;
  }

  async probe(target: Target): Promise<ProbeResult> {
    return scripts.parseProbe(await this.runOk(target, scripts.probeScript(this.options.workDir)));
  }

  async startTask(target: Target, spec: TaskSpec): Promise<void> {
    await this.runOk(target, scripts.startScript(this.options.workDir, spec));
  }

  async poll(target: Target, watch: string[], kill: string[]): Promise<PollResult> {
    return scripts.parsePoll(await this.runOk(target, scripts.pollScript(this.options.workDir, watch, kill)));
  }

  async listFiles(target: Target, runDir: string): Promise<OutputFile[] | null> {
    const r = await this.run(target, scripts.listScript(this.options.workDir, runDir));
    if (r.code === scripts.NOT_FOUND) return null;
    if (r.code !== 0) throw new Error(`listing files on ${target.host} failed: ${r.stderr.trim()}`);
    return scripts.parseList(r.stdout);
  }

  async readFile(target: Target, runDir: string, path: string): Promise<Readable | null> {
    const r = await this.run(target, scripts.statScript(this.options.workDir, runDir, path));
    if (r.code === scripts.NOT_FOUND) return null;
    if (r.code !== 0) throw new Error(`reading a file on ${target.host} failed: ${r.stderr.trim()}`);
    return this.stream(target, scripts.catScript(this.options.workDir, runDir, path));
  }

  archive(target: Target, runDir: string): Promise<Readable> {
    return this.stream(target, scripts.archiveScript(this.options.workDir, runDir));
  }

  /** Closes the ControlMaster connections. */
  async close(): Promise<void> {
    await Promise.all(
      [...this.targets.values()].map(
        (target) =>
          new Promise<void>((resolve) => {
            const [command, ...args] = this.argv(target, "-O", "exit");
            spawn(command!, args, { stdio: "ignore" }).on("close", () => resolve()).on("error", () => resolve());
          }),
      ),
    );
  }
}
