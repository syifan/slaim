import { Button, Group, NativeSelect, PasswordInput, SimpleGrid, Stack, Tabs, Text, Textarea, TextInput } from "@mantine/core";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { AuditEntry, Policy, ProviderSettings, SchedulerParams, Settings, User } from "../api/types.ts";
import { Notice, NumberField, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { confirmDestructive } from "../components/confirm.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { when } from "../format.ts";

const POLICIES = "/api/admin/policies";
const USERS = "/api/admin/users";
const PARAMS = "/api/params";
const SETTINGS = "/api/admin/settings";
const AUDIT = "/api/admin/audit";
/** A changed setting shows in the audit log; the agent's also in whether the site says the agent is on. */
const SETTINGS_CHANGED = [SETTINGS, AUDIT, "/api/info"];

const useSettings = () => useApiQuery<Settings>(SETTINGS, { poll: POLL.slow });

/** Saves fields of one section of the settings; null unsets a field. */
const useSaveSettings = (section: keyof Settings, success: string) =>
  useAction({
    run: (changes: Record<string, unknown>) => api<Settings>("PUT", `${SETTINGS}/${section}`, changes),
    success,
    invalidates: SETTINGS_CHANGED,
  });

function Policies() {
  const policies = useApiQuery<Policy[]>(POLICIES, { poll: POLL.slow });
  const [text, setText] = useState("");
  const add = useAction({ run: (policy: string) => api("POST", POLICIES, { text: policy }), success: "Policy added", invalidates: [POLICIES] });
  const remove = useAction({ run: (policy: Policy) => api("DELETE", `${POLICIES}/${policy.id}`), success: "Policy deleted", invalidates: [POLICIES] });

  return (
    <Section title="Policies" hint="Scheduling policy in plain language. The policy agent applies it by setting priorities, reservations, quotas and slow-start parameters.">
      <DataTable
        rows={policies.data}
        error={policies.error} updatedAt={policies.dataUpdatedAt}
        rowKey={(p) => p.id}
        empty="No policies."
        columns={[
          { header: "Policy", title: true, cell: (p) => <span style={{ whiteSpace: "pre-wrap" }}>{p.text}</span> },
          { header: "By", cell: (p) => p.author },
          { header: "Added", nowrap: true, cell: (p) => when(p.createdAt) },
          {
            header: "",
            cell: (p) => (
              <Button
                variant="default"
                size="sm"
                onClick={() =>
                  confirmDestructive({ title: "Delete policy", message: `The agent stops applying: "${p.text}"`, confirmLabel: "Delete", onConfirm: () => remove.mutate(p) })
                }
              >
                Delete
              </Button>
            ),
          },
        ]}
      />
      <form onSubmit={(e) => (e.preventDefault(), add.mutate(text.trim(), { onSuccess: () => setText("") }))}>
        <Stack gap="xs" align="flex-start">
          <Textarea
            w="100%"
            aria-label="New policy"
            placeholder="e.g. alice has higher priority this week"
            autosize
            minRows={2}
            maxLength={4000}
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
          />
          <Button type="submit" disabled={!text.trim()} loading={add.isPending}>Add policy</Button>
        </Stack>
      </form>
    </Section>
  );
}

function Users() {
  const users = useApiQuery<User[]>(USERS, { poll: POLL.slow });
  const [login, setLogin] = useState("");
  // Without a role, an existing user keeps theirs.
  const put = useAction({
    run: ({ user, ...change }: { user: string; isAdmin?: boolean; quotaCores?: number | null; done: string }) => api<User>("PUT", `${USERS}/${user}`, { isAdmin: change.isAdmin, quotaCores: change.quotaCores }),
    success: (_, { done }) => done,
    // A change of one's own role also changes what the site shows, which follows /api/me.
    invalidates: [USERS, "/api/me"],
  });
  const remove = useAction({ run: (user: User) => api("DELETE", `${USERS}/${user.login}`), success: (_, user) => `${user.login} removed`, invalidates: [USERS] });

  return (
    <Section title="Users" hint="GitHub users who may log in. A core quota limits how many cores a user's running tasks hold.">
      <DataTable
        rows={users.data}
        error={users.error} updatedAt={users.dataUpdatedAt}
        rowKey={(u) => u.login}
        empty="No users."
        columns={[
          { header: "GitHub user", title: true, cell: (u) => u.login },
          { header: "Role", cell: (u) => (u.isAdmin ? "Admin" : "User") },
          {
            header: "Core quota",
            cell: (u) => (
              <NumberField
                label={`Core quota of ${u.login}`}
                placeholder="none"
                value={u.quotaCores}
                onCommit={(quotaCores) => put.mutate({ user: u.login, quotaCores, done: `Quota of ${u.login} set to ${quotaCores} cores` })}
                onClear={() => put.mutate({ user: u.login, quotaCores: null, done: `Quota of ${u.login} removed` })}
              />
            ),
          },
          {
            header: "",
            cell: (u) => (
              <Group gap={6} wrap="nowrap">
                <Button variant="default" size="sm" onClick={() => put.mutate({ user: u.login, isAdmin: !u.isAdmin, done: `${u.login} is now ${u.isAdmin ? "a user" : "an admin"}` })}>
                  {u.isAdmin ? "Make user" : "Make admin"}
                </Button>
                <Button
                  variant="default"
                  size="sm"
                  onClick={() =>
                    confirmDestructive({
                      title: `Remove ${u.login}?`,
                      message: "The user can no longer log in, and their tokens stop working.",
                      confirmLabel: "Remove",
                      onConfirm: () => remove.mutate(u),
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
      <form onSubmit={(e) => (e.preventDefault(), put.mutate({ user: login.trim(), done: `${login.trim()} added` }, { onSuccess: () => setLogin("") }))}>
        <Group gap="xs" align="flex-end">
          <TextInput label="GitHub username" value={login} onChange={(e) => setLogin(e.currentTarget.value)} autoCapitalize="none" />
          <Button type="submit" disabled={!login.trim()}>Add user</Button>
        </Group>
      </form>
    </Section>
  );
}

const PARAM_LABELS: Record<keyof SchedulerParams, string> = {
  slowStartTasks: "Slow start: tasks of a new program that run before its memory use is known",
  slowStartProbeSeconds: "Slow start: seconds a task must run before its memory use counts as known",
  memoryMargin: "Memory margin: observed peaks are booked with this factor on top",
  maxLoadFactor: "A machine is full when its measured load exceeds cores × this factor, plus the tolerance",
  loadToleranceCores: "Load tolerance: measured load, in cores, a machine may carry beyond that limit",
};

function Params() {
  const params = useApiQuery<SchedulerParams>(PARAMS, { poll: POLL.slow });
  const set = useAction({
    run: (change: Partial<SchedulerParams>) => api<SchedulerParams>("PUT", "/api/admin/params", change),
    success: "Parameter saved",
    invalidates: [PARAMS, AUDIT],
  });
  return (
    <Section title="Scheduler parameters" hint="The policy agent may tune these too. An edit is saved when you leave the field.">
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

const DEFAULT_OPENAI_MODEL = "gpt-6.2-sol";

/** What the two provider forms say differently. */
const PROVIDERS = {
  agent: {
    label: "Model",
    on: "The agent is on.",
    off: "The agent is off: it has no API key. Requests stay open until it has one.",
    removed: "API key removed: the policy agent starts no more runs",
    removing: "The policy agent starts no more runs: requests, intents and policies get no answer until a key is set again. A run in progress is stopped. The agent's holds and machine limits stop applying at once, and jobs that wait because of them, or for the agent, may start. Putting the key back does not undo that.",
  },
  agentBackup: {
    label: "Backup model",
    on: "The backup is set up.",
    off: "There is no backup: it has no API key.",
    removed: "API key removed: the policy agent has no backup",
    removing: "When the main provider fails, the policy agent has no other to turn to.",
  },
} as const;

function ProviderForm({ section, settings }: { section: keyof typeof PROVIDERS; settings: ProviderSettings & { maxSteps?: number } }) {
  const says = PROVIDERS[section];
  const [form, setForm] = useState({ provider: settings.provider, model: settings.model ?? "", baseURL: settings.baseURL ?? "", maxSteps: String(settings.maxSteps ?? ""), apiKey: "" });
  const save = useSaveSettings(section, section === "agent" ? "Policy agent settings saved" : "Backup settings saved");
  const removeKey = useSaveSettings(section, says.removed);
  // Not an action with a notification: the answer stays on the page, next to the settings it is about.
  const test = useMutation({ mutationFn: () => api<{ ok: boolean; error?: string }>("POST", `${SETTINGS}/${section}/test`) });
  const set = (change: Partial<typeof form>) => setForm((current) => ({ ...current, ...change }));
  const submit = () =>
    save.mutate(
      {
        provider: form.provider,
        model: form.model.trim() || null,
        baseURL: form.baseURL.trim() || null,
        ...(settings.maxSteps === undefined ? {} : { maxSteps: Number(form.maxSteps) }),
        // An empty field keeps the stored key.
        ...(form.apiKey ? { apiKey: form.apiKey } : {}),
      },
      // The key has been handed over: it does not stay on the page, and a later save does not send it again.
      { onSuccess: () => set({ apiKey: "" }) },
    );

  return (
    <form aria-label={says.label} onSubmit={(e) => (e.preventDefault(), submit())}>
      <Stack gap="sm" align="flex-start">
        <Group gap="xs">
          <StateChip state={settings.apiKeySet ? "enabled" : "disabled"} />
          <Text size="sm">{settings.apiKeySet ? `${says.on} API key: ${settings.apiKeyHint}` : says.off}</Text>
        </Group>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm" w="100%">
          <NativeSelect
            label="Provider"
            data={[{ value: "openai", label: "OpenAI" }, { value: "anthropic", label: "Anthropic" }]}
            value={form.provider}
            onChange={(e) => set({ provider: e.currentTarget.value as ProviderSettings["provider"] })}
          />
          <TextInput
            label="Model"
            placeholder={form.provider === "openai" ? DEFAULT_OPENAI_MODEL : "required"}
            value={form.model}
            autoCapitalize="none"
            onChange={(e) => set({ model: e.currentTarget.value })}
          />
          <TextInput
            label="Base URL"
            description="Only for another server that speaks the provider's API."
            placeholder="the provider's own"
            value={form.baseURL}
            autoCapitalize="none"
            onChange={(e) => set({ baseURL: e.currentTarget.value })}
          />
          {settings.maxSteps !== undefined && <TextInput label="Maximum steps per run" description="Upper bound on model calls in one agent run." type="number" min={1} step={1} value={form.maxSteps} onChange={(e) => set({ maxSteps: e.currentTarget.value })} />}
          <PasswordInput
            label="API key"
            description="Write-only: it is stored on the head and never shown again."
            placeholder={settings.apiKeySet ? "leave empty to keep the current key" : "not set"}
            value={form.apiKey}
            autoComplete="off"
            onChange={(e) => set({ apiKey: e.currentTarget.value })}
          />
        </SimpleGrid>
        <Group gap="xs">
          <Button type="submit" loading={save.isPending}>Save</Button>
          <Button variant="default" loading={test.isPending} onClick={() => test.mutate()}>Test connection</Button>
          {settings.apiKeySet && (
            <Button
              variant="default"
              onClick={() =>
                confirmDestructive({
                  title: "Remove the API key?",
                  message: says.removing,
                  confirmLabel: "Remove key",
                  onConfirm: () => removeKey.mutate({ apiKey: null }),
                })
              }
            >
              Remove key
            </Button>
          )}
        </Group>
        <Text size="xs" c="dimmed">Test connection makes one small call to the model with the saved settings.</Text>
        {test.data && (test.data.ok ? <Notice tone="good" title="The model answered" /> : <Notice tone="bad" title="The test failed">{test.data.error}</Notice>)}
        {test.error && <Notice tone="bad" title="The test failed">{test.error.message}</Notice>}
      </Stack>
    </form>
  );
}

function Agent() {
  const settings = useSettings();
  // Each form starts over from what the server holds whenever that changes, e.g. after a save.
  const form = (section: keyof typeof PROVIDERS) =>
    settings.data && <ProviderForm key={JSON.stringify(settings.data[section])} section={section} settings={settings.data[section]} />;
  return (
    <>
      <Section title={PROVIDERS.agent.label} hint="The model behind the policy agent. A change applies from the agent's next run, also setting or removing the API key, which turns the agent on or off. A run in progress finishes with the settings it started with, but turning the agent off stops it.">
        <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
        {form("agent")}
      </Section>
      <Section title={PROVIDERS.agentBackup.label} hint="Optional: another provider, or another key. A run that fails is tried again; after three failed attempts with the model above the agent tries this one three times, then starts over.">
        {form("agentBackup")}
      </Section>
    </>
  );
}

const MONITOR_LABELS: Record<keyof Settings["monitor"], string> = {
  pollIntervalSeconds: "Seconds between polls of the workers (one SSH round trip per worker)",
  unreachableAfterPolls: "Failed polls in a row before a worker counts as unreachable and its tasks are requeued",
  reprobeMinutes: "Minutes between probes of a machine in the error state",
  longWaitMinutes: "Minutes a job may wait without starting a task before the policy agent is told",
};

function Monitor() {
  const settings = useSettings();
  const save = useSaveSettings("monitor", "Setting saved");
  return (
    <Section title="Monitor" hint="How the head watches the workers. An edit is saved when you leave the field and applies at once.">
      <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
      {settings.data &&
        (Object.keys(MONITOR_LABELS) as (keyof Settings["monitor"])[]).map((key) => (
          <Group key={key} gap="sm" wrap="nowrap" align="center">
            <NumberField label={MONITOR_LABELS[key]} value={settings.data.monitor[key]} onCommit={(value) => save.mutate({ [key]: value })} />
            <Text size="sm">{MONITOR_LABELS[key]}</Text>
          </Group>
        ))}
    </Section>
  );
}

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
          <TextInput label="Work directory" description="Where slaim keeps its files on a worker, relative to the account's home." value={form.workDir} autoCapitalize="none" onChange={(e) => set({ workDir: e.currentTarget.value })} />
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
      hint="The SSH user and work directory are what a newly added machine gets; change an existing machine on the Machines page. Extra arguments apply to connections opened from now on."
    >
      <QueryError error={settings.error} updatedAt={settings.dataUpdatedAt} />
      {settings.data && <SshForm key={JSON.stringify(settings.data.ssh)} ssh={settings.data.ssh} />}
    </Section>
  );
}

function AuditLog() {
  const entries = useApiQuery<AuditEntry[]>(AUDIT, { poll: POLL.slow });
  return (
    <Section title="Audit log" hint="Changes admins made to the scheduler parameters, to the policy agent's model settings, to the monitor and SSH defaults, and to a machine's SSH settings and note, newest first. Changes of users and policies are not recorded here.">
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
  { value: "scheduler", label: "Scheduler", content: <Params /> },
  { value: "agent", label: "Policy agent", content: <><Policies /><Agent /></> },
  { value: "monitor", label: "Monitor", content: <Monitor /> },
  { value: "ssh", label: "SSH defaults", content: <SshDefaults /> },
  { value: "audit", label: "Audit log", content: <AuditLog /> },
];

/** The admin console. Only the open tab is mounted, so only it asks the server. */
export const Admin = () => (
  <Page title="Admin">
    <Tabs defaultValue="users" keepMounted={false}>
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
