import { Button, Group, Stack, Text, Textarea, TextInput } from "@mantine/core";
import { useState } from "react";
import { api } from "../api/client.ts";
import { POLL, useAction, useApiQuery } from "../api/hooks.ts";
import type { Policy, SchedulerParams, User } from "../api/types.ts";
import { NumberField, Page, QueryError, Section } from "../components/bits.tsx";
import { confirmDestructive } from "../components/confirm.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { when } from "../format.ts";

const POLICIES = "/api/admin/policies";
const USERS = "/api/admin/users";
const PARAMS = "/api/params";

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
  slowStartTasks: "Slow start: tasks of a new command that run before its memory use is known",
  slowStartProbeSeconds: "Slow start: seconds a task must run before its memory use counts as known",
  memoryMargin: "Memory margin: scheduled memory = max(declared, observed peak × margin)",
  maxLoadFactor: "A machine is full when its measured load exceeds cores × this factor, plus the tolerance",
  loadToleranceCores: "Load tolerance: measured load, in cores, a machine may carry beyond that limit",
};

function Params() {
  const params = useApiQuery<SchedulerParams>(PARAMS, { poll: POLL.slow });
  const set = useAction({
    run: (change: Partial<SchedulerParams>) => api<SchedulerParams>("PUT", "/api/admin/params", change),
    success: "Parameter saved",
    invalidates: [PARAMS],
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

export const Admin = () => (
  <Page title="Admin">
    <Policies />
    <Users />
    <Params />
  </Page>
);
