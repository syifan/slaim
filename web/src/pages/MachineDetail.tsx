import { ActionIcon, Group, Menu, Modal, SimpleGrid, Stack, Text, TextInput, Button } from "@mantine/core";
import { IconDots } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { api, ApiError } from "../api/client.ts";
import { useAction, useApiQuery } from "../api/hooks.ts";
import type { Machine, User } from "../api/types.ts";
import { Fact, Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { CapacityChart, CapacityKey } from "../components/charts.tsx";
import { confirmDestructive } from "../components/confirm.tsx";
import { capacityOver, currentUse, MACHINE_CHANGED, MACHINES, statusOf, useMachineHistory } from "../components/machine.tsx";
import { SegmentBar } from "../components/marks.tsx";
import { NoteEditor } from "../components/NoteEditor.tsx";
import { ago, cores, count, duration, memory, num, plural, size } from "../format.ts";
import { TONE_COLOR } from "../theme.ts";

const ADMIN = "/api/admin/machines";

/** Changes the account and the work directory slaim uses on a machine. */
function SshSettings({ machine: m, onClose }: { machine: Machine; onClose: () => void }) {
  const [form, setForm] = useState({ sshUser: m.sshUser, workDir: m.workDir });
  const save = useAction({
    run: () => api<Machine>("POST", `${ADMIN}/${m.name}/ssh`, { sshUser: form.sshUser.trim(), workDir: form.workDir.trim() }),
    success: (saved) => (saved.status === "ready" ? `SSH settings of ${m.name} saved; the probe passed` : `SSH settings of ${m.name} saved, but the probe failed: ${saved.error ?? saved.status}`),
    invalidates: [...MACHINE_CHANGED, "/api/admin/audit"],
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
const MachineNote = ({ machine: m, onClose }: { machine: Machine; onClose: () => void }) => (
  <NoteEditor
    title={`Note on ${m.name}`}
    intro="The policy agent keeps to it as it does to the global note, and every user sees it."
    note={m.note}
    path={`${ADMIN}/${m.name}/note`}
    success={`Note on ${m.name} saved`}
    invalidates={[MACHINES, "/api/admin/audit"]}
    placeholder="e.g. Only usable from 8 pm to 8 am"
    maxLength={4000}
    onClose={onClose}
  />
);

/** What an admin can do with a machine. */
function MachineActions({ machine: m }: { machine: Machine }) {
  const post = useAction({
    run: ({ action, body }: { action: "probe" | "drain"; body?: unknown; done: string }) => api<Machine>("POST", `${ADMIN}/${m.name}/${action}`, body),
    success: (_, { done }) => done,
    invalidates: MACHINE_CHANGED,
  });
  const remove = useAction({
    run: ({ force }: { force: boolean }) => api("DELETE", `${ADMIN}/${m.name}${force ? "?force=true" : ""}`),
    success: `${m.name} removed`,
    invalidates: MACHINE_CHANGED,
    // The server refuses while tasks it has to kill may still run there, and says that `force` overrides it.
    onError: (error, { force }) => {
      if (force || !(error instanceof ApiError && error.status === 409 && error.message.includes("force=true"))) return false;
      confirmDestructive({
        title: `Force remove ${m.name}?`,
        message: `${error.message} Forcing gives up on killing those tasks: do it only if the machine is gone for good.`,
        confirmLabel: "Force remove",
        onConfirm: () => removeMachine(true),
      });
      return true;
    },
  });
  const [, navigate] = useLocation();
  // Its page is gone with it, also for the back button.
  const removeMachine = (force: boolean) => remove.mutate({ force }, { onSuccess: () => navigate("/machines", { replace: true }) });
  const busy = post.isPending || remove.isPending;
  const [editingSsh, setEditingSsh] = useState(false);
  const [editingNote, setEditingNote] = useState(false);

  return (
    <>
      {editingSsh && <SshSettings machine={m} onClose={() => setEditingSsh(false)} />}
      {editingNote && <MachineNote machine={m} onClose={() => setEditingNote(false)} />}
      <Menu position="bottom-end" withinPortal>
        <Menu.Target>
          <ActionIcon variant="default" size="lg" aria-label={`Actions for ${m.name}`} loading={busy}>
            <IconDots size={18} />
          </ActionIcon>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Label>{m.name}</Menu.Label>
          <Menu.Item onClick={() => post.mutate({ action: "probe", done: `${m.name} probed` })}>Probe</Menu.Item>
          <Menu.Item onClick={() => post.mutate({ action: "drain", body: { draining: !m.draining }, done: !m.draining ? `${m.name} is draining` : `${m.name} starts tasks again` })}>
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
                onConfirm: () => removeMachine(false),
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

/** The machine's queue: its pending tasks, the cores they declare, and how long the first has waited. */
function Queue({ machine: m }: { machine: Machine }) {
  if (!m.queue) return <span className="muted">empty</span>;
  return (
    <div>
      {plural(m.queue.tasks, "task")}{" "}
      <span className="muted">{cores(m.queue.cores)} {m.queue.cores === 1 ? "core" : "cores"}</span>
      <Text size="xs" c="dimmed">oldest waits {duration(Date.now() - m.queue.since)}</Text>
    </div>
  );
}

/**
 * What is scheduled against what slaim may use and, under it, what the
 * machine measured, each with a thin bar; a bar is full when its amount is
 * more than that. No measured line where there is no measurement.
 */
function Use({ scheduled, measured, measuredAs, total, format, warnWhenFull = false }: {
  scheduled: number;
  measured: number | null;
  /** What the measured amount is, written after it: "load", "in use". */
  measuredAs: string;
  total: number;
  format: (n: number) => string;
  warnWhenFull?: boolean;
}) {
  if (!total) return <span className="muted">none</span>;
  const color = warnWhenFull && scheduled / total >= 0.9 ? TONE_COLOR.bad : TONE_COLOR.active;
  return (
    <div style={{ maxWidth: 360 }}>
      <span>{format(scheduled)}</span> <span className="muted">/ {format(total)} scheduled</span>
      <SegmentBar segments={[{ value: scheduled, color, label: "scheduled", text: `${format(scheduled)} scheduled` }]} total={total} label={`${format(scheduled)} of ${format(total)} scheduled`} />
      {measured !== null && (
        <>
          <span>{format(measured)}</span> <span className="muted">{measuredAs}</span>
          <SegmentBar segments={[{ value: measured, color: TONE_COLOR.neutral, label: measuredAs, text: `${format(measured)} ${measuredAs}` }]} total={total} label={`${format(measured)} ${measuredAs}, of ${format(total)}`} />
        </>
      )}
    </div>
  );
}

/** How far back the charts look. */
const HOURS = 24;

/** The two charts: what was scheduled on the machine and what it measured over the last day. */
function History({ machine: m }: { machine: Machine }) {
  const history = useMachineHistory(HOURS, m.name);
  const over = capacityOver(m, history.data, HOURS);
  return (
    <Section title={`Last ${HOURS} hours`}>
      {history.error && <Notice tone="warning" title="Could not load the history">{history.error.message}</Notice>}
      <div className="keys" style={{ margin: 0 }}><CapacityKey /></div>
      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="xl">
        {m.capacity.cores > 0 && (
          <CapacityChart
            {...over.cores}
            label="Cores scheduled and load over time"
            format={(n) => `${num(n)} ${n === 1 ? "core" : "cores"}`}
            read={(scheduled, load) => [scheduled !== null && `${num(scheduled)} ${scheduled === 1 ? "core" : "cores"} scheduled`, load === null ? "load not measured" : `load ${num(load)}`].filter(Boolean).join(", ")}
          />
        )}
        {m.capacity.memoryMb > 0 && (
          <CapacityChart
            {...over.memory}
            label="Memory scheduled and in use over time"
            format={memory}
            read={(scheduled, used) => [scheduled !== null && `${memory(scheduled)} scheduled`, used === null ? "use not measured" : `${memory(used)} in use`].filter(Boolean).join(", ")}
          />
        )}
      </SimpleGrid>
    </Section>
  );
}

/** Everything about one machine, and what an admin can do with it. */
export function MachineDetail({ name, me }: { name: string; me: User }) {
  const machines = useApiQuery<Machine[]>(MACHINES);
  const m = machines.data?.find((x) => x.name === name);
  // Reached from anywhere in a long page of machines: this one starts at its top.
  useEffect(() => void window.scrollTo(0, 0), []);
  const now = m && currentUse(m);

  return (
    <Page
      title={name}
      small={<Link href="/machines">Machines</Link>}
      actions={m && <Group gap="sm"><StateChip state={statusOf(m)} />{me.isAdmin && <MachineActions machine={m} />}</Group>}
    >
      <QueryError error={machines.error} updatedAt={machines.dataUpdatedAt} />
      {!machines.data && !machines.error && <Text c="dimmed" size="sm">Loading…</Text>}
      {machines.data && !m && <Notice title="No such machine">There is no machine of this name now. It may have been removed.</Notice>}
      {m && now && (
        <>
          {m.error && <Notice tone="bad">{m.error}</Notice>}
          <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="md">
            <Fact label="Cores" value={<Use scheduled={m.usedCores} measured={now.load1} measuredAs="load" total={m.capacity.cores} format={num} />} />
            <Fact label="Memory" value={<Use scheduled={m.scheduledMemoryMb} measured={now.memoryInUseMb} measuredAs="in use" total={m.capacity.memoryMb} format={memory} warnWhenFull />} />
          </SimpleGrid>
          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
            <Fact label="Running tasks" value={count(m.runningTasks)} />
            <Fact label="Queue" value={<Queue machine={m} />} />
            {m.capacity.gpus > 0 && <Fact label="GPUs" value={`${count(m.usedGpus)} / ${count(m.capacity.gpus)} in use`} />}
            <Fact label="Free disk" value={m.freeDiskMb == null ? "not measured" : size(m.freeDiskMb)} />
            <Fact label="System" value={m.os ? `${m.os} ${m.arch}` : "not probed"} />
            <Fact label="Labels" value={m.labels.join(", ") || "none"} />
            <Fact label="Address" value={`${m.sshUser}@${m.host}${m.port ? `:${m.port}` : ""}`} />
            <Fact label="Work directory" value={`~/${m.workDir}`} />
            <Fact label="Last measured" value={ago(m.measuredAt) || "never"} />
          </SimpleGrid>
          {m.note && <Fact label="Note" value={<span style={{ whiteSpace: "pre-wrap" }}>{m.note}</span>} />}
          <History machine={m} />
          {me.isAdmin && (
            <p className="sub">
              To remove the machine: drain it, wait for its tasks to finish, then remove it; tasks still in its queue go back to the global queue.
            </p>
          )}
        </>
      )}
    </Page>
  );
}
