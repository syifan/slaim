import { ActionIcon, Button, Menu, Modal, SimpleGrid, Stack, Text, TextInput, Textarea } from "@mantine/core";
import { IconDots } from "@tabler/icons-react";
import { Link } from "wouter";
import { useState } from "react";
import { api, ApiError } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { JoinInfo, Machine, MemoryGroup, Reservation, User } from "../api/types.ts";
import { CopyBlock, Notice, NumberField, Page, Section, StateChip } from "../components/bits.tsx";
import { SegmentBar } from "../components/marks.tsx";
import { TONE_COLOR } from "../theme.ts";
import { confirmDestructive } from "../components/confirm.tsx";
import { DataTable, type Column } from "../components/DataTable.tsx";
import { count, memory, num, size, when } from "../format.ts";
import { useQueryParams } from "../useQueryParams.ts";

const MACHINES = "/api/machines";
const ADMIN = "/api/admin/machines";
/** A machine's state shows on the Cluster page, in the job lists and in the task lists. */
const CHANGED = [MACHINES, "/api/jobs", "/api/tasks", "/api/cluster"];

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
    invalidates: CHANGED,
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
        1. On the new machine, run this with sudo. It creates the <b>{join.data?.sshUser ?? "service"}</b> account and installs the head's SSH key (on macOS, also turn on Remote
        Login).
      </Text>
      {join.data && <CopyBlock value={join.data.command} label="Copy command" />}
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
    </Section>
  );
}

/** Changes the account and the work directory slaim uses on a machine. */
function SshSettings({ machine: m, onClose }: { machine: Machine; onClose: () => void }) {
  const [form, setForm] = useState({ sshUser: m.sshUser, workDir: m.workDir });
  const save = useAction({
    run: () => api<Machine>("POST", `${ADMIN}/${m.name}/ssh`, { sshUser: form.sshUser.trim(), workDir: form.workDir.trim() }),
    success: (saved) => (saved.status === "ready" ? `SSH settings of ${m.name} saved; the probe passed` : `SSH settings of ${m.name} saved, but the probe failed: ${saved.error ?? saved.status}`),
    invalidates: [...CHANGED, "/api/admin/audit"],
  });
  return (
    <Modal opened onClose={onClose} title={`SSH settings of ${m.name}`}>
      <form onSubmit={(e) => (e.preventDefault(), save.mutate(undefined, { onSuccess: onClose }))}>
        <Stack gap="sm" align="flex-start">
          <Text size="sm">
            Possible only while no task runs on the machine: drain it and wait until it is idle. The machine is probed with the new values. Files of earlier tasks stay under the old account
            and directory and can no longer be fetched here.
          </Text>
          <TextInput w="100%" label="SSH user" value={form.sshUser} autoCapitalize="none" onChange={(e) => setForm({ ...form, sshUser: e.currentTarget.value })} />
          <TextInput
            w="100%"
            label="Work directory"
            description="Relative to the SSH user's home."
            value={form.workDir}
            autoCapitalize="none"
            onChange={(e) => setForm({ ...form, workDir: e.currentTarget.value })}
          />
          <Button type="submit" loading={save.isPending} disabled={!form.sshUser.trim() || !form.workDir.trim()}>Save and probe</Button>
        </Stack>
      </form>
    </Modal>
  );
}

/** What the policy agent and everybody should know about a machine, in plain words. */
function NoteEditor({ machine: m, onClose }: { machine: Machine; onClose: () => void }) {
  const [note, setNote] = useState(m.note);
  // The note as it was when the editor opened: saving fails if it has changed since.
  const [expected] = useState(m.note);
  const save = useAction({
    run: () => api<Machine>("PUT", `${ADMIN}/${m.name}/note`, { note: note.trim(), expected }),
    success: `Note on ${m.name} saved`,
    invalidates: [MACHINES, "/api/admin/audit"],
    onError: () => true, // shown in the editor, which keeps the draft
  });
  return (
    <Modal opened onClose={onClose} title={`Note on ${m.name}`}>
      <form onSubmit={(e) => (e.preventDefault(), save.mutate(undefined, { onSuccess: onClose }))}>
        <Stack gap="sm" align="flex-start">
          <Text size="sm">The policy agent keeps to it as it does to the policies, and every user sees it.</Text>
          <Textarea w="100%" label="Note" placeholder="e.g. Only usable from 8 pm to 8 am" autosize minRows={3} maxLength={4000} value={note} readOnly={save.isPending} onChange={(e) => setNote(e.currentTarget.value)} />
          {save.error && <Notice tone="bad" title="Not saved">{save.error.message}</Notice>}
          <Button type="submit" loading={save.isPending}>Save</Button>
        </Stack>
      </form>
    </Modal>
  );
}

/** The buttons an admin has for one machine. */
function MachineActions({ machine: m }: { machine: Machine }) {
  const post = useAction({
    run: ({ action, body }: { action: "probe" | "drain"; body?: unknown; done: string }) => api<Machine>("POST", `${ADMIN}/${m.name}/${action}`, body),
    success: (_, { done }) => done,
    invalidates: CHANGED,
  });
  const remove = useAction({
    run: ({ force }: { force: boolean }) => api("DELETE", `${ADMIN}/${m.name}${force ? "?force=true" : ""}`),
    success: `${m.name} removed`,
    invalidates: CHANGED,
    // The server refuses while tasks it has to kill may still run there, and says that `force` overrides it.
    onError: (error, { force }) => {
      if (force || !(error instanceof ApiError && error.status === 409 && error.message.includes("force=true"))) return false;
      confirmDestructive({
        title: `Force remove ${m.name}?`,
        message: `${error.message} Forcing gives up on killing those tasks: do it only if the machine is gone for good.`,
        confirmLabel: "Force remove",
        onConfirm: () => remove.mutate({ force: true }),
      });
      return true;
    },
  });
  const busy = post.isPending || remove.isPending;
  const [editingSsh, setEditingSsh] = useState(false);
  const [editingNote, setEditingNote] = useState(false);

  return (
    <>
      {editingSsh && <SshSettings machine={m} onClose={() => setEditingSsh(false)} />}
      {editingNote && <NoteEditor machine={m} onClose={() => setEditingNote(false)} />}
      <Menu position="bottom-end" withinPortal>
        <Menu.Target>
          <ActionIcon variant="subtle" size="sm" aria-label={`Actions for ${m.name}`} loading={busy}>
            <IconDots size={16} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label>{m.name}</Menu.Label>
          <Menu.Item onClick={() => post.mutate({ action: "probe", done: `${m.name} probed` })}>Probe</Menu.Item>
          <Menu.Item onClick={() => post.mutate({ action: "drain", body: { draining: !m.draining }, done: !m.draining ? `${m.name} is draining` : m.paused ? `${m.name} no longer drains; the policy agent has paused it` : `${m.name} takes tasks again` })}>
            {m.draining ? "Undrain" : "Drain"}
          </Menu.Item>
          <Menu.Item onClick={() => setEditingNote(true)}>Note</Menu.Item>
          <Menu.Item onClick={() => setEditingSsh(true)}>SSH settings</Menu.Item>
          <Menu.Divider />
          <Menu.Item
            onClick={() =>
              confirmDestructive({
                title: `Remove ${m.name}?`,
                message: "The machine leaves the cluster. A machine that is ready must be drained first, and its tasks must have finished.",
                confirmLabel: "Remove",
                onConfirm: () => remove.mutate({ force: false }),
              })
            }
          >
            Remove
          </Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </>
  );
}

function Preference({ machine: m }: { machine: Machine }) {
  const set = useAction({
    run: (preference: number) => api<Machine>("POST", `${ADMIN}/${m.name}/preference`, { preference }),
    success: (_, preference) => `Preference of ${m.name} set to ${preference}`,
    invalidates: [MACHINES],
  });
  return <NumberField label={`Preference of ${m.name}`} value={m.preference} width={64} size="xs" onCommit={(preference) => set.mutate(preference)} />;
}

/** Used against available, with a thin bar under the numbers. */
function Use({ used, total, format, warnWhenFull = false }: { used: number; total: number; format: (n: number) => string; warnWhenFull?: boolean }) {
  if (!total) return <span className="muted">none</span>;
  const share = Math.min(used / total, 1);
  return (
    <div style={{ minWidth: 92, whiteSpace: "nowrap" }}>
      <span>{format(used)}</span> <span className="muted">/ {format(total)}</span>
      <SegmentBar segments={[{ value: used, color: warnWhenFull && share >= 0.9 ? TONE_COLOR.bad : TONE_COLOR.active, label: "in use" }]} total={total} label={`${format(used)} of ${format(total)}`} />
    </div>
  );
}

const STATUS_ORDER = ["unreachable", "error", "unprobed", "draining", "paused", "ready"];
const statusOf = (m: Machine) => (m.status !== "ready" ? m.status : m.draining ? "draining" : m.paused ? "paused" : "ready");
const byText = (of: (m: Machine) => string) => (a: Machine, b: Machine) => of(a).localeCompare(of(b), undefined, { numeric: true });
const byNumber = (of: (m: Machine) => number) => (a: Machine, b: Machine) => of(a) - of(b);

export function Machines({ me }: { me: User }) {
  const machines = useApiQuery<Machine[]>(MACHINES);
  const reservations = useApiQuery<Reservation[]>("/api/reservations", { poll: POLL.slow });
  const memoryGroups = useApiQuery<MemoryGroup[]>("/api/memory", { poll: POLL.slow });
  const [params, setParams] = useQueryParams();
  const q = params.get("q") ?? "";
  const shown = machines.data?.filter((m) => !q || m.name.toLowerCase().includes(q.toLowerCase()) || m.labels.includes(q));
  const mismatches = memoryGroups.data?.filter((g) => g.mismatch);

  const columns: Column<Machine>[] = [
    { header: "Machine", title: true, nowrap: true, sort: byText((m) => m.name), cell: (m) => <span title={`${m.sshUser}@${m.host}${m.port ? `:${m.port}` : ""}:~/${m.workDir}`}>{m.name}</span> },
    { header: "Labels", nowrap: true, sort: byText((m) => m.labels.join(",")), cell: (m) => <span className="muted">{m.labels.join(", ")}</span> },
    {
      header: "Status",
      sort: byNumber((m) => STATUS_ORDER.indexOf(statusOf(m))),
      cell: (m) => (
        <span title={m.error ?? undefined}>
          <StateChip state={statusOf(m)} />
          {m.error && <Text size="xs" c="dimmed" maw={260} lineClamp={1}>{m.error}</Text>}
          {m.paused && <Text className="cell-text" size="xs" c="dimmed" maw={260}>Paused by the policy agent since {when(m.paused.since)}: {m.paused.reason}</Text>}
        </span>
      ),
    },
    // Always there: a column that comes and goes would remount the row's actions, and with them an open note editor.
    { header: "Note", cell: (m) => m.note && <Text className="cell-text" size="xs" maw={320} style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{m.note}</Text> },
    { header: "System", nowrap: true, sort: byText((m) => `${m.os} ${m.arch}`), cell: (m) => m.os && <span className="muted">{m.os} {m.arch}</span> },
    { header: "Cores", sort: byNumber((m) => m.usedCores / (m.capacity.cores || 1)), cell: (m) => <Use used={m.usedCores} total={m.capacity.cores} format={num} /> },
    { header: "Memory scheduled", sort: byNumber((m) => m.scheduledMemoryMb / (m.capacity.memoryMb || 1)), cell: (m) => <Use used={m.scheduledMemoryMb} total={m.capacity.memoryMb} format={memory} warnWhenFull /> },
    { header: "GPUs", align: "right", sort: byNumber((m) => m.capacity.gpus), cell: (m) => (m.capacity.gpus ? `${m.usedGpus} / ${m.capacity.gpus}` : "") },
    { header: "Tasks", align: "right", sort: byNumber((m) => m.runningTasks), cell: (m) => count(m.runningTasks) },
    { header: "Load", align: "right", sort: byNumber((m) => m.load1 ?? -1), cell: (m) => m.load1?.toFixed(1) },
    { header: "Free disk", align: "right", nowrap: true, sort: byNumber((m) => m.freeDiskMb ?? -1), cell: (m) => m.freeDiskMb != null && size(m.freeDiskMb) },
    { header: "Preference", align: "right", sort: byNumber((m) => m.preference), cell: (m) => (me.isAdmin ? <Preference machine={m} /> : m.preference) },
    ...(me.isAdmin ? [{ header: "", align: "right" as const, cell: (m: Machine) => <MachineActions machine={m} /> }] : []),
  ];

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
            w={240}
            defaultValue={q}
            key={q}
            onBlur={(e) => setParams({ q: e.currentTarget.value.trim() })}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
          {q && <Button variant="subtle" size="compact-sm" onClick={() => setParams({ q: null })}>Show all</Button>}
        </div>
        <DataTable
          rows={shown}
          error={machines.error} updatedAt={machines.dataUpdatedAt}
          rowKey={(m) => m.name}
          empty={q ? "No machine matches." : "No machines yet."}
          columns={columns}
          defaultSort={{ by: "Machine", descending: false }}
        />
        <p className="sub" style={{ marginTop: 10 }}>
          Machines with a higher preference are used first. On a machine that the policy agent has paused no new tasks start; running ones finish. A machine in the error state could not start a task; it is probed again every few minutes
          {me.isAdmin ? ", or at once with Probe. To remove a machine: drain it, wait for its tasks to finish, then remove it." : "."}
        </p>
      </div>

      {/* Shown when there is something to show, or it could not be read. */}
      {(!!reservations.data?.length || reservations.error) && (
        <Section title="Reservations" hint="While a reservation is open, only its user's tasks are placed on the machine.">
          <DataTable
            rows={reservations.data}
            error={reservations.error} updatedAt={reservations.dataUpdatedAt}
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
