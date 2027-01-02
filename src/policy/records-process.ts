/**
 * Answers questions about the records, in a process of its own (see
 * records.ts): one request as JSON on stdin, one answer on stdout. So a slow
 * question does not hold up the head, and is stopped by killing the process.
 *
 * The questions are SQL that a model wrote. They are run on a connection that
 * cannot write, and may read no column that the views below do not show: not
 * the settings with the API keys, no tokens, no messages. Every user may read
 * what they show, of all jobs; that `pool` can be of some tasks only keeps a
 * model to its task, and is no barrier.
 */
import { DatabaseSync, constants, type SQLOutputValue } from "node:sqlite";
import { text } from "node:stream/consumers";

/** What is asked for: SQL to be run on the database at `path`. */
export interface Request {
  path: string;
  /** Then `pool` holds only those of these tasks that wait: of each job, by its id, those with these indices. */
  tasks?: [jobId: number, indices: number[]][] | undefined;
  /** Each one SELECT. All of them see the same state. */
  sql: string[];
  /** Show no more than so many rows of each, and of their text. Without it all rows are returned. */
  shown?: { rows: number; characters: number } | undefined;
  /** Without `shown`: only these columns of each row, and the beginning of a text. */
  columns?: string[] | undefined;
  /** Also sum up these tasks, which are of one job. */
  summary?: boolean | undefined;
}

type Row = Record<string, SQLOutputValue>;
export interface Answer {
  /** Of each question the rows, and how many there are in all. */
  results: { rows: Row[]; total: number }[];
  summary?: string;
}

/** Earlier attempts beyond the latest so many are left out, so that questions do not take longer and longer. */
const ATTEMPTS = 200_000;
/** A question may use so much memory. */
const MEMORY_BYTES = 1024 ** 3;

/** The attempts of tasks that are over, by the event that ended them, also if they did not get as far as to run. */
const ENDED = "(e.ranMs IS NOT NULL OR e.reason IN ('start_failed', 'low_memory', 'machine_lost', 'process_gone', 'time_limit', 'memory_limit', 'exited', 'input_missing')) AND e.state <> 'running'";
/** What Slurm was asked for stands with the event that handed the attempt over, not with the one that ended it. */
const asked = (ended: string) => `(SELECT max(askedMinutes) FROM main.task_events WHERE taskId = ${ended}.taskId AND attempt = ${ended}.attempt)`;

/**
 * What models may read. Times are UTC. The prompts explain the columns: see
 * `VIEWS` in records.ts. What the waiting tasks declare of memory is not
 * there: often a guess for all alike, the model for briefings took it for the
 * least that they need, whatever the records said.
 */
const views = (some: boolean) => `
CREATE TEMP VIEW jobs AS SELECT id, name, user, held, datetime(createdAt / 1000, 'unixepoch') AS submittedAt FROM main.jobs;
CREATE TEMP VIEW pool AS
  SELECT t.jobId AS job, t.idx, t.attempt, t.command, t.env, t.cores, t.gpus, t.diskMb, t.estimateMinutes AS declaredMinutes,
    (SELECT count(*) FROM main.task_events WHERE taskId = t.id AND reason = 'started') AS timesRun,
    b.reason AS cameBackFor, b.machine AS cameBackFrom, round(coalesce(b.memoryMb, b.peakMemoryMb)) AS usedThenMb, round(b.ranMs / 60000.0, 1) AS ranThenMinutes, ${asked("b")} AS askedThenMinutes,
    s.kind, s.memoryMb AS needsMemoryMb, s.basis
  FROM ${some ? "temp.given g CROSS JOIN main.tasks t ON t.jobId = g.job AND t.idx = g.idx" : "main.tasks t"}
    LEFT JOIN main.task_events b ON b.id = (SELECT max(id) FROM main.task_events WHERE taskId = t.id
      AND reason IN ('start_failed', 'low_memory', 'machine_lost', 'process_gone', 'time_limit', 'memory_limit', 'too_large', 'access_lost'))
    LEFT JOIN main.task_briefings s ON s.taskId = t.id AND s.attempt = t.attempt AND s.briefingId IS NOT NULL
  WHERE t.state = 'queued';
CREATE TEMP VIEW runs AS
  SELECT t.jobId AS job, t.idx, e.attempt, t.command, t.env, t.cores, t.gpus, e.machine, iif(e.reason = 'exited', e.state, e.reason) AS outcome,
    round(coalesce(e.peakMemoryMb, e.memoryMb)) AS peakMemoryMb, e.bookedMemoryMb, round(e.ranMs / 60000.0, 1) AS minutes, ${asked("e")} AS askedMinutes, e.exitCode,
    iif(e.state = 'failed', t.errorLine, NULL) AS error, iif(e.state = 'failed', t.failureKey, NULL) AS failureKey, datetime(e.at / 1000, 'unixepoch') AS endedAt
  FROM main.task_events e JOIN main.tasks t ON t.id = e.taskId
  WHERE ${ENDED} AND e.id >= (SELECT coalesce(min(id), 0) FROM (SELECT id FROM main.task_events e WHERE ${ENDED} ORDER BY id DESC LIMIT ${ATTEMPTS}));`;

/** Opens the database so that only the views can be read, and nothing written. */
function open({ path, tasks }: Request): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  // What does not fit in memory would go to files, which a service may not be able to write.
  db.exec(`PRAGMA temp_store = MEMORY; PRAGMA hard_heap_limit = ${MEMORY_BYTES}; PRAGMA busy_timeout = 5000;`);
  db.exec("CREATE TEMP TABLE given (job INTEGER, idx INTEGER, PRIMARY KEY (job, idx)) WITHOUT ROWID");
  for (const [job, indices] of tasks ?? []) db.prepare("INSERT INTO temp.given SELECT ?, value FROM json_each(?)").run(job, JSON.stringify(indices));
  db.exec(views(tasks !== undefined));
  // All questions see the same state.
  db.exec("BEGIN");

  // The columns that the views themselves read are all that may be read of the database, by whatever way.
  const allowed = new Set<string>();
  const hidden = new Set(["sqlite_master", "sqlite_schema", ...db.prepare("SELECT name FROM main.sqlite_master WHERE type = 'table'").all().map((t) => (t.name as string).toLowerCase())]);
  db.setAuthorizer((action, table, column, database) => {
    if (action === constants.SQLITE_READ && database === "main") allowed.add(`${table}.${column}`), hidden.delete(table!.toLowerCase());
    return constants.SQLITE_OK;
  });
  for (const view of ["jobs", "pool", "runs"]) db.prepare(`SELECT * FROM ${view}`);
  db.setAuthorizer((action, a, b, database) => {
    switch (action) {
      case constants.SQLITE_SELECT:
      case constants.SQLITE_RECURSIVE:
        return constants.SQLITE_OK;
      case constants.SQLITE_FUNCTION:
        return b === "load_extension" ? constants.SQLITE_DENY : constants.SQLITE_OK;
      case constants.SQLITE_READ:
        // Without a column only the number of rows is read. What `json_each` and the like return comes from what was read.
        return (b === "" && !hidden.has(a!.toLowerCase())) || database === "temp" || a === "json_each" || a === "json_tree" || allowed.has(`${a}.${b}`) ? constants.SQLITE_OK : constants.SQLITE_DENY;
      default:
        return constants.SQLITE_DENY;
    }
  });
  return db;
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n).toWellFormed()}…` : s);
/** Of an error the end tells as much as the beginning. */
const middleCut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n / 2).toWellFormed()} … ${s.slice(-n / 2).toWellFormed()}` : s);
/** Long texts in a row are cut, so that one row can always be shown. Bytes would become a text many times as long. */
const shortened = (row: Row, n: number): Row =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "string" ? cut(v, n) : v instanceof Uint8Array ? `(${v.length} bytes)` : v]));

function ask(db: DatabaseSync, sql: string, { shown, columns }: Request): Answer["results"][number] {
  const rows: Row[] = [];
  let total = 0;
  let room = shown?.characters ?? Infinity;
  for (const row of db.prepare(sql).iterate() as Iterable<Row>) {
    total++;
    if (!shown) rows.push(shortened(columns ? Object.fromEntries(columns.filter((c) => c in row).map((c) => [c, row[c]!])) : row, 200));
    else if (rows.length < shown.rows && room > 0) {
      const short = shortened(row, shown.characters / Math.max(4, Object.keys(row).length));
      room -= JSON.stringify(short).length;
      if (room > 0 || rows.length === 0) rows.push(short);
    }
  }
  return { rows, total };
}

// ---- the summary: facts that a program can say of waiting tasks of any job, without knowing what they are

const SHOWN = { command: 600, value: 60, example: 24, tasks: 15, errors: 10, variables: 40, kinds: 60 };

const table = (head: string[], rows: (string | number | null)[][]) =>
  [head, head.map(() => "---"), ...rows].map((r) => `| ${r.map((x) => String(x ?? "").replaceAll(/\s+/g, " ").replaceAll("|", "\\|")).join(" | ")} |`).join("\n");

function summary(db: DatabaseSync, jobId: number): string {
  const all = (sql: string, ...args: number[]) => db.prepare(sql).all(...args) as Row[];
  /** How many tasks have each value of each variable; with `only` of these variables. */
  const values = (from: string, only?: Set<string>) => {
    const of = new Map<string, Map<string, number>>();
    for (const { env } of db.prepare(`SELECT env FROM ${from}`).iterate() as Iterable<{ env: string }>) {
      for (const [name, value] of Object.entries(JSON.parse(env) as Record<string, string>)) {
        if (only && !only.has(name)) continue;
        let counts = of.get(name);
        if (!counts) of.set(name, (counts = new Map()));
        counts.set(value, (counts.get(value) ?? 0) + 1);
      }
    }
    return of;
  };

  const { tasks, fresh, commands, unlike } = all(
    "SELECT count(*) AS tasks, sum(timesRun = 0) AS fresh, count(DISTINCT command) AS commands, count(DISTINCT cores || ' ' || gpus) AS unlike FROM pool",
  )[0] as { tasks: number; fresh: number; commands: number; unlike: number };
  const { cores, gpus } = all("SELECT cores, gpus FROM pool LIMIT 1")[0] ?? {};
  const here = values("pool");
  const varying = [...here].filter(([, counts]) => counts.size > 1 || [...counts.values()][0]! < tasks).sort((a, b) => a[1].size - b[1].size).slice(0, SHOWN.variables);
  const before: typeof here = varying.length ? values("runs", new Set(varying.map(([name]) => name))) : new Map();
  // Those that can stand in a table of examples.
  const short = varying.map(([name]) => name).filter((name) => [...here.get(name)!.keys()].every((v) => v.length <= SHOWN.value)).slice(0, 12);
  // Spread over them, the same each time.
  const some = (which: string) => all(`SELECT * FROM pool WHERE ${which} ORDER BY (idx * 7919) % 100003 LIMIT ${SHOWN.tasks}`);

  const back = all("SELECT cameBackFor, cameBackFrom, count(*) AS n, min(usedThenMb) AS low, max(usedThenMb) AS high, min(ranThenMinutes) AS short, max(ranThenMinutes) AS long FROM pool WHERE cameBackFor IS NOT NULL GROUP BY 1, 2 ORDER BY n DESC");
  const outcomes = all("SELECT outcome, machine, count(*) AS n, max(endedAt) AS latest FROM runs WHERE job = ? GROUP BY 1, 2 ORDER BY 2, n DESC", jobId);
  const errors = all(`SELECT error, exitCode, count(*) AS n, group_concat(DISTINCT machine) AS machines, max(endedAt) AS latest, max(idx) AS example FROM runs WHERE job = ? AND outcome = 'failed' GROUP BY failureKey ORDER BY n DESC LIMIT ${SHOWN.errors}`, jobId);
  const kinds = all(`SELECT b.kind, count(*) AS n FROM main.task_briefings b JOIN main.tasks t ON t.id = b.taskId WHERE t.jobId = ? AND b.briefingId IS NOT NULL GROUP BY 1 ORDER BY 2 DESC LIMIT ${SHOWN.kinds}`, jobId);
  const range = (low: SQLOutputValue | undefined, high: SQLOutputValue | undefined) => (low == null ? "" : low === high ? `${low}` : `${low} to ${high}`);

  return [
    `${tasks} waiting ${tasks === 1 ? "task" : "tasks"} of job ${jobId}, ${fresh} of them never ran. They have ${commands === 1 ? "one and the same command" : `${commands} different commands`}, and ${unlike === 1 ? `each asks for ${cores} cores and ${gpus} GPUs` : "ask for different numbers of cores and GPUs"}.`,
    "",
    commands === 1 ? "The command, its beginning:" : "One of the commands, its beginning:",
    "",
    "```",
    cut((all("SELECT command FROM pool ORDER BY idx LIMIT 1")[0]?.command as string | undefined) ?? "", SHOWN.command),
    "```",
    ...(varying.length
      ? [
          "", "Variables in `env` that differ between them, and how many of their values also occur in `runs`:", "",
          table(["Variable", "Different values", "Also in runs", "Commonest (tasks)"], varying.map(([name, counts]) => [
            name, counts.size, [...counts.keys()].filter((v) => before.get(name)?.has(v)).length,
            [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([v, n]) => `${cut(v, SHOWN.example)} (${n})`).join(", "),
          ])),
        ]
      : []),
    ...(back.length
      ? ["", "Those that came back, by why and from where:", "", table(["Why", "Machine", "Tasks", "Memory then (MB)", "Had run (minutes)"], back.map((r) => [r.cameBackFor, r.cameBackFrom, r.n, range(r.low, r.high), range(r.short, r.long)] as (string | number | null)[]))]
      : []),
    ...(outcomes.length
      ? ["", "How all attempts of this job ended so far, by machine:", "", table(["Machine", "Outcomes", "Latest"], [...Map.groupBy(outcomes, (r) => r.machine)].map(([machine, of]) => [machine as string, of.map((r) => `${r.outcome} ${r.n}`).join(", "), of.map((r) => String(r.latest)).sort().at(-1)!]))]
      : []),
    ...(errors.length
      ? ["", "Its failed tasks, by the last line that they wrote, those together in which it differs only in numbers, paths and the like:", "", table(["Last line", "Exit code", "Tasks", "Machines", "Latest", "One of them (idx)"], errors.map((r) => [middleCut(String(r.error ?? ""), 200), r.exitCode, r.n, cut(String(r.machines), 200), r.latest, r.example] as (string | number | null)[]))]
      : []),
    ...(kinds.length
      ? ["", "Kinds that briefings on tasks of this job have named before, each with how many tasks it was. What is of the same kind gets the same name:", "", ...kinds.map((r) => `- ${r.kind} (${r.n})`)]
      : []),
    "", "Some of these tasks:", "",
    table(["idx", ...(commands === 1 ? [] : ["command"]), ...short, "timesRun", "cameBackFor", "usedThenMb"], [...some("timesRun > 0"), ...some("timesRun = 0")].map((r) => {
      const env = JSON.parse(r.env as string) as Record<string, string>;
      return [r.idx, ...(commands === 1 ? [] : [cut(r.command as string, 120)]), ...short.map((name) => env[name] ?? null), r.timesRun, r.cameBackFor, r.usedThenMb] as (string | number | null)[];
    })),
  ].join("\n");
}

const request = JSON.parse(await text(process.stdin)) as Request;
let answer: Answer | { error: string };
try {
  const db = open(request);
  answer = { results: request.sql.map((sql) => ask(db, sql, request)), ...(request.summary ? { summary: summary(db, request.tasks![0]![0]) } : {}) };
} catch (e) {
  answer = { error: (e as Error).message };
}
process.stdout.write(JSON.stringify(answer));
