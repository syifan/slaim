import { Anchor, Button, CloseButton, Group, Stack, Text } from "@mantine/core";
import { useState } from "react";
import { Link } from "wouter";
import { api, withQuery } from "../api/client.ts";
import { POLL, useAction, useApiQuery, usePagedQuery } from "../api/hooks.ts";
import type { AgentRun, AgentStatus, FailureGroup, FileEntry, Job, JobProgress, Task, TaskState, User } from "../api/types.ts";
import { Failing, runPath, RunState } from "../components/agent.tsx";
import { Notice, QueryError, Section, StateChip } from "../components/bits.tsx";
import { FinishedBars } from "../components/charts.tsx";
import { CancelTask } from "../components/CancelTask.tsx";
import { Conversation } from "../components/Conversation.tsx";
import { confirmDestructive } from "../components/confirm.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { SearchBox, useSearchDraft } from "../components/SearchBox.tsx";
import { FileList } from "../components/FileList.tsx";
import { FilterChips, Pager, SegmentBar, taskSegments, totalOf, useLastPageAtMost, UserName, type ChipOption } from "../components/marks.tsx";
import { ago, count, duration, plural, resourceRange, sameUser, size, when } from "../format.ts";
import { DANGER } from "../theme.ts";
import { pageOf, useQueryParams } from "../useQueryParams.ts";
import { TaskModal } from "./TaskModal.tsx";

const PAGE_SIZE = 25;

/** A failure's last line as shown: groups keep it whole (up to the 500 bytes kept), pages shorten it. */
const shorten = (line: string, length = 200) => (line.length > length ? `${line.slice(0, length)}…` : line);

/** The task filters, as the `state` the API takes; `all` takes none. */
type TaskFilter = "all" | TaskState;
const TASK_FILTERS: { value: TaskFilter; label: string; of: TaskState[] }[] = [
  { value: "all", label: "All", of: [] },
  { value: "running", label: "Running", of: ["running"] },
  { value: "pending", label: "Pending", of: ["pending"] },
  { value: "queued", label: "Queued", of: ["queued"] },
  { value: "failed", label: "Failed", of: ["failed"] },
  { value: "succeeded", label: "Succeeded", of: ["succeeded"] },
  { value: "cancelled", label: "Cancelled", of: ["cancelled"] },
];
/** Shown also when the job has none of them. */
const ALWAYS: TaskFilter[] = ["all", "running", "pending", "queued", "failed", "succeeded"];

/**
 * Address parameters of the task list: `tasks` (the filter), `machine`, `q`,
 * `failure` (one failure group, by its key), `page`; and the search being typed.
 */
function useTaskParams(job: Job | undefined) {
  const [params, apply] = useQueryParams();
  const asked = params.get("tasks");
  // Without a filter in the address: the failed tasks if the job had failures
  // when its page opened, as those are what one wants to see first; else all.
  // Decided once per job, so that a failure arriving later does not switch
  // the list under the reader.
  const [opened, setOpened] = useState<{ jobId: number; filter: TaskFilter } | null>(null);
  if (job && opened?.jobId !== job.id) setOpened({ jobId: job.id, filter: job.taskCounts.failed ? "failed" : "all" });
  const fallback = opened && opened.jobId === job?.id ? opened.filter : "all";
  const filter: TaskFilter = TASK_FILTERS.some((f) => f.value === asked) ? (asked as TaskFilter) : fallback;
  const q = params.get("q") ?? "";
  const search = useSearchDraft(q, (text) => apply({ q: text || null }));
  return {
    filter,
    q,
    search,
    machine: params.get("machine") || undefined,
    /** A failure group's key: the address holds no task output. */
    failure: params.get("failure") || undefined,
    page: pageOf(params, PAGE_SIZE),
    openTask: Number(params.get("task")) || null,
    /**
     * Sets parameters, as `useQueryParams` does; a change that sets `q`
     * replaces what is being typed.
     */
    set: (changes: Record<string, string | null>) => {
      if ("q" in changes) search.replace(changes.q ?? "");
      apply(changes);
    },
  };
}

type Params = ReturnType<typeof useTaskParams>;

function Tasks({ job, p, groups, mayChange }: { job: Job; p: Params; groups: FailureGroup[]; mayChange: boolean }) {
  const filter = TASK_FILTERS.find((f) => f.value === p.filter)!;
  const finishedOnly = p.filter === "failed" || p.filter === "succeeded" || p.filter === "cancelled";
  const path = withQuery(`/api/jobs/${job.id}/tasks`, {
    state: p.filter === "all" ? undefined : p.filter,
    machine: p.machine,
    q: p.q,
    failure: p.failure,
    // Finished tasks, the most recent first; the others in submission order.
    sort: finishedOnly ? "recent" : undefined,
    limit: PAGE_SIZE,
    offset: (p.page - 1) * PAGE_SIZE || undefined,
  });
  const tasks = usePagedQuery<Task>(path);
  useLastPageAtMost(p.page, PAGE_SIZE, tasks, (page) => p.set({ page: page > 1 ? String(page) : null }));
  const options: ChipOption<TaskFilter>[] = TASK_FILTERS
    .filter((f) => ALWAYS.includes(f.value) || f.of.some((s) => job.taskCounts[s]) || f.value === p.filter)
    .map((f) => ({ value: f.value, label: f.label, count: f.value === "all" ? totalOf(job.taskCounts) : f.of.reduce((n, s) => n + (job.taskCounts[s] ?? 0), 0) }));

  const group = p.failure === undefined ? undefined : groups.find((g) => g.key === p.failure);

  return (
    <section className="section">
      <h2>Tasks</h2>
      <div className="filters">
        <FilterChips label="Tasks to show" options={options} value={filter.value} onChange={(value) => p.set({ tasks: value, failure: null })} />
        <span className="spacer" />
        <SearchBox
          aria-label="Filter tasks"
          placeholder="Filter by command or machine"
          w={220}
          draft={p.search}
        />
      </div>
      {p.machine && (
        <Group gap={6} mb={8} className="sub">
          <span>On <b>{p.machine}</b></span>
          <CloseButton size="sm" aria-label="Show tasks on any machine" onClick={() => p.set({ machine: null })} />
        </Group>
      )}
      {p.failure !== undefined && (
        <Group gap={6} mb={8} className="sub">
          <span>
            {group ? (
              <>
                Failures with exit {group.exitCode} and{" "}
                {group.errorLine === null ? "nothing on stderr" : <>last line <span className="mono" title={group.errorLine}>{shorten(group.errorLine)}</span></>}
              </>
            ) : (
              "One group of failures"
            )}
          </span>
          <CloseButton size="sm" aria-label="Show all failures" onClick={() => p.set({ failure: null })} />
        </Group>
      )}
      <DataTable
        rows={tasks.data?.items}
        error={tasks.error} updatedAt={tasks.dataUpdatedAt}
        rowKey={(t) => t.id}
        empty="No tasks match."
        onRowClick={(t) => p.set({ task: String(t.id) })}
        columns={[
          { header: "Task", title: true, nowrap: true, cell: (t) => <Anchor component="button" type="button" fz="sm" onClick={() => p.set({ task: String(t.id) })}>{t.id}</Anchor> },
          { header: "Command", ellipsis: "38%", cell: (t) => <span className="mono" title={t.command}>{t.command}</span> },
          { header: "State", nowrap: true, cell: (t) => <StateChip state={t.state} label={t.state === "pending" ? `pending on ${t.machine}` : t.state} /> },
          { header: "Machine", nowrap: true, cell: (t) => t.state !== "pending" && t.machine },
          { header: "Exit", align: "right", cell: (t) => t.exitCode !== null && <span className={t.exitCode ? "fail-text" : undefined}>{t.exitCode}</span> },
          { header: "Peak mem", align: "right", nowrap: true, cell: (t) => t.peakMemoryMb != null && size(t.peakMemoryMb) },
          { header: "Ran for", align: "right", nowrap: true, cell: (t) => t.startedAt && duration((t.finishedAt ?? Date.now()) - t.startedAt) },
          { header: "Finished", nowrap: true, cell: (t) => (mayChange && t.finishedAt === null ? <CancelTask task={t} /> : <span className="muted">{ago(t.finishedAt)}</span>) },
        ]}
        footer={tasks.data && <Pager page={p.page} pageSize={PAGE_SIZE} total={tasks.data.total} loading={tasks.isPlaceholderData} onChange={(page) => p.set({ page: page > 1 ? String(page) : null })} />}
      />
    </section>
  );
}

function Failures({ progress, p }: { progress: JobProgress; p: Params }) {
  if (!progress.failureGroups.length) return null;
  return (
    <section className="section">
      <h2>Failures, grouped</h2>
      <p className="sub">By exit code and last line of stderr.</p>
      <div className="rule-list">
        {progress.failureGroups.map((g) => (
          <div key={g.key} className="group-row">
            <span className="n">{count(g.tasks)}</span>
            <span style={{ minWidth: 0 }}>
              exit {g.exitCode}
              <br />
              <span className="mono muted" style={{ overflowWrap: "anywhere" }} title={g.errorLine ?? undefined}>{g.errorLine === null ? "no output on stderr" : shorten(g.errorLine)}</span>
            </span>
            <Anchor component="button" type="button" fz="sm" onClick={() => p.set({ tasks: "failed", failure: g.key, q: null, machine: null })}>Show</Anchor>
          </div>
        ))}
        {progress.otherFailures.groups > 0 && (
          <div className="group-row">
            <span className="n">{count(progress.otherFailures.tasks)}</span>
            <span className="muted">
              {count(progress.otherFailures.tasks)} more failed {progress.otherFailures.tasks === 1 ? "task" : "tasks"} in {plural(progress.otherFailures.groups, "other group")}
            </span>
            <Anchor component="button" type="button" fz="sm" aria-label="Show all failed" onClick={() => p.set({ tasks: "failed", failure: null, q: null, machine: null })}>Show</Anchor>
          </div>
        )}
      </div>
    </section>
  );
}

function WhereItRuns({ progress, p }: { progress: JobProgress; p: Params }) {
  const { machines, otherMachines: rest } = progress;
  if (!machines.length) return null;
  const running = machines.reduce((n, m) => n + m.running, rest.running);
  const all = machines.length + rest.machines;
  const rows = [...machines, ...(rest.machines ? [{ machine: "", ...rest }] : [])];
  return (
    <section className="section">
      <h2>Where it runs</h2>
      <p className="sub">{plural(running, "running task")} on {plural(all, "machine")}.</p>
      <DataTable
        rows={rows}
        rowKey={(m) => m.machine}
        empty=""
        columns={[
          {
            header: "Machine",
            title: true,
            cell: (m) => (m.machine ? <Anchor component="button" type="button" fz="sm" onClick={() => p.set({ tasks: "all", machine: m.machine, failure: null, q: null })}>{m.machine}</Anchor> : <span className="muted">{plural(rest.machines, "more")}</span>),
          },
          { header: "Running", align: "right", cell: (m) => <span className={m.machine ? undefined : "muted"}>{count(m.running)}</span> },
          { header: "Failed here", align: "right", cell: (m) => <span className={m.failed && m.machine ? "fail-text" : "muted"}>{count(m.failed)}</span> },
        ]}
      />
    </section>
  );
}

/**
 * The job's input files, read when asked for: a job may have many, and they
 * do not change. The list comes whole; paging it is deferred.
 */
function Inputs({ path }: { path: string }) {
  const [open, setOpen] = useState(false);
  const inputs = useApiQuery<FileEntry[]>(`${path}/inputs`, { poll: POLL.never, enabled: open });
  return (
    <Section title="Inputs" hint="Files uploaded for the job's tasks.">
      {open ? (
        <FileList files={inputs.data} error={inputs.error} updatedAt={inputs.dataUpdatedAt} base={`${path}/inputs`} empty="No input files." />
      ) : (
        <Button variant="default" size="compact-sm" onClick={() => setOpen(true)}>Show input files</Button>
      )}
    </Section>
  );
}

/**
 * Where the job's tasks wait: in which machines' queues, to be started there
 * as they fit, and how many in the global queue, for the policy agent to put
 * in machines' queues; and that nothing is put there while the agent is off
 * or failing.
 */
function Waiting({ job, p }: { job: Job; p: Params }) {
  const queued = job.taskCounts.queued ?? 0;
  const status = useApiQuery<AgentStatus>("/api/agent/status", { enabled: queued > 0 && !job.held, poll: POLL.slow });
  if (!queued && !job.pendingOn.length) return null;
  const shown = job.pendingOn.slice(0, 8);
  return (
    <Stack gap="xs" mt="sm">
      <div className="sub">
        {job.pendingOn.length > 0 && (
          <>
            Pending in the queue of{" "}
            {shown.map((q, i) => (
              <span key={q.machine}>
                {i > 0 && ", "}
                <Anchor component="button" type="button" fz="sm" onClick={() => p.set({ tasks: "pending", machine: q.machine, failure: null, q: null })}>{q.machine}</Anchor> ({count(q.tasks)})
              </span>
            ))}
            {job.pendingOn.length > shown.length && ` and ${plural(job.pendingOn.length - shown.length, "more machine")}`}
            : started there as they fit.{" "}
          </>
        )}
        {queued > 0 && (job.held
          ? `${plural(queued, "task")} held: queued once the job is started.`
          : `${plural(queued, "task")} in the global queue, until the policy agent puts them in a machine's queue.`)}
      </div>
      {queued > 0 && !job.held && status.data && !status.data.enabled && (
        <Notice tone="warning" title="No policy agent is set up">Nothing is put in machines' queues, so queued tasks do not start until an admin sets up its provider and API key.</Notice>
      )}
      {queued > 0 && !job.held && status.data?.failing && <Failing failing={status.data.failing} />}
    </Stack>
  );
}

/** The policy agent's latest runs about this job; nothing while they load first, or if there are none. */
function AgentRuns({ jobId }: { jobId: number }) {
  const runs = usePagedQuery<AgentRun>(withQuery("/api/agent/runs", { job: jobId, limit: 5 }), { poll: POLL.slow });
  if (!runs.error && !runs.data?.total) return null;
  return (
    <Section title="Policy agent" hint="The agent's runs that were woken by an event about this job, or that changed something about it.">
      <QueryError error={runs.error} updatedAt={runs.dataUpdatedAt} />
      <div className="rule-list">
        {runs.data?.items.map((r) => (
          <div key={r.id}>
            <Group justify="space-between" gap="xs">
              <Link href={runPath(r.id)}>Run #{r.id}</Link>
              <RunState run={r} />
            </Group>
            <div className="muted clamp">{ago(r.startedAt)}. {r.error ?? r.summary}</div>
            {r.changes.filter((c) => (c.detail as { jobId?: number }).jobId === jobId).map((c) => <div key={c.id}>{c.action.replaceAll("_", " ")}: {c.reason}</div>)}
          </div>
        ))}
      </div>
      {runs.data && runs.data.total > runs.data.items.length && <Link href={`/agent?job=${jobId}`}>All {count(runs.data.total)} runs</Link>}
    </Section>
  );
}

export function JobDetail({ id, me }: { id: string; me: User }) {
  const path = `/api/jobs/${id}`;
  const job = useApiQuery<Job>(path);
  const progress = useApiQuery<JobProgress>(`${path}/summary`, { enabled: !!job.data, poll: 10_000 });
  const p = useTaskParams(job.data);

  const start = useAction({ run: () => api<Job>("POST", `${path}/start`), success: "Job started", invalidates: ["/api/jobs"] });
  const close = useAction({ run: () => api<Job>("POST", `${path}/close`), success: "Job closed", invalidates: ["/api/jobs"] });
  const cancel = useAction({ run: () => api<Job>("POST", `${path}/cancel`), success: "Job cancelled", invalidates: ["/api/jobs", "/api/tasks"] });

  const crumb = <div className="sub" style={{ marginBottom: 6 }}><Link href="/jobs">Jobs</Link> / #{id}</div>;
  if (!job.data) {
    return (
      <Stack gap={0}>
        {crumb}
        {job.error ? <QueryError error={job.error} updatedAt={job.dataUpdatedAt} /> : <Text c="dimmed" size="sm">Loading…</Text>}
      </Stack>
    );
  }

  const j = job.data;
  const c = j.taskCounts;
  const total = totalOf(c);
  const waiting = (c.pending ?? 0) + (c.queued ?? 0);
  const mayChange = me.isAdmin || sameUser(j.user, me.login);
  const idle = j.state === "idle";
  const unfinished = idle || j.state === "held" || j.state === "queued" || j.state === "pending" || j.state === "running";
  const constraints = [j.os, j.arch, ...j.labels].filter((x): x is string => !!x);
  const eta = progress.data?.etaMs;

  return (
    <Stack gap={0}>
      {crumb}
      <QueryError error={job.error} updatedAt={job.dataUpdatedAt} />
      <Group justify="space-between" align="flex-start" wrap="nowrap" gap="md">
        <div style={{ minWidth: 0 }}>
          <h1 className="job-title">{j.intent || j.name || `Job #${j.id}`}</h1>
          <div className="muted">
            {j.name && j.intent ? <><b style={{ color: "var(--s-text)" }}>{j.name}</b>. </> : null}
            Submitted by <UserName user={j.user} /> {ago(j.createdAt)}. {j.taskResources ? `${resourceRange(j.taskResources)} per task` : "No tasks yet"}
            {constraints.length ? `, on ${constraints.join(", ")}` : ""}{j.acceptsTasks && ", open for more tasks"}. <StateChip state={j.state} />
          </div>
        </div>
        {mayChange && (
          <Group gap="xs" wrap="nowrap">
            {j.held && unfinished && <Button onClick={() => start.mutate()} loading={start.isPending}>Start</Button>}
            {j.acceptsTasks && (
              <Button
                variant="default"
                loading={close.isPending}
                onClick={() =>
                  confirmDestructive({
                    title: `Close job #${j.id}`,
                    message: `No more tasks can be added to it. ${idle ? "It has none left to run, so it finishes now." : "Its remaining tasks still run."} This cannot be undone.`,
                    confirmLabel: "Close job",
                    onConfirm: () => close.mutate(),
                  })
                }
              >
                Close job
              </Button>
            )}
            {unfinished && (
              <Button
                color={DANGER}
                loading={cancel.isPending}
                onClick={() =>
                  confirmDestructive({
                    title: `Cancel job #${j.id}`,
                    message: "Its running tasks are killed and its waiting tasks will not run. This cannot be undone.",
                    confirmLabel: "Cancel job",
                    onConfirm: () => cancel.mutate(),
                  })
                }
              >
                Cancel job
              </Button>
            )}
          </Group>
        )}
      </Group>

      {j.awaitingReply && (
        <Stack mt="sm"><Notice tone="warning" title="The policy agent has a question about this job"><a href="#conversation">Read it and reply</a></Notice></Stack>
      )}
      {unfinished && <Waiting job={j} p={p} />}

      <div className="counts">
        <div><b>{count(c.succeeded ?? 0)}</b><span>succeeded</span></div>
        <div><b>{count(c.running ?? 0)}</b><span>running</span></div>
        <div><b>{count(c.pending ?? 0)}</b><span>pending</span></div>
        <div><b>{count(c.queued ?? 0)}</b><span>{j.held ? "held" : "queued"}</span></div>
        <div><b className={c.failed ? "fail-text" : undefined}>{count(c.failed ?? 0)}</b><span>failed</span></div>
        {c.cancelled ? <div><b>{count(c.cancelled)}</b><span>cancelled</span></div> : null}
        <div>
          <b>{eta === undefined ? "…" : eta === 0 ? (idle ? "idle" : "done") : eta === null ? "?" : `≈ ${duration(eta)}`}</b>
          <span>{eta === 0 ? (idle ? "until more tasks are added" : "nothing left to run") : eta === null ? "nothing finished in the last hour" : "left at the current rate"}</span>
        </div>
      </div>
      <SegmentBar className="big" segments={taskSegments(c)} total={total} label={`${count(total - waiting - (c.running ?? 0))} of ${count(total)} tasks finished`} />

      <div className="columns" style={{ marginTop: 26 }}>
        <div>
          <section className="section">
            <h2>Finished per {progress.data ? Math.round(progress.data.bucketMs / 60_000) : 10} minutes</h2>
            <p className="sub">Succeeded and failed{progress.data && progress.data.finished.length > 1 ? `, last ${duration(progress.data.finished.length * progress.data.bucketMs)}` : ""}.</p>
            <QueryError error={progress.error} updatedAt={progress.data && progress.dataUpdatedAt} />
            {progress.data && <FinishedBars buckets={progress.data.finished} bucketMs={progress.data.bucketMs} />}
          </section>
          <Tasks job={j} p={p} groups={progress.data?.failureGroups ?? []} mayChange={mayChange} />
        </div>
        <div>
          <Conversation
            sessionId={j.sessionId}
            awaitingReply={j.awaitingReply}
            mayWrite={mayChange}
            closed={unfinished ? null : "This job is finished. For anything else, ask on the Policy agent page."}
          />
          {progress.data && <Failures progress={progress.data} p={p} />}
          {progress.data && <WhereItRuns progress={progress.data} p={p} />}
          <AgentRuns jobId={j.id} />
          <Inputs path={path} />
        </div>
      </div>
      {p.openTask !== null && <TaskModal taskId={p.openTask} cancelFor={mayChange ? j.id : null} onClose={() => p.set({ task: null })} />}
    </Stack>
  );
}
