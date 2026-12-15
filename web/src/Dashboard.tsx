import { useApi } from "./api.ts";
import { Bar, gb, Table, Tag, when } from "./common.tsx";

export function Dashboard() {
  const machines = useApi<any[]>("/api/machines");
  const jobs = useApi<any[]>("/api/jobs?active=true&limit=200");
  const running = useApi<any[]>("/api/tasks?state=running&limit=500");
  const failed = useApi<any[]>("/api/tasks?state=failed&limit=50");
  const memory = useApi<any[]>("/api/memory");
  const reservations = useApi<any[]>("/api/reservations");
  const owner = new Map((jobs.data ?? []).map((j) => [j.id, j.user]));
  const mismatches = memory.data?.filter((g) => g.mismatch);

  return (
    <>
      {machines.error && <p className="error">{machines.error}</p>}
      <h2>Machines</h2>
      <Table
        rows={machines.data}
        rowKey={(m) => m.name}
        empty="No machines yet. An admin adds them on the Admin page."
        columns={{
          Machine: (m) => <b>{m.name}</b>,
          Status: (m) => <><Tag value={m.draining ? "draining" : m.status} /> <span className="error">{m.error}</span></>,
          System: (m) => m.os && `${m.os} ${m.arch}`,
          Labels: (m) => m.labels.join(", "),
          Preference: (m) => m.preference,
          Tasks: (m) => m.runningTasks,
          Cores: (m) => <>{m.usedCores} / {m.capacity.cores} <Bar used={m.usedCores} total={m.capacity.cores} /></>,
          "Memory scheduled": (m) => (
            <span title="What the scheduler books for the running tasks, after learning their real memory use">
              {gb(m.scheduledMemoryMb)} / {gb(m.capacity.memoryMb)} <Bar used={m.scheduledMemoryMb} total={m.capacity.memoryMb} />
            </span>
          ),
          "Memory declared": (m) => gb(m.usedMemoryMb),
          GPUs: (m) => `${m.usedGpus} / ${m.capacity.gpus}`,
          "Measured load": (m) => m.load1?.toFixed(1),
          "Free memory": (m) => m.freeMemoryMb != null && gb(m.freeMemoryMb),
          "Free disk": (m) => m.freeDiskMb != null && gb(m.freeDiskMb),
        }}
      />

      {reservations.data && reservations.data.length > 0 && (
        <>
          <h2>Reservations</h2>
          <Table
            rows={reservations.data}
            empty=""
            columns={{ Machine: (r) => r.machine, "Reserved for": (r) => r.user, From: (r) => when(r.startsAt), Until: (r) => when(r.endsAt), Reason: (r) => r.reason }}
          />
        </>
      )}

      <h2>Jobs in the queue</h2>
      <Table
        rows={jobs.data}
        empty="No unfinished jobs."
        columns={{
          Job: (j) => <>#{j.id} {j.name}</>,
          User: (j) => j.user,
          State: (j) => <Tag value={j.state} />,
          Priority: (j) => j.priority,
          "Per task": (j) => `${j.cores} cores, ${gb(j.memoryMb)}${j.gpus ? `, ${j.gpus} GPU` : ""}`,
          Tasks: (j) => Object.entries(j.taskCounts).map(([state, n]) => `${n} ${state}`).join(", "),
          Intent: (j) => j.intent,
          Submitted: (j) => when(j.createdAt),
        }}
      />

      <h2>Running tasks</h2>
      <Table
        rows={running.data}
        empty="Nothing is running."
        columns={{
          Task: (t) => `#${t.id} (job ${t.jobId})`,
          User: (t) => owner.get(t.jobId),
          Machine: (t) => t.machine,
          Command: (t) => <div className="mono cmd" title={t.command}>{t.command}</div>,
          "Peak memory": (t) => t.peakMemoryMb != null && gb(t.peakMemoryMb),
          Started: (t) => when(t.startedAt),
        }}
      />

      <h2>Failed tasks</h2>
      <Table
        rows={failed.data}
        empty="No failed tasks."
        columns={{
          Task: (t) => `#${t.id} (job ${t.jobId})`,
          Machine: (t) => t.machine,
          "Exit code": (t) => t.exitCode,
          Command: (t) => <div className="mono cmd" title={t.command}>{t.command}</div>,
          Finished: (t) => when(t.finishedAt),
        }}
      />

      <h2>Memory: declared and observed differ</h2>
      <Table
        rows={mismatches}
        empty="No large differences between declared and observed memory."
        columns={{
          Job: (g) => `#${g.jobId}`,
          User: (g) => g.user,
          Command: (g) => <div className="mono cmd" title={g.fingerprint}>{g.fingerprint}</div>,
          Declared: (g) => gb(g.declaredMb),
          "Observed peak": (g) => gb(g.observedPeakMb),
          "Scheduled now (tasks still to run)": (g) => (g.scheduledMb == null ? "none left" : gb(g.scheduledMb)),
          "": (g) => <Tag value={g.mismatch} />,
        }}
      />
    </>
  );
}
