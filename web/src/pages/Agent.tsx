import { Button, Card, Group, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import { api } from "../api/client.ts";
import { useAction, useApiQuery } from "../api/hooks.ts";
import type { AgentChange, AgentRequest, AgentRun } from "../api/types.ts";
import { Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { when } from "../format.ts";

const REQUESTS = "/api/requests";

/** The kinds of the events that woke the agent, e.g. "request_submitted". */
const eventTypes = (events: unknown[]): string =>
  events.map((e) => (e && typeof e === "object" && "type" in e ? String(e.type).replaceAll("_", " ") : "event")).join(", ");

function Run({ run }: { run: AgentRun }) {
  return (
    <Card withBorder padding="md">
      <Stack gap="xs">
        <Group justify="space-between" gap="xs">
          <Text fw={600}>Run #{run.id}</Text>
          <Group gap="xs">
            {!run.finishedAt && <StateChip state="running" />}
            {run.error && <StateChip state="failed" />}
            <Text size="sm" c="dimmed">{when(run.startedAt)}</Text>
          </Group>
        </Group>
        <Text size="sm" c="dimmed">Woken by: {eventTypes(run.events) || "nothing recorded"}</Text>
        {run.error && <Notice tone="bad" title="The run failed">{run.error}</Notice>}
        {run.summary && <Text size="sm" style={{ whiteSpace: "pre-wrap" }}>{run.summary}</Text>}
        {run.changes.length > 0 && (
          <DataTable<AgentChange>
            rows={run.changes}
            rowKey={(c) => c.id}
            empty=""
            columns={[
              { header: "Change", title: true, cell: (c) => c.action.replaceAll("_", " ") },
              { header: "Details", cell: (c) => <span className="mono">{JSON.stringify(c.detail)}</span> },
              { header: "Reason", cell: (c) => c.reason },
            ]}
          />
        )}
      </Stack>
    </Card>
  );
}

export function Agent({ agentEnabled }: { agentEnabled: boolean }) {
  const runs = useApiQuery<AgentRun[]>("/api/agent/runs");
  const requests = useApiQuery<AgentRequest[]>(`${REQUESTS}?limit=50`);
  const [text, setText] = useState("");
  const submit = useAction({
    run: (request: string) => api<AgentRequest>("POST", REQUESTS, { text: request }),
    success: "Request submitted",
    invalidates: [REQUESTS],
  });

  return (
    <Page title="Policy agent" actions={<StateChip state={agentEnabled ? "enabled" : "disabled"} />}>
      {agentEnabled ? (
        <Text size="sm" c="dimmed">
          The agent turns requests and the admins' policies into scheduler settings: priorities, reservations and quotas. It never places tasks itself.
        </Text>
      ) : (
        <Notice tone="warning" title="The policy agent is off">
          No model API key is configured on the head. Requests stay open until an agent runs.
        </Notice>
      )}

      <Section title="Ask the agent" hint="Say what you need in plain language.">
        <form onSubmit={(e) => (e.preventDefault(), submit.mutate(text.trim(), { onSuccess: () => setText("") }))}>
          <Stack gap="xs" align="flex-start">
            <Textarea
              w="100%"
              aria-label="Request"
              placeholder="e.g. I need marin-3 to myself for two days"
              autosize
              minRows={2}
              maxLength={4000}
              value={text}
              onChange={(e) => setText(e.currentTarget.value)}
            />
            <Button type="submit" disabled={!text.trim()} loading={submit.isPending}>Submit request</Button>
          </Stack>
        </form>
      </Section>

      <Section title="Requests">
        <DataTable
          rows={requests.data}
          error={requests.error} updatedAt={requests.dataUpdatedAt}
          rowKey={(r) => r.id}
          empty="No requests yet."
          columns={[
            { header: "Request", title: true, cell: (r) => <>#{r.id} {r.text}</> },
            { header: "User", cell: (r) => r.user },
            { header: "Status", cell: (r) => <StateChip state={r.status} /> },
            { header: "Agent's answer", cell: (r) => r.resolution },
            { header: "Submitted", nowrap: true, cell: (r) => when(r.createdAt) },
          ]}
        />
      </Section>

      <Section title="Runs" hint="What the agent did, and why.">
        <QueryError error={runs.error} updatedAt={runs.dataUpdatedAt} />
        {runs.data?.length === 0 && <Text size="sm" c="dimmed">The agent has not run yet.</Text>}
        {runs.data?.map((run) => <Run key={run.id} run={run} />)}
      </Section>
    </Page>
  );
}
