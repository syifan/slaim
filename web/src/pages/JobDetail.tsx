import { Anchor, Badge, Button, Card, Group, Pagination, Select, SimpleGrid, Stack, Text } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import { useState } from "react";
import { Link, useSearchParams } from "wouter";
import { api, withQuery } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { FileEntry, Job, Task, TaskState, User } from "../api/types.ts";
import { Page, QueryError, Section, StateChip, TaskCounts } from "../components/bits.tsx";
import { confirmDestructive } from "../components/confirm.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { FileList } from "../components/FileList.tsx";
import { pageWithin, resources, sameUser, size, when } from "../format.ts";
import { DANGER } from "../theme.ts";
import { TaskModal } from "./TaskModal.tsx";

const PAGE_SIZE = 100;
const TASK_STATES: TaskState[] = ["pending", "running", "succeeded", "failed", "lost", "cancelled"];

const Fact = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div>
    <Text size="xs" c="dimmed">{label}</Text>
    <Text size="sm" component="div">{children}</Text>
  </div>
);

function Tasks({ job, onOpen }: { job: Job; onOpen: (task: Task) => void }) {
  const [state, setState] = useState<TaskState | null>(null);
  const [wantedPage, setPage] = useState(1);
  const total = state ? (job.taskCounts[state] ?? 0) : Object.values(job.taskCounts).reduce((n, c) => n + c, 0);
  const pages = Math.ceil(total / PAGE_SIZE);
  // The list shrinks as tasks change state; the request and the pager follow the same, existing page.
  const page = pageWithin(wantedPage, total, PAGE_SIZE);
  const tasks = useApiQuery<Task[]>(withQuery(`/api/jobs/${job.id}/tasks`, { state: state ?? undefined, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE || undefined }));

  return (
    <Section title="Tasks" hint="Select a task to see its output.">
      <Group justify="space-between" align="flex-end" gap="sm">
        <Select
          aria-label="Task state"
          w={170}
          placeholder="All states"
          data={TASK_STATES.map((s) => ({ value: s, label: `${s} (${job.taskCounts[s] ?? 0})` }))}
          value={state}
          onChange={(value) => (setState(value as TaskState | null), setPage(1))}
          clearable
        />
        {pages > 1 && <Pagination total={pages} value={page} onChange={setPage} size="sm" />}
      </Group>
      <DataTable
        rows={tasks.data}
        error={tasks.error} updatedAt={tasks.dataUpdatedAt}
        rowKey={(t) => t.id}
        empty="No tasks match."
        onRowClick={onOpen}
        columns={[
          { header: "Task", title: true, nowrap: true, cell: (t) => `#${t.id}` },
          { header: "State", cell: (t) => <StateChip state={t.state} /> },
          { header: "Command", cell: (t) => <span className="mono clamp" title={t.command}>{t.command}</span> },
          { header: "Machine", cell: (t) => t.machine },
          // Attempts count from 0. A task that was never placed has made none.
          { header: "Attempt", cell: (t) => (t.attempt === 0 && t.placedAt === null ? null : t.attempt) },
          { header: "Exit code", cell: (t) => t.exitCode },
          { header: "Peak memory", nowrap: true, cell: (t) => t.peakMemoryMb != null && size(t.peakMemoryMb) },
          { header: "Started", nowrap: true, cell: (t) => when(t.startedAt) },
          { header: "Finished", nowrap: true, cell: (t) => when(t.finishedAt) },
        ]}
      />
    </Section>
  );
}

export function JobDetail({ id, me }: { id: string; me: User }) {
  const path = `/api/jobs/${id}`;
  const job = useApiQuery<Job>(path);
  const inputs = useApiQuery<FileEntry[]>(`${path}/inputs`, { poll: POLL.slow, enabled: !!job.data });
  const [params, setParams] = useSearchParams();
  const openTask = Number(params.get("task")) || null;
  const setOpenTask = (taskId: number | null) => setParams(taskId ? { task: String(taskId) } : {}, { replace: true });

  const start = useAction({ run: () => api<Job>("POST", `${path}/start`), success: "Job started", invalidates: ["/api/jobs"] });
  const cancel = useAction({ run: () => api<Job>("POST", `${path}/cancel`), success: "Job cancelled", invalidates: ["/api/jobs", "/api/tasks"] });

  const back = (
    <Anchor component={Link} href="/jobs" size="sm">
      <Group gap={4}><IconArrowLeft size={14} /> Jobs</Group>
    </Anchor>
  );
  if (!job.data) {
    return (
      <Stack>
        {back}
        {job.error ? <QueryError error={job.error} updatedAt={job.dataUpdatedAt} /> : <Text c="dimmed" size="sm">Loading…</Text>}
      </Stack>
    );
  }

  const j = job.data;
  const mayChange = me.isAdmin || sameUser(j.user, me.login);
  const unfinished = j.state === "held" || j.state === "pending" || j.state === "running";
  const constraints = [j.os, j.arch, ...j.labels].filter((c): c is string => !!c);

  return (
    <Stack gap="md">
      {back}
      <QueryError error={job.error} updatedAt={job.dataUpdatedAt} />
      <Page
        title={`Job #${j.id}${j.name ? ` ${j.name}` : ""}`}
        actions={
          mayChange && (
            <Group gap="xs">
              {j.held && unfinished && <Button onClick={() => start.mutate()} loading={start.isPending}>Start</Button>}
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
          )
        }
      >
        <Card withBorder padding="md">
          <Stack gap="md">
            <SimpleGrid cols={{ base: 2, sm: 3, lg: 6 }} spacing="md">
              <Fact label="State"><StateChip state={j.state} /></Fact>
              <Fact label="User">{j.user}</Fact>
              <Fact label="Priority">{j.priority}</Fact>
              <Fact label="Per task">{resources(j)}</Fact>
              <Fact label="Constraints">
                {constraints.length ? <Group gap={4}>{constraints.map((c) => <Badge key={c} variant="default" radius="sm" tt="none">{c}</Badge>)}</Group> : "none"}
              </Fact>
              <Fact label="Submitted">{when(j.createdAt)}</Fact>
            </SimpleGrid>
            {j.intent && <Fact label="Intent"><span style={{ whiteSpace: "pre-wrap" }}>{j.intent}</span></Fact>}
            <TaskCounts counts={j.taskCounts} />
          </Stack>
        </Card>

        <Section title="Inputs" hint="Files uploaded for the job's tasks.">
          <FileList files={inputs.data} error={inputs.error} updatedAt={inputs.dataUpdatedAt} base={`${path}/inputs`} empty="No input files." />
        </Section>

        <Tasks job={j} onOpen={(task) => setOpenTask(task.id)} />
      </Page>
      {openTask !== null && <TaskModal taskId={openTask} onClose={() => setOpenTask(null)} />}
    </Stack>
  );
}
