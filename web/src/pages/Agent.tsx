import { Button, CloseButton, Group, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import { Link } from "wouter";
import { api, withQuery } from "../api/client.ts";
import { useAction, useApiQuery, usePagedQuery } from "../api/hooks.ts";
import type { AgentRequest, AgentRun, AgentStatus } from "../api/types.ts";
import { runPath, RunState, WokenBy } from "../components/agent.tsx";
import { Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { Pager, useLastPageAtMost } from "../components/marks.tsx";
import { clock, count, when } from "../format.ts";
import { pageOf, useQueryParams } from "../useQueryParams.ts";

const RUNS = "/api/agent/runs";
const REQUESTS = "/api/requests";

const PAGE_SIZE = 20;

/** The agent's runs, newest first; those about one job or request if the address says so (`?job=7`). */
function Runs() {
  const [params, set] = useQueryParams();
  const job = params.get("job") ?? "";
  const request = params.get("request") ?? "";
  const page = pageOf(params, PAGE_SIZE);
  const runs = usePagedQuery<AgentRun>(withQuery(RUNS, { job, request, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE || undefined }));
  const goTo = (p: number) => set({ page: p > 1 ? String(p) : null });
  useLastPageAtMost(page, PAGE_SIZE, runs, goTo);
  return (
    <Section title="Runs" hint="Every attempt of the agent. Open one to see what it was given, each of its steps, and what it changed.">
      {(job || request) && (
        <Group gap={6} className="sub">
          <span>About {[job && `job #${job}`, request && `request #${request}`].filter(Boolean).join(" and ")}</span>
          <CloseButton size="sm" aria-label="Show all runs" onClick={() => set({ job: null, request: null })} />
        </Group>
      )}
      <DataTable
        rows={runs.data?.items}
        error={runs.error} updatedAt={runs.dataUpdatedAt}
        rowKey={(r) => r.id}
        empty={job || request ? "No run was about it." : "The agent has not run yet."}
        columns={[
          { header: "Run", title: true, nowrap: true, cell: (r) => <Link href={runPath(r.id)}>Run #{r.id}</Link> },
          { header: "Woken by", cell: (r) => <WokenBy events={r.events} /> },
          { header: "State", nowrap: true, cell: (r) => <RunState run={r} /> },
          { header: "Outcome", cell: (r) => <span className="clamp">{r.error ?? r.summary}</span> },
          { header: "Changes", align: "right", cell: (r) => count(r.changes.length) },
          { header: "Started", nowrap: true, cell: (r) => when(r.startedAt) },
        ]}
        footer={runs.data && <Pager page={page} pageSize={PAGE_SIZE} total={runs.data.total} loading={runs.isPlaceholderData} onChange={goTo} />}
      />
    </Section>
  );
}

/** Says that the agent's attempts fail, since when, and what happens next. */
function Failing({ failing }: { failing: NonNullable<AgentStatus["failing"]> }) {
  return (
    <Notice tone="bad" title={`The policy agent has been failing since ${when(failing.since)}`}>
      {failing.attempts === 1 ? "An attempt has" : `${count(failing.attempts)} attempts have`} failed, the latest with: {failing.error}
      <br />
      {failing.nextAttemptAt ? `It tries again at ${clock(failing.nextAttemptAt)}.` : "It is trying again now."} Nothing is lost: what it was asked waits until an attempt succeeds.
    </Notice>
  );
}

/** `agentEnabled`: what `/api/info` said when it was last read, for the time until the agent's own status is known. */
export function Agent({ agentEnabled }: { agentEnabled: boolean }) {
  const status = useApiQuery<AgentStatus>("/api/agent/status");
  const { enabled, failing } = status.data ?? { enabled: agentEnabled, failing: null };
  const requests = useApiQuery<AgentRequest[]>(`${REQUESTS}?limit=50`);
  const [text, setText] = useState("");
  const submit = useAction({
    run: (request: string) => api<AgentRequest>("POST", REQUESTS, { text: request }),
    success: "Request submitted",
    invalidates: [REQUESTS],
  });

  return (
    <Page title="Policy agent" actions={<StateChip state={enabled ? "enabled" : "disabled"} />}>
      <QueryError error={status.error} updatedAt={status.dataUpdatedAt} />
      {enabled ? (
        <>
          {failing && <Failing failing={failing} />}
          <Text size="sm" c="dimmed">
            The agent turns requests and the admins' policies into scheduler settings: priorities, reservations and quotas. It never places tasks itself.
          </Text>
        </>
      ) : (
        <Notice tone="warning" title="The policy agent is off">
          The main provider has no API key; an admin can set one in the Admin console. Requests stay open until an agent runs.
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
            { header: "", nowrap: true, cell: (r) => <Link href={`/agent?request=${r.id}`} aria-label={`Runs about request #${r.id}`}>Runs</Link> },
          ]}
        />
      </Section>

      <Runs />
    </Page>
  );
}
