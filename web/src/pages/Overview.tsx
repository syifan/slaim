import { Badge, Card, Group, SimpleGrid, Stack, Text, Title } from "@mantine/core";
import { Link } from "wouter";
import { useApiQuery } from "../api/hooks.ts";
import type { Job, Machine, MemoryGroup, Reservation, Task } from "../api/types.ts";
import { Page, QueryError, Section, StateChip, Usage } from "../components/bits.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { num, size, when } from "../format.ts";

const FAILED_LIMIT = 50;
const DAY = 24 * 3600 * 1000;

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

export function MachineCard({ machine: m }: { machine: Machine }) {
  return (
    <Card withBorder padding="md">
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap">
          <div>
            <Text fw={600}>{m.name}</Text>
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
  const reservations = useApiQuery<Reservation[]>("/api/reservations");
  const memory = useApiQuery<MemoryGroup[]>("/api/memory");

  const count = (state: "running" | "pending" | "lost") => jobs.data?.reduce((n, j) => n + (j.taskCounts[state] ?? 0), 0);
  const running = count("running");
  const waiting = jobs.data && count("pending")! + count("lost")!;
  const since = Date.now() - DAY;
  const recent = failed.data?.filter((t) => (t.finishedAt ?? 0) >= since);
  const show = (n: number | undefined) => (n === undefined ? "…" : String(n));
  const mismatches = memory.data?.filter((g) => g.mismatch);

  return (
    <Page title="Overview">
      <QueryError error={machines.error ?? jobs.error} />
      <SimpleGrid cols={{ base: 2, md: 4 }} spacing="sm">
        <Stat
          label="Machines ready"
          value={machines.data ? `${machines.data.filter((m) => m.status === "ready" && !m.draining).length} / ${machines.data.length}` : "…"}
        />
        <Stat label="Tasks running" value={show(running)} />
        <Stat label="Tasks pending" value={show(waiting)} hint={jobs.data ? `in ${jobs.data.length} unfinished ${jobs.data.length === 1 ? "job" : "jobs"}` : undefined} />
        <Stat
          label="Recent failures"
          value={recent ? `${recent.length}${recent.length === FAILED_LIMIT ? "+" : ""}` : "…"}
          hint="tasks failed in the last 24 hours"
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

      {!!recent?.length && (
        <Section title="Recent failures">
          <DataTable
            rows={recent.slice(0, 10)}
            rowKey={(t) => t.id}
            empty=""
            columns={[
              { header: "Task", title: true, nowrap: true, cell: (t) => <Link href={`/jobs/${t.jobId}?task=${t.id}`}>Task #{t.id} of job #{t.jobId}</Link> },
              { header: "Machine", cell: (t) => t.machine },
              { header: "Exit code", cell: (t) => t.exitCode },
              { header: "Command", cell: (t) => <span className="mono clamp" title={t.command}>{t.command}</span> },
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
