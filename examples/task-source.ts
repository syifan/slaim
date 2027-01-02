/**
 * A task source in one file: a pool of tasks from which Slaim fetches work.
 * docs/task-sources.md says what the six calls are and what matters in them.
 *
 *     TOKEN=a-long-random-secret node examples/task-source.ts    # http://127.0.0.1:8421
 *
 * It needs Node.js 24 and nothing else. The pool is the SQLite file pool.db;
 * a new one gets some tasks to begin with. One of the example for the four calls
 * that Slaim made before version 0.2 does not fit: begin with a new one.
 */
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { DatabaseSync } from "node:sqlite";

/** How often a task is tried before it counts as failed. Slaim never tries a failed run again: that is up to the source. */
const MAX_TRIES = 3;
/** So many runs at most are in one answer that lists them. */
const PAGE = 1000;

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

/** The program that the tasks run. */
const PROGRAM = `awk -v below="$1" 'BEGIN {
  for (n = 2; n < below; n++) {
    prime = 1
    for (d = 2; d * d <= n; d++) if (n % d == 0) { prime = 0; break }
    count += prime
  }
  printf "{ \\"below\\": %d, \\"primes\\": %d }\\n", below, count
}' > result.json
`;

/** The jobs that the tasks belong to, by id. A new version of the program gets a new id, as a job's files cannot change. */
const JOBS = {
  "primes-v1": {
    name: "Count primes",
    intent: "Each task counts the prime numbers below some number. They are short, and none is urgent.",
    files: { "primes.sh": sha256(PROGRAM) },
  },
};

/** The files that the jobs name, by SHA-256. */
const ARTIFACTS = { [sha256(PROGRAM)]: PROGRAM };

/** What a task is to do, as Slaim is told in a run. */
interface Work {
  command: string;
  resources: { cores: number; memoryMb: number };
  /** The job's file by its name in the task's directory. */
  inputs?: Record<string, string>;
  /** The files to be sent back. */
  results?: string[];
}

/** With the outcome `lost` nothing else is there. */
interface Report {
  outcome: "succeeded" | "failed" | "cancelled" | "refused" | "lost";
  error?: string | null;
  url?: string | null;
  files?: Record<string, string>;
  /** Why files that were to be sent back are not among them. */
  missing?: Record<string, string>;
}

export function taskSource(token: string, file: string, jobs: Record<string, object> = JOBS, artifacts: Record<string, string> = ARTIFACTS) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS job (
      id TEXT PRIMARY KEY,                -- a key of jobs
      state TEXT NOT NULL DEFAULT 'open', -- or 'cancelled'
      leaseUntil INTEGER NOT NULL DEFAULT 0 -- of all its runs that Slaim has
    );
    CREATE TABLE IF NOT EXISTS task (
      id INTEGER PRIMARY KEY,
      job TEXT NOT NULL REFERENCES job(id),
      work TEXT NOT NULL,                 -- JSON: Work
      state TEXT NOT NULL DEFAULT 'open', -- 'running' while Slaim has a run of it; at last 'done', 'failed' or 'cancelled'
      result TEXT                         -- JSON: the content of each file that came back
    );
    CREATE TABLE IF NOT EXISTS run (      -- one try at a task
      id TEXT PRIMARY KEY,                -- never used again
      task INTEGER NOT NULL REFERENCES task(id),
      state TEXT NOT NULL,                -- 'claimed' while Slaim has it; then the report's outcome, or 'lost'
      error TEXT,
      url TEXT                            -- the task's page in Slaim
    );
    CREATE INDEX IF NOT EXISTS task_job ON task(job, state);
    CREATE INDEX IF NOT EXISTS run_task ON run(task);
  `);

  /** Makes all changes of a call or none, and writes them to disk before the call is answered. */
  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }

  /** After a run that came to nothing the task is open for another one, unless it was tried often enough. A run that was lost is no try: it says nothing of the task. */
  function openAgain(task: number) {
    db.prepare("UPDATE task SET state = CASE WHEN (SELECT count(*) FROM run WHERE task = ?1 AND state <> 'lost') < ?2 THEN 'open' ELSE 'failed' END WHERE id = ?1").run(task, MAX_TRIES);
  }

  /** The runs of a job that Slaim has. `renew` counts what `list` names: Slaim compares the two with what it knows. */
  const CLAIMED = "FROM run JOIN task ON task.id = run.task WHERE task.job = ? AND run.state = 'claimed'";

  /** What jobs there are, and how many runs of each can be given out. That includes those whose lease is over, as Slaim claims from no job without any; but only `claim` marks them as lost, and not this, which Slaim also asks for before it renews. */
  function listJobs() {
    const found = db.prepare(`
      SELECT id, state, (SELECT count(*) FROM task WHERE task.job = job.id AND (task.state = 'open' OR (task.state = 'running' AND job.leaseUntil < ?))) AS waiting
      FROM job ORDER BY rowid`).all(Date.now()) as { id: string; state: string; waiting: number }[];
    return { jobs: found.map((job) => ({ ...job, ...jobs[job.id] })) };
  }

  /** Names the runs of a job that Slaim has, a page at a time. */
  function list(job: string, after: string) {
    const runs = db.prepare(`SELECT run.id ${CLAIMED} AND run.id > ? ORDER BY run.id LIMIT ?`).all(job, after, PAGE + 1) as { id: string }[];
    return runs.length > PAGE ? { runs: runs.slice(0, PAGE), next: runs[PAGE - 1]!.id } : { runs, next: null };
  }

  /** Gives out open tasks of a job, each as a new run. Before that, if the lease of its runs is over, it marks them as lost: only from then on they are not Slaim's any more. */
  function claim(job: string, { max, leaseSeconds }: { max: number; leaseSeconds: number }) {
    const now = Date.now();
    const lost = db.prepare(`
      UPDATE run SET state = 'lost' WHERE id IN (SELECT run.id ${CLAIMED} AND (SELECT leaseUntil FROM job WHERE id = task.job) < ?) RETURNING task`).all(job, now) as { task: number }[];
    for (const { task } of lost) openAgain(task);
    const tasks = db.prepare("UPDATE task SET state = 'running' WHERE id IN (SELECT id FROM task WHERE job = ? AND state = 'open' ORDER BY id LIMIT ?) RETURNING id, work")
      .all(job, max) as { id: number; work: string }[];
    db.prepare("UPDATE job SET leaseUntil = ? WHERE id = ?").run(now + leaseSeconds * 1000, job);
    const runs = tasks.map(({ id: task, work }) => {
      const id = randomUUID();
      db.prepare("INSERT INTO run (id, task, state) VALUES (?, ?, 'claimed')").run(id, task);
      return { id, ...(JSON.parse(work) as Work) };
    });
    return { runs };
  }

  /** Keeps all runs of a job for Slaim, and says how many there are. Runs whose lease is over are still Slaim's, as long as `claim` has not marked them as lost: why throw their work away? */
  function renew(job: string, { leaseSeconds }: { leaseSeconds: number }) {
    db.prepare("UPDATE job SET leaseUntil = ? WHERE id = ?").run(Date.now() + leaseSeconds * 1000, job);
    return db.prepare(`SELECT count(*) AS taken ${CLAIMED}`).get(job)!;
  }

  /** Takes what came of a run. Returns false if it is not Slaim's any more. */
  function report(id: string, { outcome, error = null, url = null, files = {}, missing = {} }: Report) {
    const run = db.prepare("SELECT task, state FROM run WHERE id = ?").get(id) as { task: number; state: string } | undefined;
    // Slaim did not get the answer the last time, and tells it again.
    if (run?.state === outcome) return true;
    if (run?.state !== "claimed") return false;
    const lacks = Object.entries(missing).map(([name, why]) => `${name}: ${why}`).join("\n");
    db.prepare("UPDATE run SET state = ?, error = ?, url = ? WHERE id = ?").run(outcome, error || lacks || null, url, id);
    // Without all of its results a task is not done, though its command went well. They are stored as text, which these are: other files would not survive that.
    if (outcome === "succeeded" && !lacks) {
      const result = Object.fromEntries(Object.entries(files).map(([name, base64]) => [name, Buffer.from(base64, "base64").toString()]));
      db.prepare("UPDATE task SET state = 'done', result = ? WHERE id = ?").run(JSON.stringify(result), run.task);
    } else if (outcome === "cancelled") {
      // Somebody cancelled it in Slaim: another run would only undo that.
      db.prepare("UPDATE task SET state = 'cancelled' WHERE id = ?").run(run.task);
    } else openAgain(run.task);
    return true;
  }

  const expected = Buffer.from(sha256(`Bearer ${token}`));
  const mayCall = (req: IncomingMessage) => timingSafeEqual(Buffer.from(sha256(req.headers.authorization ?? "")), expected);

  const server = createServer(async (req, res) => {
    const answer = (status: number, body: object) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    try {
      if (!mayCall(req)) return answer(401, { error: "wrong token" });
      const { pathname, searchParams } = new URL(req.url!, "http://localhost");
      // An id is one part of the path, in which a slash is written as %2F.
      const [, , encoded = ""] = pathname.split("/");
      const id = decodeURIComponent(encoded);
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = req.method === "POST" ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      switch (`${req.method} ${pathname.replace(/^(\/\w+\/)[^/]+/, "$1*")}`) {
        case "GET /jobs": return answer(200, listJobs());
        case "GET /jobs/*/runs": return answer(200, list(id, searchParams.get("after") ?? ""));
        case "POST /jobs/*/claim": return answer(200, transaction(() => claim(id, body)));
        case "POST /jobs/*/renew": return answer(200, transaction(() => renew(id, body)));
        case "POST /runs/*/report": {
          if (!transaction(() => report(id, body))) return answer(409, { error: "this run is not yours any more" });
          console.log(`run ${id}: ${body.outcome}${body.error ? `, ${body.error}` : ""}`);
          return answer(200, {});
        }
        case "GET /artifacts/*": {
          const file = artifacts[id];
          return file === undefined ? answer(404, { error: "no such file" }) : res.writeHead(200, { "content-type": "application/octet-stream" }).end(file);
        }
        default: return answer(404, { error: "no such call" });
      }
    } catch (e) {
      console.error(e);
      answer(500, { error: "something went wrong here" });
    }
  });

  return {
    server,
    db,
    add(job: string, work: Work) {
      db.prepare("INSERT OR IGNORE INTO job (id) VALUES (?)").run(job);
      return Number(db.prepare("INSERT INTO task (job, work) VALUES (?, ?)").run(job, JSON.stringify(work)).lastInsertRowid);
    },
    /** Slaim learns of it when it next renews the runs of the job: there is one less than it has, so it reads which. */
    cancel: (task: number) =>
      transaction(() => {
        db.prepare("UPDATE run SET state = 'cancelled' WHERE task = ? AND state = 'claimed'").run(task);
        db.prepare("UPDATE task SET state = 'cancelled' WHERE id = ? AND state IN ('open', 'running')").run(task);
      }),
    /** Slaim learns of it when it next asks for the jobs. */
    cancelJob: (job: string) =>
      transaction(() => {
        db.prepare("UPDATE run SET state = 'cancelled' WHERE state = 'claimed' AND task IN (SELECT id FROM task WHERE job = ?)").run(job);
        db.prepare("UPDATE task SET state = 'cancelled' WHERE job = ? AND state IN ('open', 'running')").run(job);
        db.prepare("UPDATE job SET state = 'cancelled' WHERE id = ?").run(job);
      }),
  };
}

if (import.meta.main) {
  const { TOKEN, PORT = "8421", POOL = "pool.db" } = process.env;
  if (!TOKEN) throw new Error("set TOKEN to a long random secret, and give Slaim the same");
  const source = taskSource(TOKEN, POOL);
  if (!source.db.prepare("SELECT 1 FROM task").get()) {
    for (let n = 1; n <= 100; n++) {
      source.add("primes-v1", {
        command: `sh primes.sh ${n * 10_000}`,
        resources: { cores: 1, memoryMb: 200 },
        inputs: { "primes.sh": "primes.sh" },
        results: ["result.json"],
      });
    }
  }
  source.server.listen(Number(PORT), "127.0.0.1", () => console.log(`A task source at http://127.0.0.1:${PORT}`));
}
