import { Button, Group, SimpleGrid, Stack, Tabs, Text, Textarea, TextInput } from "@mantine/core";
import { useState } from "react";
import { Link } from "wouter";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { AuditEntry, Machine, SchedulerParams, Settings, User } from "../api/types.ts";
import { AddMachine } from "../components/AddMachine.tsx";
import { AddUser } from "../components/AddUser.tsx";
import { AgentModels } from "../components/AgentModels.tsx";
import { NumberField, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { confirmDestructive, offerForce } from "../components/confirm.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { byName, machinePath, MACHINES, statusOf, statusText } from "../components/machine.tsx";
import { MailServer } from "../components/MailServer.tsx";
import { ChangeLimits, limitText, sizeText } from "../components/MachineLimits.tsx";
import { NoteEditor } from "../components/NoteEditor.tsx";
import { when } from "../format.ts";
import { useQueryParams } from "../useQueryParams.ts";

const NOTE = "/api/note";
const USERS = "/api/admin/users";
const PARAMS = "/api/params";
const SETTINGS = "/api/admin/settings";
const AUDIT = "/api/admin/audit";
/** A changed setting shows in the audit log; the agent's also in whether the site says the agent is on. */
const SETTINGS_CHANGED = [SETTINGS, AUDIT, "/api/info"];

const useSettings = () => useApiQuery<Settings>(SETTINGS, { poll: POLL.slow });

/** Saves fields of one section of the settings; null unsets a field. */
const useSaveSettings = (section: "ssh" | "monitor" | "agent", success: string) =>
  useAction({
    run: (changes: Record<string, unknown>) => api<Settings>("PUT", `${SETTINGS}/${section}`, changes),
    success,
    invalidates: SETTINGS_CHANGED,
  });

/** What the admins say about the whole cluster: the policy agent is given it in every run, and may edit it on an admin's word. */
function GlobalNote() {
  const note = useApiQuery<{ note: string }>(NOTE, { poll: POLL.slow });
  const [editing, setEditing] = useState(false);
  return (
    <Section title="Global note" hint="The admins' word about the whole cluster, in plain language, e.g. who goes first this week or which machines are kept for what. Every user sees it, and the policy agent keeps to it in every run. The agent may also edit it when an admin asks it to.">
      <QueryError error={note.error} updatedAt={note.dataUpdatedAt} />
      {note.data && <div className="message">{note.data.note || <Text c="dimmed" size="sm">No global note.</Text>}</div>}
      {note.data && <Button variant="default" onClick={() => setEditing(true)}>Edit</Button>}
      {editing && note.data && (
        <NoteEditor
          title="Global note"
          intro="The policy agent keeps to it in every run, and every user sees it."
          note={note.data.note}
          path="/api/admin/note"
          success="Global note saved"
          invalidates={[NOTE, AUDIT]}
          placeholder="e.g. alice's jobs go first this week"
          maxLength={8000}
          onClose={() => setEditing(false)}
        />
      )}
    </Section>
  );
}

function Users() {
  const users = useApiQuery<User[]>(USERS, { poll: POLL.slow });
  const me = useApiQuery<User>("/api/me", { poll: POLL.never });
  // Without a role, an existing user keeps theirs.
  const put = useAction({
    run: ({ user, isAdmin }: { user: string; isAdmin?: boolean; done: string }) => api<User>("PUT", `${USERS}/${user}`, { isAdmin }),
    success: (_, { done }) => done,
    invalidates: [USERS],
  });
  const remove = useAction({
    run: ({ user, force }: { user: User; force?: boolean }) => api("DELETE", `${USERS}/${user.login}${force ? "?force=true" : ""}`),
    success: (_, { user }) => `${user.login} removed`,
    invalidates: [USERS],
    onError: (error, { user, force }) => !force && offerForce(error, { title: `Force remove ${user.login}?`, onlyIf: "every cluster named here is gone for good", onConfirm: () => remove.mutate({ user, force: true }) }),
  });

  return (
    <Section title="Users" hint="GitHub users who may log in. How much of the cluster each gets is the policy agent's to decide, by what the global note and the users' sessions say.">
      <DataTable
        rows={users.data}
        error={users.error} updatedAt={users.dataUpdatedAt}
        rowKey={(u) => u.login}
        empty="No users."
        columns={[
          { header: "GitHub user", title: true, cell: (u) => u.login },
          { header: "Role", cell: (u) => (u.isAdmin ? "Admin" : "User") + (u.login === me.data?.login ? " (you)" : "") },
          {
            header: "",
            // Only another admin can remove or demote an admin.
            cell: (u) => u.login !== me.data?.login && (
              <Group gap={6} wrap="nowrap">
                <Button variant="default" size="xs" onClick={() => put.mutate({ user: u.login, isAdmin: !u.isAdmin, done: `${u.login} is now ${u.isAdmin ? "a user" : "an admin"}` })}>
                  {u.isAdmin ? "Make user" : "Make admin"}
                </Button>
                <Button
                  variant="default"
                  size="xs"
                  onClick={() =>
                    confirmDestructive({
                      title: `Remove ${u.login}?`,
                      message: "The user can no longer log in, and their tokens stop working.",
                      confirmLabel: "Remove",
                      onConfirm: () => remove.mutate({ user: u }),
                    })
                  }
                >
                  Remove
                </Button>
              </Group>
            ),
          },
        ]}
      />
      <AddUser users={users.data ?? []} onAdd={(user, done) => put.mutate({ user, done: `${user} added` }, { onSuccess: done })} />
    </Section>
  );
}

const PARAM_LABELS: Record<keyof SchedulerParams, string> = {
  memoryReserve: "Memory reserve: this share of a machine's memory is kept free (0.1 is a tenth); when less is free, a running task is stopped and queued again",
  maxLoadFactor: "A machine is full when its measured load exceeds cores × this factor, plus the tolerance",
  loadToleranceCores: "Load tolerance: measured load, in cores, a machine may carry beyond that limit",
};

/** Every machine with how much slaim may use of it, which can be changed here. */
function MachineList() {
  const machines = useApiQuery<Machine[]>(MACHINES);
  return (
    <Section title="All machines" hint="The limit is how much Slaim may use of a machine at most. To probe, drain or remove one, or to change its note, open its page.">
      <DataTable
        rows={machines.data}
        error={machines.error} updatedAt={machines.dataUpdatedAt}
        rowKey={(m) => m.id}
        empty="No machines yet."
        defaultSort={{ by: "Name", descending: false }}
        columns={[
          { header: "Name", title: true, cell: (m) => <Link href={machinePath(m.name)}>{m.name}</Link>, sort: byName },
          { header: "State", nowrap: true, cell: (m) => <StateChip state={statusOf(m)} label={statusText(m)} />, sort: (a, b) => statusText(a).localeCompare(statusText(b)) },
          { header: "Size", cell: (m) => sizeText(m) ?? <span className="muted">not known</span> },
          { header: "Limit", cell: (m) => limitText(m) ?? <span className="muted">none</span> },
          { header: "", cell: (m) => <ChangeLimits machine={m} /> },
        ]}
      />
    </Section>
  );
}

function Params() {
  const params = useApiQuery<SchedulerParams>(PARAMS, { poll: POLL.slow });
  const set = useAction({
    run: (change: Partial<SchedulerParams>) => api<SchedulerParams>("PUT", "/api/admin/params", change),
    success: "Parameter saved",
    invalidates: [PARAMS, AUDIT],
  });
  return (
    <Section title="Scheduler parameters" hint="Hardware safety for the dispatcher, set by admins only; the policy agent cannot change them. An edit is saved when you leave the field.">
      <QueryError error={params.error} updatedAt={params.dataUpdatedAt} />
      {params.data &&
        (Object.keys(PARAM_LABELS) as (keyof SchedulerParams)[]).map((key) => (
          <Group key={key} gap="sm" wrap="nowrap" align="center">
            <NumberField label={PARAM_LABELS[key]} value={params.data[key]} onCommit={(value) => set.mutate({ [key]: value })} />
            <Text size="sm">{PARAM_LABELS[key]}</Text>
          </Group>
        ))}
    </Section>
  );
}

function Models() {
  const settings = useSettings();
  return (
    <Section title="Models" hint="The policy agent tries them from the top down: if a run fails with one, the next takes over at once. If all fail, it starts again at the top after a pause. A change applies from the agent's next run; a run in progress finishes with the model it started with, unless the agent is turned off or Slaim signs out of the ChatGPT account it uses. Test connection makes one small call to a model with its saved settings.">
      <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
      {settings.data && <AgentModels settings={settings.data} changes={SETTINGS_CHANGED} />}
    </Section>
  );
}

const RUN_LABELS: Record<keyof Settings["agent"], string> = {
  maxSteps: "Maximum steps per run: upper bound on model calls in one run of the agent",
  wakeMinutes: "Minutes between routine runs: most things, such as tasks that finish, start a run no sooner than this after the last one began; messages start one at once, and jobs that a person submits soon after they are briefed. The agent is told to give each machine at least an hour of work, and three times as much as this",
};

const MONITOR_LABELS: Record<keyof Settings["monitor"], string> = {
  pollIntervalSeconds: "Seconds between polls of the workers (one SSH round trip per worker)",
  slurmPollSeconds: "The same on a partition of a Slurm cluster, for each user with tasks there: each poll asks the cluster's own scheduler",
  unreachableAfterPolls: "Failed polls in a row before a worker counts as unreachable and its tasks are requeued (those on a Slurm cluster are not: they go on there)",
  reprobeMinutes: "Minutes between probes of a machine in the error state, and of every partition of a Slurm cluster",
  longWaitMinutes: "Minutes a job may wait without starting a task before the policy agent is told",
};

/** A section of the settings that has only numbers, each with its label. */
function Numbers({ section, title, hint, labels }: { section: "agent" | "monitor"; title: string; hint: string; labels: Record<string, string> }) {
  const settings = useSettings();
  const save = useSaveSettings(section, "Setting saved");
  const values: Record<string, number> | undefined = settings.data?.[section];
  return (
    <Section title={title} hint={hint}>
      <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
      {values &&
        Object.entries(labels).map(([key, label]) => (
          <Group key={key} gap="sm" wrap="nowrap" align="center">
            <NumberField label={label} value={values[key]!} onCommit={(value) => save.mutate({ [key]: value })} />
            <Text size="sm">{label}</Text>
          </Group>
        ))}
    </Section>
  );
}

const Runs = () => <Numbers section="agent" title="Runs" hint="An edit is saved when you leave the field." labels={RUN_LABELS} />;
const Monitor = () => <Numbers section="monitor" title="Monitor" hint="How the head watches the workers. An edit is saved when you leave the field and applies at once." labels={MONITOR_LABELS} />;

function SshForm({ ssh }: { ssh: Settings["ssh"] }) {
  const [form, setForm] = useState({ user: ssh.user, workDir: ssh.workDir, extraArgs: ssh.extraArgs.join("\n") });
  const save = useSaveSettings("ssh", "SSH defaults saved");
  const set = (change: Partial<typeof form>) => setForm({ ...form, ...change });
  const submit = () =>
    save.mutate({ user: form.user.trim(), workDir: form.workDir.trim(), extraArgs: form.extraArgs.split("\n").map((a) => a.trim()).filter(Boolean) });
  return (
    <form onSubmit={(e) => (e.preventDefault(), submit())}>
      <Stack gap="sm" align="flex-start">
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" w="100%">
          <TextInput label="SSH user" description="The service account the join command creates." value={form.user} autoCapitalize="none" onChange={(e) => set({ user: e.currentTarget.value })} />
          <TextInput label="Work directory" description="Where Slaim keeps its files on a worker, relative to the account's home." value={form.workDir} autoCapitalize="none" onChange={(e) => set({ workDir: e.currentTarget.value })} />
        </SimpleGrid>
        <Textarea
          w="100%"
          label="Extra ssh arguments"
          description="One argument per line, added to every ssh call to every machine."
          placeholder={"-o\nStrictHostKeyChecking=accept-new"}
          autosize
          minRows={2}
          className="mono"
          value={form.extraArgs}
          autoCapitalize="none"
          onChange={(e) => set({ extraArgs: e.currentTarget.value })}
        />
        <Button type="submit" loading={save.isPending}>Save</Button>
      </Stack>
    </form>
  );
}

function SshDefaults() {
  const settings = useSettings();
  return (
    <Section
      title="SSH defaults"
      hint="The SSH user and work directory are what a newly added machine gets; change an existing machine on its own page. Extra arguments apply to connections opened from now on."
    >
      <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
      {settings.data && <SshForm key={JSON.stringify(settings.data.ssh)} ssh={settings.data.ssh} />}
    </Section>
  );
}

function MailSettings() {
  const settings = useSettings();
  return (
    <Section
      title="Mail"
      hint="With a mail server, users can give an address on their Account page and get mail when the policy agent's question waits for them or something needs them. Any SMTP server will do. Without one, Slaim sends no mail. Webhooks need nothing here: each user sets their own."
    >
      <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
      {settings.data && <MailServer settings={settings.data} changes={[...SETTINGS_CHANGED, "/api/notifications"]} />}
    </Section>
  );
}

function AuditLog() {
  const entries = useApiQuery<AuditEntry[]>(AUDIT, { poll: POLL.slow });
  return (
    <Section title="Audit log" hint="Changes admins made to the scheduler parameters, to the policy agent's models and other settings, to the monitor, SSH defaults and the mail server, to the global note, and to a machine's SSH settings, limits and note, and the machines they let join, newest first, with notes as they were written. Changes of users are not recorded here, nor the policy agent's: those are in its runs.">
      <DataTable
        rows={entries.data}
        error={entries.error} updatedAt={entries.dataUpdatedAt}
        rowKey={(e) => e.id}
        empty="No changes yet."
        columns={[
          { header: "Setting", title: true, cell: (e) => <span className="mono">{e.key}</span> },
          { header: "Change", cell: (e) => <span className="mono" style={{ overflowWrap: "anywhere" }}>{e.oldValue} → {e.newValue}</span> },
          { header: "By", cell: (e) => e.user },
          { header: "When", nowrap: true, cell: (e) => when(e.at) },
        ]}
      />
    </Section>
  );
}

const TABS = [
  { value: "users", label: "Users", content: <Users /> },
  { value: "machines", label: "Machines", content: <><AddMachine /><MachineList /></> },
  { value: "scheduler", label: "Scheduler", content: <Params /> },
  { value: "agent", label: "Policy agent", content: <><GlobalNote /><Models /><Runs /></> },
  { value: "monitor", label: "Monitor", content: <Monitor /> },
  { value: "ssh", label: "SSH defaults", content: <SshDefaults /> },
  { value: "notifications", label: "Notifications", content: <MailSettings /> },
  { value: "audit", label: "Audit log", content: <AuditLog /> },
];

/** The admin console. Only the open tab is mounted, so only it asks the server; the address says which it is (`?tab=agent`). */
export function Admin() {
  const [params, set] = useQueryParams();
  const open = TABS.find((t) => t.value === params.get("tab")) ?? TABS[0]!;
  return (
    <Page title="Admin">
      <Tabs value={open.value} onChange={(tab) => set({ tab: tab === TABS[0]!.value ? null : tab })} keepMounted={false}>
        <Tabs.List mb="md">
          {TABS.map((t) => <Tabs.Tab key={t.value} value={t.value}>{t.label}</Tabs.Tab>)}
        </Tabs.List>
        {TABS.map((t) => (
          <Tabs.Panel key={t.value} value={t.value}>
            <Stack gap="lg">{t.content}</Stack>
          </Tabs.Panel>
        ))}
      </Tabs>
    </Page>
  );
}
