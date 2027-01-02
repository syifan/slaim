/** Services from which slaim fetches work for the user. */
import { Button, Group, PasswordInput, SimpleGrid, Stack, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction, useApiQuery } from "../api/hooks.ts";
import type { TaskSource } from "../api/types.ts";
import { ago, count } from "../format.ts";
import { Notice, QueryError, Section, StateChip } from "./bits.tsx";
import { confirmDestructive } from "./confirm.tsx";

const SOURCES = "/api/sources";
/** Its runs are tasks of the user's. */
const CHANGED = [SOURCES, "/api/jobs", "/api/tasks"];

/** Adds a source, or changes the name and token of one. It closes once that is saved, and the token that was typed goes with it. */
function SourceForm({ saved, onClose }: { saved?: TaskSource; onClose: () => void }) {
  const [form, setForm] = useState({ name: saved?.name ?? "", url: saved?.url ?? "", token: "" });
  const save = useAction({
    run: () => {
      const { name, url, token } = form;
      return saved ? api<TaskSource>("PUT", `${SOURCES}/${saved.id}`, { name, token: token || undefined }) : api<TaskSource>("POST", SOURCES, { name, url, token });
    },
    success: (source) => (saved ? `“${source.name}” saved` : `Slaim now fetches work from “${source.name}”`),
    invalidates: CHANGED,
    onError: () => true, // shown below, next to what was not saved
  });
  return (
    <form aria-label={saved ? `Edit ${saved.name}` : "New task source"} onSubmit={(e) => (e.preventDefault(), save.mutate(undefined, { onSuccess: onClose }))}>
      <Stack gap="sm" align="flex-start">
        <SimpleGrid cols={{ base: 1, sm: saved ? 2 : 3 }} spacing="sm" w="100%">
          <TextInput label="Name" placeholder="e.g. nightly tests" value={form.name} maxLength={100} onChange={(e) => setForm({ ...form, name: e.currentTarget.value })} />
          {!saved && (
            <TextInput
              label="Base address" placeholder="https://example.com/slaim" value={form.url} inputMode="url" autoCapitalize="none" autoCorrect="off"
              onChange={(e) => setForm({ ...form, url: e.currentTarget.value })}
            />
          )}
          <PasswordInput
            label="Token" placeholder={saved ? "leave empty to keep the current one" : "what the service knows Slaim by"} value={form.token} autoComplete="off"
            onChange={(e) => setForm({ ...form, token: e.currentTarget.value })}
          />
        </SimpleGrid>
        {save.error && <Notice tone="bad" title={saved ? "Not saved" : "Not added"}>{save.error.message}</Notice>}
        <Group gap="xs">
          <Button type="submit" loading={save.isPending} disabled={!form.name.trim() || (!saved && !(form.url.trim() && form.token))}>{saved ? "Save" : "Add"}</Button>
          <Button variant="default" disabled={save.isPending} onClick={onClose}>Cancel</Button>
        </Group>
      </Stack>
    </form>
  );
}

function Source({ source }: { source: TaskSource }) {
  const { name, url, tokenHint, paused, contactAt, errors, runs } = source;
  const [editing, setEditing] = useState(false);
  const path = `${SOURCES}/${source.id}`;
  const check = useAction({
    run: () => api<TaskSource>("POST", `${path}/check`),
    // It is asked for its jobs, and how that went is kept with the renewals; what else had failed is not known to be mended before it is tried again, which slaim now does.
    success: ({ errors }) =>
      errors.renew ? `“${name}” does not work: see why below` : Object.keys(errors).length > 0 ? `“${name}” answers: Slaim now tries again what had failed` : `“${name}” answers as it should`,
    invalidates: CHANGED,
  });
  const pause = useAction({
    run: () => api<TaskSource>("PUT", path, { paused: !paused }),
    success: (now) => (now.paused ? `Nothing new is fetched from “${name}”` : `Slaim fetches work from “${name}” again`),
    invalidates: CHANGED,
  });
  const remove = useAction({ run: () => api("DELETE", path), success: `“${name}” removed`, invalidates: CHANGED });
  const failed = Object.entries(errors);
  return (
    <Stack gap="xs" align="flex-start">
      <div style={{ overflowWrap: "anywhere" }}>
        <Group gap="sm">
          <Text fw={600}>{name}</Text>
          <StateChip state={failed.length ? "error" : paused ? "draining" : "connected"} label={failed.length ? "does not work" : paused ? "paused" : "works"} />
        </Group>
        <Text size="sm" c="dimmed">{url}, with the token {tokenHint}</Text>
        <Text size="sm">
          {count(runs.waiting)} waiting, {count(runs.running)} running{runs.ended > 0 && `, ${count(runs.ended)} ended and not reported yet`}. <span className="muted">Last contact {contactAt === null ? "never" : ago(contactAt)}</span>
        </Text>
      </div>
      {failed.length > 0 && (
        <Notice tone="bad" title="The service did not answer as it should">
          {failed.map(([call, error]) => <div key={call} style={{ overflowWrap: "anywhere" }}><code>{call}</code>: {error}</div>)}
        </Notice>
      )}
      {editing ? (
        <SourceForm saved={source} onClose={() => setEditing(false)} />
      ) : (
        <Group gap="xs">
          <Button variant="default" size="sm" aria-label={`Check ${name} now`} loading={check.isPending} onClick={() => check.mutate()}>Check now</Button>
          <Button variant="default" size="sm" aria-label={`${paused ? "Resume" : "Pause"} ${name}`} loading={pause.isPending} onClick={() => pause.mutate()}>{paused ? "Resume" : "Pause"}</Button>
          <Button variant="default" size="sm" aria-label={`Edit ${name}`} onClick={() => setEditing(true)}>Edit</Button>
          <Button
            variant="default"
            size="sm"
            aria-label={`Remove ${name}`}
            loading={remove.isPending}
            onClick={() =>
              confirmDestructive({
                title: `Remove “${name}”?`,
                message: "What Slaim has from it and has not finished is cancelled, and what has ended and is not reported yet is never reported. The service is not told: Slaim does not talk to it again, so it finds out when it hears no more of those runs. If it is to get the results, pause it first, and remove it once no run waits, runs or is still to be reported.",
                confirmLabel: "Remove",
                onConfirm: () => remove.mutate(),
              })
            }
          >
            Remove
          </Button>
        </Group>
      )}
    </Stack>
  );
}

export function TaskSources() {
  const sources = useApiQuery<TaskSource[]>(SOURCES);
  const [adding, setAdding] = useState(false);
  return (
    <Section title="Task sources" hint="Services from which Slaim fetches work by itself, as much as its machines can use. What they give runs as your tasks.">
      <QueryError error={sources.error} updatedAt={sources.dataUpdatedAt} />
      {sources.data && sources.data.length > 0 && <div className="rule-list">{sources.data.map((s) => <Source key={s.id} source={s} />)}</div>}
      {adding ? (
        <>
          <Text size="sm">
            The service must answer six calls: <a href="/task-sources.md" target="_blank" rel="noreferrer">how to write one</a>. Whoever can put work into it runs programs as you, on every machine that you can use.
          </Text>
          <SourceForm onClose={() => setAdding(false)} />
        </>
      ) : (
        sources.data && <Button variant="default" style={{ alignSelf: "flex-start" }} onClick={() => setAdding(true)}>Add source</Button>
      )}
    </Section>
  );
}
