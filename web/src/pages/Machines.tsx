import { Button, Loader, NativeSelect, SimpleGrid, Stack, Text, TextInput, Tooltip } from "@mantine/core";
import { useState } from "react";
import { Link } from "wouter";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { JoinInfo, Machine, MachineHistory, MemoryGroup, User } from "../api/types.ts";
import { CopyBlock, Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { CapacityKey, CapacityPlot, type CapacityData } from "../components/charts.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { capacityOver, currentUse, MACHINE_CHANGED, MACHINES, machinePath, statusOf, useMachineHistory } from "../components/machine.tsx";
import { cores, count, memory, memoryShare, num, plural, size } from "../format.ts";
import { useQueryParams } from "../useQueryParams.ts";

const ADMIN = "/api/admin/machines";

const BLANK = { name: "", host: "", sshUser: "", workDir: "", labels: "", capCores: "", capMemoryGb: "", capGpus: "" };
const optional = (text: string) => text.trim() || undefined;
const optionalNumber = (text: string) => (text.trim() ? Number(text) : undefined);

function AddMachine() {
  const join = useApiQuery<JoinInfo>("/api/admin/join", { poll: POLL.never });
  const [form, setForm] = useState(BLANK);
  const add = useAction({
    run: () =>
      api<Machine>("POST", ADMIN, {
        name: form.name.trim(),
        host: optional(form.host),
        sshUser: optional(form.sshUser),
        workDir: optional(form.workDir),
        labels: form.labels.split(",").map((l) => l.trim()).filter(Boolean),
        capCores: optionalNumber(form.capCores),
        capMemoryMb: form.capMemoryGb.trim() ? Number(form.capMemoryGb) * 1024 : undefined,
        capGpus: optionalNumber(form.capGpus),
      }),
    success: (m) => (m.status === "ready" ? `${m.name} added and ready` : `${m.name} added, but the probe failed: ${m.error ?? m.status}`),
    invalidates: MACHINE_CHANGED,
  });
  const field = (key: keyof typeof BLANK, label: string, placeholder = "", numeric = false) => (
    <TextInput
      label={label}
      placeholder={placeholder}
      value={form[key]}
      inputMode={numeric ? "decimal" : undefined}
      autoCapitalize="none"
      onChange={(e) => setForm({ ...form, [key]: e.currentTarget.value })}
    />
  );

  return (
    <Section title="Add a machine">
      <Text size="sm">
        Run this on the new machine. It creates the <b>{join.data?.sshUser ?? "service"}</b> account, installs the head's SSH key and shows a link: open it on any device and
        approve, and the machine appears here. On macOS, turn on Remote Login first.
      </Text>
      {join.data && <CopyBlock value={join.data.command} label="Copy command" />}
      <details>
        <Text component="summary" size="sm" c="dimmed" style={{ cursor: "pointer" }}>Add it by hand, e.g. with labels or limits</Text>
        <Stack gap="sm" mt="xs">
          <Text size="sm">
            1. On the new machine, run this with sudo. It creates the <b>{join.data?.sshUser ?? "service"}</b> account and installs the head's SSH key (on macOS, also turn on Remote
            Login).
          </Text>
          {join.data && <CopyBlock value={join.data.accountCommand} label="Copy command for the account only" />}
          {join.data && (
            <details>
              <Text component="summary" size="sm" c="dimmed" style={{ cursor: "pointer" }}>Head's public key</Text>
              <Stack mt="xs"><CopyBlock value={join.data.publicKey} label="Copy key" /></Stack>
            </details>
          )}
          <Text size="sm">2. Register it. The head probes it over SSH; leave the limits empty to use the whole machine.</Text>
          <form onSubmit={(e) => (e.preventDefault(), add.mutate(undefined, { onSuccess: () => setForm(BLANK) }))}>
            <Stack gap="sm" align="flex-start">
              <SimpleGrid cols={{ base: 1, xs: 2, md: 4 }} spacing="sm" w="100%">
                {field("name", "Name")}
                {field("host", "Address", "defaults to the name")}
                {field("sshUser", "SSH user", join.data?.sshUser)}
                {field("workDir", "Work directory", join.data?.workDir)}
                {field("labels", "Labels", "comma separated")}
                {field("capCores", "Max cores", "all", true)}
                {field("capMemoryGb", "Max memory (GB)", "all", true)}
                {field("capGpus", "Max GPUs", "all", true)}
              </SimpleGrid>
              <Button type="submit" disabled={!form.name.trim()} loading={add.isPending}>Add and probe</Button>
            </Stack>
          </form>
        </Stack>
      </details>
    </Section>
  );
}

/** How far back a machine's tile looks. */
const HOURS = 6;

const describe = (m: Machine): string => {
  const now = currentUse(m);
  return `${m.name}, ${statusOf(m)}: ` + [
    m.capacity.cores > 0 && `${cores(m.usedCores)} of ${cores(m.capacity.cores)} cores scheduled`,
    now.load1 !== null && `load ${num(now.load1)}`,
    m.capacity.memoryMb > 0 && `${memory(m.scheduledMemoryMb)} of ${memory(m.capacity.memoryMb)} memory scheduled`,
    now.memoryInUseMb !== null && `${memory(now.memoryInUseMb)} in use`,
    plural(m.runningTasks, "running task"),
    m.queue && `${plural(m.queue.tasks, "task")} in its queue`,
  ].filter(Boolean).join(", ");
};

const Strip = ({ caption, data }: { caption: string; data: CapacityData }) => (
  <>
    {caption}
    <CapacityPlot {...data} height={22} />
  </>
);

/** A machine at a glance: its state, and its cores and memory over the last hours if it is known to have any. Leads to its page. */
function Tile({ machine: m, history }: { machine: Machine; history: MachineHistory | undefined }) {
  const state = statusOf(m);
  const over = capacityOver(m, history, HOURS);
  const what = describe(m);
  return (
    <Tooltip label={what} multiline maw={360} withinPortal openDelay={300}>
      <Link href={machinePath(m.name)} className="tile" aria-label={what}>
        <StateChip state={state} label={m.name} />
        {state !== "ready" && <div>{state}</div>}
        {m.capacity.cores > 0 && <Strip caption={`${cores(m.usedCores)} / ${cores(m.capacity.cores)} cores`} data={over.cores} />}
        {m.capacity.memoryMb > 0 && <Strip caption={memoryShare(m.scheduledMemoryMb, m.capacity.memoryMb)} data={over.memory} />}
      </Link>
    </Tooltip>
  );
}

const STATUS_ORDER = ["unreachable", "error", "unprobed", "draining", "ready"];
const byName = (a: Machine, b: Machine) => a.name.localeCompare(b.name, undefined, { numeric: true });
const most = (of: (m: Machine) => number) => (a: Machine, b: Machine) => of(b) - of(a) || byName(a, b);

/** The orders of the tiles: by name, by status with what is out of service first, by the share of cores or memory scheduled, and by queue, largest first. */
const SORTS = [
  { value: "name", label: "Sort by name", compare: byName },
  { value: "status", label: "Sort by status", compare: most((m) => -STATUS_ORDER.indexOf(statusOf(m))) },
  { value: "cores", label: "Sort by cores", compare: most((m) => m.usedCores / (m.capacity.cores || 1)) },
  { value: "memory", label: "Sort by memory", compare: most((m) => m.scheduledMemoryMb / (m.capacity.memoryMb || 1)) },
  { value: "queue", label: "Sort by queue", compare: most((m) => m.queue?.tasks ?? 0) },
];

export function Machines({ me }: { me: User }) {
  const machines = useApiQuery<Machine[]>(MACHINES);
  const history = useMachineHistory(HOURS);
  const memoryGroups = useApiQuery<MemoryGroup[]>("/api/memory", { poll: POLL.slow });
  const [params, setParams] = useQueryParams();
  const q = params.get("q") ?? "";
  const sort = SORTS.find((s) => s.value === params.get("sort")) ?? SORTS[0]!;
  const shown = machines.data?.filter((m) => !q || m.name.toLowerCase().includes(q.toLowerCase()) || m.labels.includes(q)).sort(sort.compare);
  const mismatches = memoryGroups.data?.filter((g) => g.mismatch);

  return (
    <Page
      title="Machines"
      small={machines.data && `${count(machines.data.filter((m) => statusOf(m) === "ready").length)} of ${count(machines.data.length)} in service`}
    >
      <div>
        <div className="filters" style={{ marginTop: 0 }}>
          <TextInput
            aria-label="Filter machines"
            placeholder="Filter by name or label"
            style={{ flex: "1 1 140px", maxWidth: 240 }}
            defaultValue={q}
            key={q}
            onBlur={(e) => setParams({ q: e.currentTarget.value.trim() })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
          {q && <Button variant="subtle" size="compact-sm" onClick={() => setParams({ q: null })}>Show all</Button>}
          <NativeSelect aria-label="Sort by" w={156} data={SORTS.map(({ value, label }) => ({ value, label }))} value={sort.value} onChange={(e) => setParams({ sort: e.currentTarget.value === SORTS[0]!.value ? null : e.currentTarget.value })} />
        </div>
        <QueryError error={machines.error} updatedAt={machines.dataUpdatedAt} />
        {history.error && !machines.error && <Notice tone="warning" title="Could not load the history">{history.error.message}</Notice>}
        {!shown && !machines.error && <Loader size="sm" aria-label="Loading" />}
        {shown?.length === 0 && <Text c="dimmed" size="sm">{q ? "No machine matches." : "No machines yet."}</Text>}
        {!!shown?.length && (
          <>
            <div className="keys" style={{ margin: "0 0 14px" }}>
              <span className="muted">Last {HOURS} hours</span>
              <CapacityKey />
              <span className="muted">full height is the capacity slaim may use</span>
            </div>
            <div className="tiles">
              {shown.map((m) => <Tile key={m.id} machine={m} history={history.data} />)}
            </div>
            <p className="sub" style={{ marginTop: 18 }}>
              Measured are the load (the 1-minute load average) and the memory in use, including processes other than slaim's.
              The policy agent puts tasks in each machine's queue; the machine starts them in their order as they fit, and a task that fits goes before one ahead of it that does not fit yet.
              A draining machine starts nothing more from its queue, and its running tasks finish. A machine in the error state could not start a task; it is probed again every few minutes.
            </p>
          </>
        )}
      </div>

      {(!!mismatches?.length || memoryGroups.error) && (
        <Section title="Memory: declared and observed differ" hint="Jobs whose tasks use much more or much less memory than they declared. The scheduler goes by what it observed: “Scheduled now” is what it books for such a task whose exact arguments have not succeeded before.">
          <DataTable
            rows={mismatches}
            error={memoryGroups.error} updatedAt={memoryGroups.dataUpdatedAt}
            rowKey={(g) => `${g.jobId}:${g.fingerprint}:${g.declaredMb}`}
            empty=""
            columns={[
              { header: "Job", title: true, nowrap: true, cell: (g) => <Link href={`/jobs/${g.jobId}`}>#{g.jobId}</Link> },
              { header: "User", cell: (g) => g.user },
              { header: "Command", ellipsis: "35%", cell: (g) => <span className="mono" title={g.fingerprint}>{g.fingerprint}</span> },
              { header: "Declared", align: "right", nowrap: true, cell: (g) => size(g.declaredMb) },
              { header: "Observed peak", align: "right", nowrap: true, cell: (g) => size(g.observedPeakMb) },
              { header: "Scheduled now", align: "right", nowrap: true, cell: (g) => (g.scheduledMb == null ? "no tasks left" : size(g.scheduledMb)) },
              { header: "Difference", cell: (g) => g.mismatch && <StateChip state={g.mismatch} /> },
            ]}
          />
        </Section>
      )}

      {me.isAdmin && <AddMachine />}
    </Page>
  );
}
