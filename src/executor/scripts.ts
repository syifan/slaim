import { randomBytes } from "node:crypto";
import type { OutputFile, PollResult, ProbeResult, TaskSpec, TaskStatus } from "./types.ts";

/**
 * The POSIX sh scripts that slaim runs on workers, and parsers for their
 * output. Workers have nothing installed, so everything here must work with
 * the tools of a stock Linux or macOS.
 *
 * Layout on a worker: a task attempt has the directory
 * `$HOME/<workDir>/users/<user>/jobs/<jobId>/<taskId>-<attempt>/` (the part
 * after the work directory is the attempt's `runDir`). In it:
 *   stdout, stderr    the task's output; the task's working directory is here
 *   .slaim/pid        the wrapper's pid
 *   .slaim/pgid       the process group of the wrapper and the task
 *   .slaim/ident      the wrapper's start time, to tell it from a later process with its pid
 *   .slaim/exit_code  written when the task ends
 *   .slaim/peak_kb    peak memory of the process group, sampled by the wrapper
 */

export const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

const taskRoot = (workDir: string) => `"$HOME"/${sq(workDir)}`;

function heredoc(path: string, content: string): string {
  const delimiter = `SLAIM_${randomBytes(8).toString("hex")}`;
  return `cat > ${path} <<'${delimiter}'\n${content}\n${delimiter}\n`;
}

/**
 * Shell functions shared by the scripts.
 *
 * `ident PID` prints something that identifies a process beyond its pid, so
 * that a recycled pid is not mistaken for it: its start time (in clock ticks
 * since boot from /proc on Linux, as a date from ps elsewhere). It prints
 * nothing if there is no such process.
 *
 * `owns DIR` is true while the wrapper that was started for the task attempt
 * in DIR is alive, is the same process as at launch and still leads the
 * recorded process group. It sets `g` to that group.
 */
const FUNCTIONS = `
ident() {
  if [ -r "/proc/$1/stat" ]; then
    awk '{ print $22 }' "/proc/$1/stat" 2>/dev/null
  else
    ps -o lstart= -p "$1" 2>/dev/null
  fi
}
owns() {
  pid=$(cat "$1/.slaim/pid" 2>/dev/null)
  id=$(cat "$1/.slaim/ident" 2>/dev/null)
  g=$(cat "$1/.slaim/pgid" 2>/dev/null)
  [ -n "$pid" ] && [ -n "$id" ] && [ -n "$g" ] &&
    [ "$(ident "$pid")" = "$id" ] &&
    [ "$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')" = "$g" ]
}
`.trim();

/**
 * Runs the task, samples the memory of its process group and records the
 * exit code. Memory is the sum over the group's processes of VmHWM where
 * /proc has it (Linux) and of RSS from ps elsewhere (macOS); the peak over
 * all samples is kept. Sampling starts every second and backs off to five.
 *
 * The task's environment is applied only to the task: the wrapper keeps the
 * worker's own, so that a task with, say, a restricted PATH cannot break the
 * bookkeeping.
 *
 * On SIGTERM (a kill by slaim, or a shutdown) the wrapper records no exit
 * code, since the task did not end by itself, and stays until nothing else
 * is left in its process group. A later SIGKILL finds the group through the
 * wrapper, so staying is what gets a descendant that ignores SIGTERM killed
 * even when the command's own shell is already gone.
 */
const WRAPPER = `
terminated=
trap 'terminated=1' TERM
(
  . ./.slaim/env.sh
  exec /bin/sh ./.slaim/command.sh
) > stdout 2> stderr &
child=$!
pgid=$(cat .slaim/pgid)
sample() {
  total=0
  for p in $(ps -A -o pgid=,pid= | awk -v g="$pgid" '$1 == g { print $2 }'); do
    kb=$(awk '/^VmHWM:/ { print $2 }' "/proc/$p/status" 2>/dev/null)
    [ -n "$kb" ] || kb=$(ps -o rss= -p "$p" 2>/dev/null | tr -d ' ')
    total=$((total + \${kb:-0}))
  done
  if [ "$total" -gt "$(cat .slaim/peak_kb 2>/dev/null || echo 0)" ]; then
    echo "$total" > .slaim/peak_kb.tmp && mv .slaim/peak_kb.tmp .slaim/peak_kb
  fi
}
(
  n=0
  while kill -0 "$child" 2>/dev/null; do
    sample
    n=$((n + 1))
    if [ "$n" -le 5 ]; then sleep 1; else sleep 5; fi
  done
) &
wait "$child"
code=$?
# A trapped signal interrupts wait; go on waiting until the task has ended.
while kill -0 "$child" 2>/dev/null; do
  wait "$child"
  code=$?
done
if [ -n "$terminated" ]; then
  # Is anything in the group besides this shell and its own helpers (the ps
  # and awk below, at most two levels down)?
  others() {
    ps -A -o pgid=,pid=,ppid= | awk -v g="$pgid" -v me="$$" '
      $1 == g { parent[$2] = $3 }
      END {
        for (p in parent) if (p != me && parent[p] != me && parent[parent[p]] != me) found = 1
        exit found ? 0 : 1
      }'
  }
  while others; do sleep 1; done
  exit 0
fi
echo "$code" > .slaim/exit_code.tmp && mv .slaim/exit_code.tmp .slaim/exit_code
`.trim();

/**
 * Starts a task so that it outlives the SSH session. sshd gives every session
 * its own process group, which the task inherits; that group is what a kill
 * signals later. (There is no `setsid` command on macOS.)
 */
export function startScript(workDir: string, spec: TaskSpec): string {
  const env = Object.entries(spec.env)
    .map(([k, v]) => `export ${k}=${sq(v)}`)
    .join("\n");
  return [
    "set -eu",
    FUNCTIONS,
    `d=${taskRoot(workDir)}/${sq(spec.runDir)}`,
    `mkdir -p "$d/.slaim"`,
    `cd "$d"`,
    heredoc(".slaim/env.sh", env),
    heredoc(".slaim/command.sh", spec.command),
    heredoc(".slaim/wrapper.sh", WRAPPER),
    `ps -o pgid= -p $$ | tr -d ' ' > .slaim/pgid`,
    `nohup /bin/sh .slaim/wrapper.sh > /dev/null 2>&1 < /dev/null &`,
    `echo $! > .slaim/pid`,
    `ident $! > .slaim/ident || true`,
  ].join("\n");
}

const METRICS = `
if [ -r /proc/loadavg ]; then
  echo "load1 $(cut -d' ' -f1 /proc/loadavg)"
  echo "freemem_kb $(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo)"
else
  echo "load1 $(sysctl -n vm.loadavg | awk '{ print $2 }')"
  vm_stat | awk -v size="$(sysctl -n hw.pagesize)" '
    /^Pages (free|inactive|speculative|purgeable)/ { n += $NF }
    END { printf "freemem_kb %d\\n", n * size / 1024 }'
fi
echo "freedisk_kb $(df -Pk "$HOME" | awk 'NR == 2 { print $4 }')"
`.trim();

/** How much of an exited task's stderr the poll brings back (as hex, so that any bytes fit on one line). */
export const STDERR_TAIL_BYTES = 500;

/**
 * Kills are sent to a task's process group, and only while `owns` holds: a
 * record left from before a reboot, whose pid and group now belong to
 * something else, is skipped. SIGTERM first; SIGKILL five seconds later if
 * the wrapper is still there, i.e. the task ignored SIGTERM.
 */
export function pollScript(workDir: string, watch: string[], kill: string[]): string {
  return `
${FUNCTIONS}
mkdir -p ${taskRoot(workDir)} && cd ${taskRoot(workDir)} || exit 1
for t in ${kill.map(sq).join(" ")}; do
  if owns "$t"; then
    kill -s TERM -- "-$g" 2>/dev/null
    (sleep 5; owns "$t" && kill -s KILL -- "-$g" 2>/dev/null) > /dev/null 2>&1 &
  fi
done
for t in ${watch.map(sq).join(" ")}; do
  s="$t/.slaim"
  if [ -f "$s/exit_code" ]; then
    st="exited $(cat "$s/exit_code")"
  elif owns "$t"; then
    st="running -"
  elif [ -f "$s/exit_code" ]; then
    st="exited $(cat "$s/exit_code")"
  else
    st="gone -"
  fi
  # Like stderr below, only from a regular file: the task can reach .slaim.
  if [ -f "$s/peak_kb" ] && [ ! -L "$s/peak_kb" ]; then pk=$(cat "$s/peak_kb" 2>/dev/null); else pk=; fi
  echo "task $t $st \${pk:--}"
  case "$st" in
    # Only from a regular file: a task may have made its stderr a FIFO or a
    # link, and reading that could block the poll of the whole machine.
    exited*) if [ -f "$t/stderr" ] && [ ! -L "$t/stderr" ]; then
        echo "stderr $t $(tail -c ${STDERR_TAIL_BYTES} "$t/stderr" 2>/dev/null | od -An -v -tx1 | tr -d ' \\n')"
      fi ;;
  esac
done
${METRICS}
echo done
`.trim();
}

function fields(output: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of output.split("\n")) {
    const space = line.indexOf(" ");
    if (space > 0) map.set(line.slice(0, space), line.slice(space + 1).trim());
  }
  return map;
}

function number(map: Map<string, string>, key: string): number {
  const n = Number(map.get(key));
  if (map.get(key) === undefined || map.get(key) === "" || !Number.isFinite(n)) {
    throw new Error(`worker reported no valid ${key}`);
  }
  return n;
}

export function parsePoll(output: string): PollResult {
  const lines = output.trim().split("\n");
  if (lines.at(-1) !== "done") throw new Error("incomplete poll output");
  const tasks = new Map<string, TaskStatus>();
  const stderr = new Map<string, string>();
  for (const line of lines) {
    const [kind, dir, state, code, peak] = line.split(" ");
    if (kind === "stderr" && dir) {
      // Cut at an arbitrary byte, so the first character may be broken: it decodes as a replacement character.
      const text = Buffer.from(state ?? "", "hex").toString("utf8");
      if (text) stderr.set(dir, text);
      continue;
    }
    if (kind !== "task" || !dir) continue;
    const peakMemoryMb = peak === undefined || peak === "-" ? null : Number(peak) / 1024;
    if (state === "exited") tasks.set(dir, { state, exitCode: Number(code), peakMemoryMb, stderrTail: null });
    else if (state === "running" || state === "gone") tasks.set(dir, { state, peakMemoryMb });
  }
  for (const [dir, text] of stderr) {
    const status = tasks.get(dir);
    if (status?.state === "exited") status.stderrTail = text;
  }
  const f = fields(output);
  return {
    tasks,
    load1: number(f, "load1"),
    freeMemoryMb: number(f, "freemem_kb") / 1024,
    freeDiskMb: number(f, "freedisk_kb") / 1024,
  };
}

const REQUIRED_TOOLS = ["curl", "ps", "awk", "nohup", "df", "find", "tar", "tail", "od"];

export function probeScript(workDir: string): string {
  return `
mkdir -p ${taskRoot(workDir)} || exit 1
case "$(uname -s)" in Linux) os=linux ;; Darwin) os=macos ;; *) os=$(uname -s) ;; esac
case "$(uname -m)" in x86_64|amd64) arch=x86_64 ;; aarch64|arm64) arch=arm64 ;; *) arch=$(uname -m) ;; esac
echo "os $os"
echo "arch $arch"
echo "cores $(getconf _NPROCESSORS_ONLN)"
if [ "$os" = macos ]; then
  echo "memory_kb $(($(sysctl -n hw.memsize) / 1024))"
else
  echo "memory_kb $(awk '/^MemTotal:/ { print $2 }' /proc/meminfo)"
fi
${METRICS}
if command -v nvidia-smi > /dev/null 2>&1; then
  gpus=$(nvidia-smi --query-gpu=index --format=csv,noheader 2>/dev/null | grep -c .)
elif command -v rocm-smi > /dev/null 2>&1; then
  gpus=$(rocm-smi --showid 2>/dev/null | sed -n 's/^GPU\\[\\([0-9]*\\)\\].*/\\1/p' | sort -u | grep -c .)
elif [ "$os" = macos ]; then
  gpus=$(system_profiler SPDisplaysDataType 2>/dev/null | grep -c 'Chipset Model')
else
  gpus=0
fi
echo "gpus $gpus"
missing=
for tool in ${REQUIRED_TOOLS.join(" ")}; do
  command -v "$tool" > /dev/null 2>&1 || missing="$missing $tool"
done
echo "missing $missing"
`.trim();
}

export function parseProbe(output: string): ProbeResult {
  const f = fields(output + "\n");
  const os = f.get("os");
  const arch = f.get("arch");
  if (!os || !arch) throw new Error("worker reported no OS or architecture");
  return {
    os,
    arch,
    cores: number(f, "cores"),
    memoryMb: number(f, "memory_kb") / 1024,
    freeDiskMb: number(f, "freedisk_kb") / 1024,
    load1: number(f, "load1"),
    freeMemoryMb: number(f, "freemem_kb") / 1024,
    gpus: number(f, "gpus"),
    missingTools: (f.get("missing") ?? "").split(" ").filter(Boolean),
  };
}

/** Exit status of the file scripts when the directory or file does not exist. */
export const NOT_FOUND = 44;

export function listScript(workDir: string, runDir: string): string {
  return `
cd ${taskRoot(workDir)}/${sq(runDir)} 2>/dev/null || exit ${NOT_FOUND}
find . -path ./.slaim -prune -o -type f -print | while IFS= read -r f; do
  echo "$(wc -c < "$f" | tr -d ' ') \${f#./}"
done
`.trim();
}

export function parseList(output: string): OutputFile[] {
  return output
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const space = line.indexOf(" ");
      return { path: line.slice(space + 1), size: Number(line.slice(0, space)) };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}

/** Succeeds if the task's directory exists, or with `path` if that file exists in it. */
export const existsScript = (workDir: string, runDir: string, path?: string) =>
  path === undefined
    ? `[ -d ${taskRoot(workDir)}/${sq(runDir)} ] || exit ${NOT_FOUND}`
    : `[ -f ${taskRoot(workDir)}/${sq(runDir)}/${sq(path)} ] || exit ${NOT_FOUND}`;

export const catScript = (workDir: string, runDir: string, path: string) =>
  `exec cat ${taskRoot(workDir)}/${sq(runDir)}/${sq(path)}`;

export const archiveScript = (workDir: string, runDir: string) =>
  `cd ${taskRoot(workDir)}/${sq(runDir)} && exec tar -czf - --exclude ./.slaim .`;
