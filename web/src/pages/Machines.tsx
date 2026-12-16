import { Badge, Button, Group, Modal, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { api, ApiError } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { JoinInfo, Machine, User } from "../api/types.ts";
import { CopyBlock, NumberField, Page, Section, StateChip, Usage } from "../components/bits.tsx";
import { confirmDestructive } from "../components/confirm.tsx";
import { DataTable, type Column } from "../components/DataTable.tsx";
import { num, size } from "../format.ts";

const MACHINES = "/api/machines";
const ADMIN = "/api/admin/machines";
/** A machine's state shows on the overview, in the job lists and in the task lists. */
const CHANGED = [MACHINES, "/api/jobs", "/api/tasks"];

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

  return (
    <Group gap={6} wrap="nowrap">
      {editingSsh && <SshSettings machine={m} onClose={() => setEditingSsh(false)} />}
      <Button variant="default" size="sm" disabled={busy} onClick={() => post.mutate({ action: "probe", done: `${m.name} probed` })}>Probe</Button>
      <Button
        variant="default"
        size="sm"
        disabled={busy}
        onClick={() => post.mutate({ action: "drain", body: { draining: !m.draining }, done: m.draining ? `${m.name} takes tasks again` : `${m.name} is draining` })}
      >
        {m.draining ? "Undrain" : "Drain"}
      </Button>
      <Button variant="default" size="sm" disabled={busy} aria-label={`SSH settings of ${m.name}`} onClick={() => setEditingSsh(true)}>SSH</Button>
      <Button
        variant="default"
        size="sm"
        disabled={busy}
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
      </Button>
    </Group>
  );
}

function Preference({ machine: m }: { machine: Machine }) {
  const set = useAction({
    run: (preference: number) => api<Machine>("POST", `${ADMIN}/${m.name}/preference`, { preference }),
    success: (_, preference) => `Preference of ${m.name} set to ${preference}`,
    invalidates: [MACHINES],
  });
  return <NumberField label={`Preference of ${m.name}`} value={m.preference} width={80} onCommit={(preference) => set.mutate(preference)} />;
}

export function Machines({ me }: { me: User }) {
  const machines = useApiQuery<Machine[]>(MACHINES);
  const columns: Column<Machine>[] = [
    {
      header: "Machine",
      title: true,
      cell: (m) => (
        <>
          {m.name}
          <Text size="xs" c="dimmed" fw={400}>{m.sshUser}@{m.host}{m.port ? `:${m.port}` : ""}:~/{m.workDir}</Text>
        </>
      ),
    },
    {
      header: "Status",
      cell: (m) => (
        <Stack gap={4} align="flex-start">
          <StateChip state={m.draining ? "draining" : m.status} />
          {m.error && <Text size="xs" maw={280} style={{ overflowWrap: "anywhere" }}>{m.error}</Text>}
        </Stack>
      ),
    },
    { header: "System", nowrap: true, cell: (m) => m.os && `${m.os} ${m.arch}` },
    {
      header: "Use",
      cell: (m) => (
        <Stack gap={4} miw={150}>
          <Usage label="Cores" used={m.usedCores} total={m.capacity.cores} format={num} />
          <Usage label="Memory" used={m.scheduledMemoryMb} total={m.capacity.memoryMb} format={size} warnWhenFull />
          {m.capacity.gpus > 0 && <Usage label="GPUs" used={m.usedGpus} total={m.capacity.gpus} />}
        </Stack>
      ),
    },
    { header: "Tasks", cell: (m) => m.runningTasks },
    { header: "Labels", cell: (m) => m.labels.length > 0 && <Group gap={4} justify="flex-end">{m.labels.map((l) => <Badge key={l} variant="default" radius="sm" tt="none">{l}</Badge>)}</Group> },
    { header: "Preference", cell: (m) => (me.isAdmin ? <Preference machine={m} /> : m.preference) },
    ...(me.isAdmin ? [{ header: "", cell: (m: Machine) => <MachineActions machine={m} /> }] : []),
  ];

  return (
    <Page title="Machines">
      <DataTable rows={machines.data} error={machines.error} updatedAt={machines.dataUpdatedAt} rowKey={(m) => m.name} empty="No machines yet." columns={columns} />
      <Text size="sm" c="dimmed">
        Machines with a higher preference are used first. A machine in the error state could not start a task; it is probed again every few minutes
        {me.isAdmin ? ", or at once with Probe. To remove a machine: drain it, wait for its tasks to finish, then remove it." : "."}
      </Text>
      {me.isAdmin && <AddMachine />}
    </Page>
  );
}

