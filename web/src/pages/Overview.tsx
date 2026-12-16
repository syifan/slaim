import { Badge, Card, Group, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { Link } from "wouter";
import { useApiQuery } from "../api/hooks.ts";
import type { Job, Machine, MemoryGroup, Reservation, Task } from "../api/types.ts";
import { Page, QueryError, Section, StateChip, Usage } from "../components/bits.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { num, size, when } from "../format.ts";

const FAILED_LIMIT = 50;
const RUNNING_LIMIT = 500;
/** Rows of a task list shown here; the rest is a click away, on the jobs. */
const SHOWN = 10;

const Stat = ({ label, value, hint }: { label: string; value: string; hint?: string }) => (
  <Card withBorder padding="md">
    <Text size="sm" c="dimmed">{label}</Text>
    <Title order={2} component="div">{value}</Title>
    {hint && <Text size="xs" c="dimmed">{hint}</Text>}
  </Card>
);

const Fact = ({ label, value }: { label: string; value: string }) => (
  <div>
    <Text size="xs" c="dimmed">{label}</Text>
    <Text size="sm">{value}</Text>
  </div>
);

/** Says which of a list's tasks are shown. The API lists tasks newest first, by when they were submitted. */
export function shownOf(count: number, limit: number, what: string): string {
  const all = count === limit ? `${limit} or more` : String(count);
  return count > SHOWN ? `The ${SHOWN} most recently submitted of ${all} ${what}.` : "Most recently submitted first.";
}

export function MachineCard({ machine: m }: { machine: Machine }) {
  return (
    <Card withBorder padding="md">
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap">
          <div style={{ minWidth: 0 }}>
            <Text fw={600} style={{ overflowWrap: "anywhere" }}>{m.name}</Text>
            <Text size="xs" c="dimmed">{m.os ? `${m.os} ${m.arch}` : "not probed yet"}</Text>
          </div>
          <StateChip state={m.draining ? "draining" : m.status} />
        </Group>
        {m.error && <Text size="sm" style={{ overflowWrap: "anywhere" }}>{m.error}</Text>}
        <Usage label={`Cores (${m.runningTasks} ${m.runningTasks === 1 ? "task" : "tasks"})`} used={m.usedCores} total={m.capacity.cores} format={num} />
        <Usage label="Memory scheduled" used={m.scheduledMemoryMb} total={m.capacity.memoryMb} format={size} warnWhenFull />
        {m.capacity.gpus > 0 && <Usage label="GPUs" used={m.usedGpus} total={m.capacity.gpus} />}
        <SimpleGrid cols={3} spacing="xs">
          <Fact label="Load" value={m.load1 == null ? "?" : m.load1.toFixed(1)} />
          <Fact label="Free memory" value={size(m.freeMemoryMb)} />
          <Fact label="Free disk" value={size(m.freeDiskMb)} />
        </SimpleGrid>
        <Group gap={6}>
          <Badge variant="default" radius="sm" tt="none">preference {m.preference}</Badge>
          {m.labels.map((label) => <Badge key={label} variant="default" radius="sm" tt="none">{label}</Badge>)}
        </Group>
      </Stack>
    </Card>
  );
}

export function Overview() {
  const machines = useApiQuery<Machine[]>("/api/machines");
  const jobs = useApiQuery<Job[]>("/api/jobs?active=true&limit=1000");
  const failed = useApiQuery<Task[]>(`/api/tasks?state=failed&limit=${FAILED_LIMIT}`);
  const runningTasks = useApiQuery<Task[]>(`/api/tasks?state=running&limit=${RUNNING_LIMIT}`);
  const reservations = useApiQuery<Reservation[]>("/api/reservations");
  const memory = useApiQuery<MemoryGroup[]>("/api/memory");

  const count = (state: "running" | "pending" | "lost") => jobs.data?.reduce((n, j) => n + (j.taskCounts[state] ?? 0), 0);
  const running = count("running");
  const waiting = jobs.data && count("pending")! + count("lost")!;
  const owner = new Map(jobs.data?.map((j) => [j.id, j.user]));
  const taskLink = (t: Task) => <Link href={`/jobs/${t.jobId}?task=${t.id}`}>Task #{t.id} of job #{t.jobId}</Link>;
  const command = (t: Task) => <span className="mono clamp" title={t.command}>{t.command}</span>;
  // Whichever part could not be loaded or refreshed; one message stands for all of them.
  const broken = [machines, jobs, runningTasks, failed, reservations, memory].find((query) => query.error);
  const show = (n: number | undefined) => (n === undefined ? "…" : String(n));
  const mismatches = memory.data?.filter((g) => g.mismatch);

  return (
    <Page title="Overview">
      <QueryError error={broken?.error ?? null} updatedAt={broken?.dataUpdatedAt} />
      <SimpleGrid cols={{ base: 2, md: 4 }} spacing="sm">
        <Stat
          label="Machines ready"
          value={machines.data ? `${machines.data.filter((m) => m.status === "ready" && !m.draining).length} / ${machines.data.length}` : "…"}
        />
        <Stat label="Tasks running" value={show(running)} />
        <Stat label="Tasks pending" value={show(waiting)} hint={jobs.data ? `in ${jobs.data.length} unfinished ${jobs.data.length === 1 ? "job" : "jobs"}` : undefined} />
        <Stat
          label="Failed tasks"
          value={failed.data ? `${failed.data.length}${failed.data.length === FAILED_LIMIT ? "+" : ""}` : "…"}
          hint="over all jobs, old and new"
        />
      </SimpleGrid>

      {machines.data?.length === 0 && <Text c="dimmed" size="sm">No machines yet. An admin adds them on the Machines page.</Text>}
      <SimpleGrid cols={{ base: 1, sm: 2, xl: 3 }} spacing="sm">
        {machines.data?.map((m) => <MachineCard key={m.name} machine={m} />)}
      </SimpleGrid>

      {!!reservations.data?.length && (
        <Section title="Reservations">
          <DataTable
            rows={reservations.data}
            rowKey={(r) => r.id}
            empty=""
            columns={[
              { header: "Machine", title: true, cell: (r) => r.machine },
              { header: "Reserved for", cell: (r) => r.user },
              { header: "From", nowrap: true, cell: (r) => when(r.startsAt) },
              { header: "Until", nowrap: true, cell: (r) => when(r.endsAt) },
              { header: "Reason", cell: (r) => r.reason },
            ]}
          />
        </Section>
      )}

      {!!runningTasks.data?.length && (
        <Section title="Running tasks" hint={shownOf(runningTasks.data.length, RUNNING_LIMIT, "running tasks")}>
          <DataTable
            rows={runningTasks.data.slice(0, SHOWN)}
            rowKey={(t) => t.id}
            empty=""
            columns={[
              { header: "Task", title: true, nowrap: true, cell: taskLink },
              { header: "User", cell: (t) => owner.get(t.jobId) },
              { header: "Machine", cell: (t) => t.machine },
              { header: "Command", cell: command },
              { header: "Peak memory", nowrap: true, cell: (t) => t.peakMemoryMb != null && size(t.peakMemoryMb) },
              { header: "Started", nowrap: true, cell: (t) => when(t.startedAt) },
            ]}
          />
        </Section>
      )}

      {!!failed.data?.length && (
        <Section title="Failed tasks" hint={shownOf(failed.data.length, FAILED_LIMIT, "failed tasks")}>
          <DataTable
            rows={failed.data.slice(0, SHOWN)}
            rowKey={(t) => t.id}
            empty=""
            columns={[
              { header: "Task", title: true, nowrap: true, cell: taskLink },
              { header: "Machine", cell: (t) => t.machine },
              { header: "Exit code", cell: (t) => t.exitCode },
              { header: "Command", cell: command },
              { header: "Finished", nowrap: true, cell: (t) => when(t.finishedAt) },
            ]}
          />
        </Section>
      )}

      {!!mismatches?.length && (
        <Section title="Memory: declared and observed differ" hint="Jobs whose tasks use much more or much less memory than they declared.">
          <DataTable
            rows={mismatches}
            rowKey={(g) => `${g.jobId}:${g.fingerprint}`}
            empty=""
            columns={[
              { header: "Job", title: true, nowrap: true, cell: (g) => <Link href={`/jobs/${g.jobId}`}>Job #{g.jobId}</Link> },
              { header: "User", cell: (g) => g.user },
              { header: "Command", cell: (g) => <span className="mono clamp" title={g.fingerprint}>{g.fingerprint}</span> },
              { header: "Declared", nowrap: true, cell: (g) => size(g.declaredMb) },
              { header: "Observed peak", nowrap: true, cell: (g) => size(g.observedPeakMb) },
              { header: "Scheduled now", nowrap: true, cell: (g) => (g.scheduledMb == null ? "no tasks left" : size(g.scheduledMb)) },
              { header: "Difference", cell: (g) => g.mismatch && <StateChip state={g.mismatch} /> },
            ]}
          />
        </Section>
      )}
    </Page>
  );
}
