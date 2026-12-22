import { Autocomplete } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { Link } from "wouter";
import { withQuery } from "../api/client.ts";
import { POLL, useApiQuery, usePagedQuery } from "../api/hooks.ts";
import type { ClusterSummary, Job, JobCounts, Machine, User } from "../api/types.ts";
import { Page, StateChip } from "../components/bits.tsx";
import { AwaitsReply } from "../components/Conversation.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { SearchBox, useSearchDraft } from "../components/SearchBox.tsx";
import { FilterChips, Pager, SegmentBar, taskSegments, totalOf, useLastPageAtMost, UserName, type ChipOption } from "../components/marks.tsx";
import { ago, cores, count, jobTitle, resourceRange } from "../format.ts";
import { pageOf, useQueryParams } from "../useQueryParams.ts";

const PAGE_SIZE = 25;
/** Finished jobs and jobs with failures are shown for this many days, as the title says. */
const DAYS = 7;

/** The filter chips, as the `state` the API takes. */
type Filter = "unfinished" | "running" | "pending" | "queued" | "idle" | "held" | "failures" | "finished" | "all";
const FILTERS: Filter[] = ["unfinished", "running", "pending", "queued", "idle", "held", "failures", "finished", "all"];
const LABELS: Record<Filter, string> = {
  unfinished: "Unfinished",
  running: "Running",
  pending: "Pending",
  queued: "Queued",
  idle: "Idle",
  held: "Held",
  failures: "With failures",
  finished: "Finished",
  all: "All",
};

/** What a job holds now, or why it holds nothing. */
function Now({ job }: { job: Job }) {
  const running = job.taskCounts.running ?? 0;
  if (running > 0) return <>{cores(job.coresInUse)}</>;
  return <StateChip state={job.state} />;
}

/** Its tasks that have not started: in machines' queues, and in the global queue. */
function Waits({ job }: { job: Job }) {
  const pending = job.taskCounts.pending ?? 0;
  const queued = job.taskCounts.queued ?? 0;
  if (!pending && !queued) return null;
  const where = job.pendingOn.length === 1 ? ` on ${job.pendingOn[0]!.machine}` : job.pendingOn.length > 1 ? ` on ${count(job.pendingOn.length)} machines` : "";
  return (
    <span className="muted" title={job.pendingOn.map((q) => `${q.machine}: ${count(q.tasks)}`).join(", ") || undefined}>
      {pending > 0 && `${count(pending)} pending${where}`}
      {pending > 0 && queued > 0 && ", "}
      {queued > 0 && `${count(queued)} ${job.held ? "held" : "queued"}`}
    </span>
  );
}

function Progress({ job }: { job: Job }) {
  const total = totalOf(job.taskCounts);
  const done = (job.taskCounts.succeeded ?? 0) + (job.taskCounts.failed ?? 0) + (job.taskCounts.cancelled ?? 0);
  const failed = job.taskCounts.failed ?? 0;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <SegmentBar segments={taskSegments(job.taskCounts)} total={total} width={120} label={`${count(done)} of ${count(total)} tasks done`} />
      <span className="muted" style={{ fontSize: 12.5, whiteSpace: "nowrap" }}>
        {count(done)} / {count(total)}
        {failed > 0 && <> <span className="fail-text">{count(failed)} failed</span></>}
      </span>
    </div>
  );
}

/**
 * The jobs, a page at a time, filtered on the server. The filters live in
 * the address (`?state=running&user=alice&page=2`), so a view can be linked to.
 */
export function Jobs({ me }: { me: User }) {
  const [params, set] = useQueryParams();
  const filter = (FILTERS as string[]).includes(params.get("state") ?? "") ? (params.get("state") as Filter) : "unfinished";
  const user = params.get("user") ?? "";
  const label = params.get("label") ?? "";
  const q = params.get("q") ?? "";
  const page = pageOf(params, PAGE_SIZE);

  const search = useSearchDraft(q, (text) => set({ q: text }));
  const where = { user, label, q };
  const jobs = usePagedQuery<Job>(
    withQuery("/api/jobs", {
      ...where,
      state: filter === "all" ? undefined : filter,
      days: filter === "finished" || filter === "failures" ? DAYS : undefined,
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE || undefined,
    }),
  );
  useLastPageAtMost(page, PAGE_SIZE, jobs, (p) => set({ page: p > 1 ? String(p) : "" }));
  const counts = useApiQuery<JobCounts>(withQuery("/api/jobs/counts", { ...where, days: DAYS }));
  const summary = useApiQuery<ClusterSummary>("/api/cluster/summary", { poll: POLL.slow });
  const machines = useApiQuery<Machine[]>("/api/machines", { poll: POLL.slow });

  const options: ChipOption<Filter>[] = FILTERS.map((f) => ({ value: f, label: LABELS[f], count: f === "all" ? undefined : counts.data?.[f] }));
  const users = [...new Set([me.login, ...(summary.data?.users?.map((u) => u.user) ?? [])])];
  const labels = [...new Set(machines.data?.flatMap((m) => m.labels) ?? [])].sort();


  return (
    <Page
      title="Jobs"
      small={counts.data && `${count(counts.data.unfinished)} unfinished, ${count(counts.data.finished)} finished in the last ${DAYS} days`}
    >
      <div>
        <div className="filters" style={{ marginTop: 0 }}>
          <FilterChips label="Jobs to show" options={options} value={filter} onChange={(state) => set({ state: state === "unfinished" ? "" : state })} />
          <span className="spacer" />
          <SearchBox
            aria-label="Search jobs"
            placeholder="Name, intent or #id"
            leftSection={<IconSearch size={14} />}
            w={180}
            draft={search}
          />
          <Autocomplete
            aria-label="User"
            placeholder="Everyone"
            w={120}
            data={users}
            defaultValue={user}
            key={user}
            autoCapitalize="none"
            onOptionSubmit={(value) => set({ user: value })}
            onBlur={(e) => set({ user: e.currentTarget.value.trim() })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
          {/* Any label may be typed: jobs may ask for one no machine has (yet); the machines' labels are suggestions. */}
          <Autocomplete
            aria-label="Label"
            placeholder="Any label"
            w={110}
            data={labels}
            defaultValue={label}
            key={`label:${label}`}
            autoCapitalize="none"
            onOptionSubmit={(value) => set({ label: value })}
            onBlur={(e) => set({ label: e.currentTarget.value.trim() })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
        </div>
        <DataTable
          rows={jobs.data?.items}
          error={jobs.error} updatedAt={jobs.dataUpdatedAt}
          rowKey={(j) => j.id}
          empty="No jobs match."
          columns={[
            { header: "Job", title: true, nowrap: true, cell: (j) => <><Link href={`/jobs/${j.id}`}>#{j.id}</Link>{j.awaitingReply && <> <AwaitsReply /></>}</> },
            {
              header: "Name",
              ellipsis: "40%",
              cell: (j) => {
                const title = jobTitle(j.name, j.intent) || `Job #${j.id}`;
                return <Link href={`/jobs/${j.id}`} title={title}>{title}</Link>;
              },
            },
            { header: "Owner", nowrap: true, cell: (j) => <UserName user={j.user} /> },
            { header: "Tasks", nowrap: true, cell: (j) => <Progress job={j} /> },
            { header: "Per task", nowrap: true, cell: (j) => <span className="muted">{j.taskResources ? resourceRange(j.taskResources) : "no tasks yet"}</span> },
            { header: "Cores now", align: "right", nowrap: true, cell: (j) => <Now job={j} /> },
            { header: "Waiting", nowrap: true, cell: (j) => <Waits job={j} /> },
            { header: "Submitted ↓", nowrap: true, cell: (j) => <span className="muted">{ago(j.createdAt)}</span> },
          ]}
          footer={jobs.data && <Pager page={page} pageSize={PAGE_SIZE} total={jobs.data.total} loading={jobs.isPlaceholderData} onChange={(p) => set({ page: p > 1 ? String(p) : "" })} />}
        />
      </div>
    </Page>
  );
}
