import { Link } from "wouter";
import { POLL, useApiQuery } from "../api/hooks.ts";
import type { JobBriefing, WaitingKind } from "../api/types.ts";
import { ago, count, sizeRange } from "../format.ts";
import { runPath } from "./agent.tsx";
import { QueryError, Section } from "./bits.tsx";
import { DataTable } from "./DataTable.tsx";

/** Why tasks came back, as counted here: the history of each says it in full. */
const WHY: Record<string, string> = {
  low_memory: "out of memory",
  memory_limit: "out of memory",
  time_limit: "out of time",
  machine_lost: "lost",
  process_gone: "lost",
  start_failed: "not started",
  too_large: "too large for the machine",
  access_lost: "account not working",
};

function cameBack({ cameBack }: WaitingKind): string {
  const counts = new Map<string, number>();
  for (const [reason, n] of Object.entries(cameBack)) {
    const why = WHY[reason] ?? reason;
    counts.set(why, (counts.get(why) ?? 0) + n);
  }
  return [...counts].map(([why, n]) => `${count(n)} ${why}`).join(", ");
}

/** What the policy agent is told of a job's tasks in the global queue: their kinds, as they wait now, and what a smaller model noted about them. */
export function Briefing({ path }: { path: string }) {
  const query = useApiQuery<JobBriefing>(`${path}/briefing`, { poll: POLL.slow });
  const { briefing, waiting = [] } = query.data ?? {};
  if (!query.error && !waiting.length) return null;
  return (
    <Section title="Briefing" hint="What the policy agent is told of the tasks that wait in the global queue. A smaller model writes it, for up to 100 tasks at a time, from the records of earlier tasks.">
      <QueryError error={query.error} updatedAt={query.data && query.dataUpdatedAt} />
      {query.data && !briefing && <p className="sub">None is written yet.</p>}
      {waiting.length > 0 && (
        <DataTable
          rows={waiting}
          rowKey={(k) => k.kind ?? ""}
          empty=""
          columns={[
            { header: "Kind", title: true, cell: (k) => (k.kind === null ? <span className="muted">not briefed yet</span> : <span style={{ overflowWrap: "anywhere" }}>{k.kind}</span>) },
            { header: "Waiting", align: "right", cell: (k) => count(k.tasks) },
            { header: "Came back", cell: (k) => cameBack(k) },
            { header: "Memory", align: "right", nowrap: true, cell: (k) => (k.memoryMb ? sizeRange({ min: k.memoryMb.lowest, max: k.memoryMb.highest }) : k.kind !== null && <span className="muted">not known</span>) },
          ]}
        />
      )}
      {briefing && (
        <>
          {briefing.notes.length > 0 && (
            <div className="rule-list">
              {briefing.notes.map((n, i) => <div key={i} style={{ overflowWrap: "anywhere" }}><b>{n.kind}</b>: {n.text}</div>)}
            </div>
          )}
          <div className="muted">{briefing.count > 1 ? `The last of ${count(briefing.count)} was written` : "Written"} {ago(briefing.at)}, in <Link href={runPath(briefing.runId)}>run #{briefing.runId}</Link>.</div>
        </>
      )}
    </Section>
  );
}
