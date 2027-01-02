import { spawn } from "node:child_process";
import { extname } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { tool } from "ai";
import { z } from "zod";
import type { Estimate, Selection } from "../db.ts";
import type { Answer, Request } from "./records-process.ts";
import type { Redact } from "./redact.ts";

/** In the prompts: what there is to ask about, as records-process.ts defines it. */
export const VIEWS = `
- pool: the tasks that wait in the global queue, as far as you are given them. job, idx (its index in the job), attempt (from 0),
  command, env (JSON: its environment variables), cores, gpus, diskMb, declaredMinutes (how
  long its owner said it takes, or null), timesRun, and of one that came back cameBackFor (why),
  cameBackFrom (the machine), usedThenMb (its memory at that time), ranThenMinutes and askedThenMinutes
  (the time that Slurm had been asked for). From its briefing, null if it has none: kind,
  needsMemoryMb (null also if nothing told it), basis.
- runs: attempts that are over, also of other jobs, the latest 200,000. job, idx, attempt, command, env,
  cores, gpus, machine, outcome (succeeded, failed, cancelled, or why it was stopped), peakMemoryMb (the
  most it was seen to use), bookedMemoryMb, minutes (null if it did not begin), askedMinutes (the time that Slurm was asked for),
  exitCode, error (the last line that a failed task wrote), failureKey (the same for failures whose exit
  code and error are alike), endedAt (UTC).
- jobs: id, name, user, held (by its owner), submittedAt (UTC).

Why a task was stopped or came back: memory_limit (Slurm killed it for using more than was booked),
low_memory (its machine ran short of memory), time_limit (Slurm killed it as its time was up),
process_gone or machine_lost (it was lost with its machine, or its process vanished), start_failed,
too_large (the machine could no longer hold it), access_lost (its owner's account there stopped working).

env->>'NAME' reads a variable. An index does not last from one job to the next: the same idx in two jobs
is not the same task. Commands and variables may be long and mostly not about what the task is: look at
one or two whole, then at how many different values each variable has. A subquery that runs once for each
task is too slow: use GROUP BY in a WITH clause, and join that.
`.trim();

const ROWS = 60;
/** A question may take so long. */
export const SECONDS = 20;
/** Summing up reads all there is. */
const SUMMARY_SECONDS = 120;
/** An answer may be so long: several times what 100,000 waiting tasks need. */
const ANSWER_BYTES = 64 * 1024 ** 2;
/** The process may use so much memory beside that of SQLite. */
const HEAP_MB = 1024;

const PROCESS = fileURLToPath(new URL(`./records-process${extname(import.meta.url)}`, import.meta.url));

/** A name that the model gave, as it is stored. */
const label = (value: unknown): string => String(value ?? "").slice(0, 100).toWellFormed();

/**
 * The records of tasks as models may ask about them, in SQL. What is wrong
 * with a question is thrown as an error, whose message is for the model. Each
 * run has its own `Records`, which work on one question at a time, as each
 * may use much memory: so there are few at a time, the agent's and one for
 * each briefing that is being written.
 */
export class Records {
  /** Settles when the last question is done. */
  private last: Promise<unknown> = Promise.resolve();
  private path: string;
  private tasks: Selection | undefined;

  /**
   * @param path of the database, which a `Store` has opened before.
   * @param tasks which `pool` has as long as they wait, as it is at each question; if not given, it has all.
   */
  constructor(path: string, tasks?: Selection) {
    this.path = path;
    this.tasks = tasks;
  }

  /** The first rows of an answer, and how many there are. */
  async query(sql: string, { signal }: { signal: AbortSignal }): Promise<Answer["results"][number]> {
    const { results } = await this.ask({ sql: [sql], shown: { rows: ROWS, characters: 12_000 } }, SECONDS, signal);
    return results[0]!;
  }

  /** The indices of a job's waiting tasks that meet a condition on `pool`, for each condition. */
  async matching(asked: { jobId: number; where: string }[], signal: AbortSignal): Promise<number[][]> {
    if (asked.length === 0) return [];
    // On lines of its own, as it may end in a comment.
    const sql = asked.map(({ jobId, where }) => `SELECT job, idx FROM pool WHERE job = ${Number(jobId)} AND (\n${where}\n) ORDER BY idx`);
    const { results } = await this.ask({ sql }, SECONDS, signal);
    // One with a bracket in the wrong place may have met other jobs' tasks.
    return results.map(({ rows }, i) => rows.filter((r) => r.job === asked[i]!.jobId).map((r) => r.idx as number));
  }

  /**
   * Runs an estimate for the tasks, which are of one job. It must have one row for
   * each of them that waits, with a number or null: an error says what is wrong. Whether the
   * numbers are good is not looked at.
   */
  async estimate(sql: string, signal: AbortSignal): Promise<Estimate[]> {
    const columns = ["idx", "kind", "memoryMb", "basis", "id", "attempt"];
    const [[jobId, indices]] = [...this.tasks!] as [[number, number[]]];
    const which = `SELECT idx, id, attempt FROM main.tasks WHERE jobId = ${Number(jobId)} AND state = 'queued' AND idx IN (${indices.map(Number).join(", ")})`;
    const { results } = await this.ask({ sql: [sql, which], columns }, SECONDS, signal);
    const waiting = new Map(results[1]!.rows.map((r) => [r.idx, { taskId: r.id as number, attempt: r.attempt as number }]));
    const rows = results[0]!.rows;
    if (rows.length === 0 && waiting.size === 0) return [];
    const missing = ["idx", "kind", "memoryMb", "basis"].filter((c) => rows.length > 0 && !(c in rows[0]!));
    if (missing.length) throw new Error(`it has no column ${missing.join(", ")}`);
    const seen = new Set(rows.map((r) => r.idx));
    const without = [...waiting.keys()].filter((idx) => !seen.has(idx));
    const bad = rows.filter(({ memoryMb: mb }) => mb !== null && !(typeof mb === "number" && mb > 0 && Number.isFinite(mb)));
    const some = (of: unknown[]) => `e.g. idx ${of.slice(0, 5).join(", ")}`;
    const wrong = [
      without.length && `${without.length} waiting tasks have no row, ${some(without)}`,
      rows.length > seen.size && `${rows.length - seen.size} rows are for a task that has another one`,
      bad.length && `${bad.length} rows have a memoryMb that is neither null nor a number above 0, ${some(bad.map((r) => r.idx))}`,
    ].filter(Boolean);
    if (wrong.length) throw new Error(wrong.join("; "));
    return rows.flatMap((r) => {
      const task = waiting.get(r.idx!);
      return task === undefined ? [] : [{ ...task, kind: label(r.kind), memoryMb: r.memoryMb === null ? null : Math.ceil(r.memoryMb as number), basis: label(r.basis) }];
    });
  }

  /** What a program can say of the tasks, which are of one job, as Markdown. */
  async summary(signal: AbortSignal): Promise<string> {
    return (await this.ask({ sql: [], summary: true }, SUMMARY_SECONDS, signal)).summary!;
  }

  private ask(request: Omit<Request, "path" | "tasks">, seconds: number, signal: AbortSignal): Promise<Answer> {
    const answer = this.last.then(() => this.askNow({ ...request, tasks: this.tasks && [...this.tasks] }, seconds, signal));
    this.last = answer.catch(() => {});
    return answer;
  }

  private async askNow(request: Omit<Request, "path">, seconds: number, signal: AbortSignal): Promise<Answer> {
    signal.throwIfAborted();
    // Nothing of the head's environment is passed on. Killed, as a question that is being worked on does not heed anything less.
    const child = spawn(process.execPath, ["--no-warnings", `--max-old-space-size=${HEAP_MB}`, PROCESS], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
    let late = false;
    const timer = setTimeout(() => ((late = true), child.kill("SIGKILL")), seconds * 1000);
    const stop = () => void child.kill("SIGKILL");
    signal.addEventListener("abort", stop, { once: true });
    try {
      const ended = new Promise<number | null>((resolve, reject) => child.once("error", reject).once("close", resolve));
      // It may be gone before it has read all: how it ended tells.
      child.stdin.on("error", () => {}).end(JSON.stringify({ path: this.path, ...request }));
      const answered = async () => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
          bytes += chunk.length;
          if (bytes > ANSWER_BYTES) throw (stop(), new Error("stopped, as the answer is too long: has it one row for each task?"));
          chunks.push(chunk);
        }
        return Buffer.concat(chunks).toString();
      };
      const [code, out, err] = await Promise.all([ended, answered(), text(child.stderr)]);
      signal.throwIfAborted();
      if (late) throw new Error(`stopped after ${seconds} seconds: it was too slow. A subquery that runs once for each task is: use GROUP BY in a WITH clause, and join that`);
      if (code !== 0) throw new Error(`the records could not be asked: ${err.trim().split("\n").at(-1) || `exit code ${code}`}`);
      const answer = JSON.parse(out) as Answer | { error: string };
      if ("error" in answer) throw new Error(answer.error);
      return answer;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}

/** Lets a model ask the records. */
export const queryTool = (records: Records, redact: Redact, signal: AbortSignal) =>
  tool({
    description: "Asks the records with one SELECT of SQLite. The answer has the first rows, 60 at most and fewer if they are long, and how many there are in all (total). A long text is cut short.",
    inputSchema: z.object({ sql: z.string().min(1) }),
    execute: async ({ sql }) => {
      try {
        return redact(await records.query(sql, { signal }));
      } catch (e) {
        signal.throwIfAborted();
        return { ok: false, error: redact((e as Error).message) };
      }
    },
  });
