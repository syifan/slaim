import { Button, CloseButton, Group, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { api, withQuery } from "../api/client.ts";
import { useAction, useApiQuery, usePagedQuery } from "../api/hooks.ts";
import type { AgentRequest, AgentRun, AgentStatus, Job, User, Wakeup } from "../api/types.ts";
import { Failing, requestPath, runPath, RunState, WokenBy } from "../components/agent.tsx";
import { Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { AwaitsReply } from "../components/Conversation.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { Pager, useLastPageAtMost } from "../components/marks.tsx";
import { Withdraw } from "../components/Withdraw.tsx";
import { count, when } from "../format.ts";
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

const RequestText = ({ request: r }: { request: AgentRequest }) => <><Link href={requestPath(r.id)}>#{r.id}</Link> {r.text}{r.awaitingReply && <> <AwaitsReply /></>}</>;

/** The reader's jobs and requests whose conversation ends with a question of the agent; nothing if there are none. */
function WaitingForYou({ me }: { me: User }) {
  const asked = { user: me.login, awaitingReply: true, limit: 1000 };
  const requests = useApiQuery<AgentRequest[]>(withQuery(REQUESTS, asked));
  const jobs = useApiQuery<Job[]>(withQuery("/api/jobs", asked));
  const items = [
    ...(requests.data ?? []).map((r) => ({ href: requestPath(r.id), name: `Request #${r.id}`, text: r.text })),
    ...(jobs.data ?? []).map((j) => ({ href: `/jobs/${j.id}`, name: `Job #${j.id}`, text: j.intent || j.name })),
  ];
  const broken = requests.error ? requests : jobs.error ? jobs : null;
  if (items.length === 0 && !broken) return null;
  return (
    <Section title="Waiting for your reply" hint={items.length > 0 && "The agent has a question about these."}>
      <QueryError error={broken?.error ?? null} updatedAt={broken?.dataUpdatedAt} />
      <div className="rule-list">
        {items.map((i) => <div key={i.href}><Link href={i.href}>{i.name}</Link> <span className="muted">{i.text}</span></div>)}
      </div>
    </Section>
  );
}

/** The requests that stay in force. */
function Lasting({ me }: { me: User }) {
  const lasting = useApiQuery<AgentRequest[]>(`${REQUESTS}?status=lasting&limit=1000`);
  return (
    <Section title="Requests in force" hint="The agent keeps to these in every run until they end.">
      <DataTable
        rows={lasting.data}
        error={lasting.error} updatedAt={lasting.dataUpdatedAt}
        rowKey={(r) => r.id}
        empty="None."
        columns={[
          { header: "Request", title: true, cell: (r) => <RequestText request={r} /> },
          { header: "User", cell: (r) => r.user },
          { header: "Agent's answer", cell: (r) => r.resolution },
          { header: "Since", nowrap: true, cell: (r) => when(r.resolvedAt) },
          { header: "Ends", nowrap: true, cell: (r) => (r.endsAt === null ? "when withdrawn" : when(r.endsAt)) },
          { header: "", nowrap: true, cell: (r) => <Withdraw request={r} me={me} /> },
        ]}
      />
    </Section>
  );
}

/** When the agent will be woken by its own wish. */
function Wakeups() {
  const wakeups = useApiQuery<Wakeup[]>("/api/agent/wakeups");
  return (
    <Section title="Wake-ups" hint="When the agent will look again by itself, e.g. because a rule begins or ends to apply.">
      <DataTable
        rows={wakeups.data}
        error={wakeups.error} updatedAt={wakeups.dataUpdatedAt}
        rowKey={(w) => w.id}
        empty="None."
        columns={[
          { header: "Time", title: true, nowrap: true, cell: (w) => when(w.at) },
          { header: "What for", cell: (w) => w.note },
          { header: "Reason", cell: (w) => w.reason },
          { header: "", nowrap: true, cell: (w) => <Link href={runPath(w.runId)}>Run #{w.runId}</Link> },
        ]}
      />
    </Section>
  );
}

/** `agentEnabled`: what `/api/info` said when it was last read, for the time until the agent's own status is known. */
export function Agent({ me, agentEnabled }: { me: User; agentEnabled: boolean }) {
  const status = useApiQuery<AgentStatus>("/api/agent/status");
  const { enabled, failing } = status.data ?? { enabled: agentEnabled, failing: null };
  const requests = useApiQuery<AgentRequest[]>(`${REQUESTS}?limit=50`);
  const [text, setText] = useState("");
  const [, goTo] = useLocation();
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
            The agent reads the admins' policies and notes on machines, requests, the intents of jobs and what is said about them later, and decides which jobs may start, when and on which machines. Every new job waits for it. The scheduler then places the tasks.
          </Text>
        </>
      ) : (
        <Notice tone="warning" title="The policy agent is off">
          The main provider has no API key; an admin can set one in the Admin console. Jobs start without it, what it had held or limited runs too, and requests stay open until it is on.
        </Notice>
      )}

      <WaitingForYou me={me} />

      <Section title="Ask the agent" hint="Say what you need in plain language. What is about one job you can also write on the job's page.">
        <form onSubmit={(e) => (e.preventDefault(), submit.mutate(text.trim(), { onSuccess: (r) => goTo(requestPath(r.id)) }))}>
          <Stack gap="xs" align="flex-start">
            <Textarea
              w="100%"
              aria-label="Request"
              placeholder="e.g. Do not run my jobs on marin-5 between 8 am and 10 pm"
              autosize
              minRows={2}
              maxLength={4000}
              value={text}
              readOnly={submit.isPending}
              onChange={(e) => setText(e.currentTarget.value)}
            />
            <Button type="submit" disabled={!text.trim()} loading={submit.isPending}>Submit request</Button>
          </Stack>
        </form>
      </Section>

      <Lasting me={me} />
      <Wakeups />

      <Section title="Requests">
        <DataTable
          rows={requests.data}
          error={requests.error} updatedAt={requests.dataUpdatedAt}
          rowKey={(r) => r.id}
          empty="No requests yet."
          columns={[
            { header: "Request", title: true, cell: (r) => <RequestText request={r} /> },
            { header: "User", cell: (r) => r.user },
            { header: "Status", cell: (r) => <StateChip state={r.status} /> },
            { header: "Agent's answer", cell: (r) => [r.resolution, r.endReason && `Over: ${r.endReason}`].filter(Boolean).join(" ") },
            { header: "Submitted", nowrap: true, cell: (r) => when(r.createdAt) },
            { header: "", nowrap: true, cell: (r) => <Link href={`/agent?request=${r.id}`} aria-label={`Runs about request #${r.id}`}>Runs</Link> },
            { header: "", nowrap: true, cell: (r) => r.status === "open" && <Withdraw request={r} me={me} /> },
          ]}
        />
      </Section>

      <Runs />
    </Page>
  );
}
