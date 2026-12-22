import { Button, CloseButton, Group, Stack, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { api, withQuery } from "../api/client.ts";
import { useAction, useApiQuery, usePagedQuery } from "../api/hooks.ts";
import type { AgentRun, AgentStatus, Session, User, Wakeup } from "../api/types.ts";
import { Failing, runPath, RunState, sessionPath, WokenBy } from "../components/agent.tsx";
import { Notice, Page, QueryError, Section, StateChip } from "../components/bits.tsx";
import { AwaitsReply } from "../components/Conversation.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { Pager, useLastPageAtMost } from "../components/marks.tsx";
import { Withdraw } from "../components/Withdraw.tsx";
import { count, jobTitle, when } from "../format.ts";
import { pageOf, useQueryParams } from "../useQueryParams.ts";

const RUNS = "/api/agent/runs";
const SESSIONS = "/api/sessions";

const PAGE_SIZE = 20;

/** The agent's runs, newest first; those about one job or session if the address says so (`?job=7`). */
function Runs() {
  const [params, set] = useQueryParams();
  const job = params.get("job") ?? "";
  const session = params.get("session") ?? "";
  const page = pageOf(params, PAGE_SIZE);
  const runs = usePagedQuery<AgentRun>(withQuery(RUNS, { job, session, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE || undefined }));
  const goTo = (p: number) => set({ page: p > 1 ? String(p) : null });
  useLastPageAtMost(page, PAGE_SIZE, runs, goTo);
  return (
    <Section title="Runs" hint="Every attempt of the agent. Open one to see what it was given, each of its steps, and what it changed.">
      {(job || session) && (
        <Group gap={6} className="sub">
          <span>About {[job && `job #${job}`, session && `session #${session}`].filter(Boolean).join(" and ")}</span>
          <CloseButton size="sm" aria-label="Show all runs" onClick={() => set({ job: null, session: null })} />
        </Group>
      )}
      <DataTable
        rows={runs.data?.items}
        error={runs.error} updatedAt={runs.dataUpdatedAt}
        rowKey={(r) => r.id}
        empty={job || session ? "No run was about it." : "The agent has not run yet."}
        columns={[
          { header: "Run", title: true, nowrap: true, cell: (r) => <Link href={runPath(r.id)}>Run #{r.id}</Link> },
          { header: "Woken by", cell: (r) => <WokenBy events={r.events} /> },
          { header: "State", nowrap: true, cell: (r) => <RunState run={r} /> },
          { header: "Outcome", cell: (r) => (r.error ?? r.summary) && <span className="clamp">{r.error ?? r.summary}</span> },
          { header: "Changes", align: "right", cell: (r) => count(r.changes.length) },
          { header: "Started", nowrap: true, cell: (r) => when(r.startedAt) },
        ]}
        footer={runs.data && <Pager page={page} pageSize={PAGE_SIZE} total={runs.data.total} loading={runs.isPlaceholderData} onChange={goTo} />}
      />
    </Section>
  );
}

/** Where a session is shown: a job's on the job's page. */
const sessionHref = (s: Session) => (s.jobId === null ? sessionPath(s.id) : `/jobs/${s.jobId}`);

/** What it is about: a job's, the job; a standalone one, what it was started with. */
const about = (s: Session) => (s.jobName === null ? s.text : jobTitle(s.jobName, s.text));

const SessionText = ({ session: s }: { session: Session }) => (
  <><Link href={sessionHref(s)}>{s.jobId === null ? `#${s.id}` : `Job #${s.jobId}`}</Link> {about(s)}{s.awaitingReply && <> <AwaitsReply /></>}</>
);
/** The agent's runs about a session: of a job's, those about the job. */
const runsHref = (s: Session) => (s.jobId === null ? `/agent?session=${s.id}` : `/agent?job=${s.jobId}`);

/** The reader's sessions that end with a question of the agent, jobs' ones too; nothing if there are none. */
function WaitingForYou({ me }: { me: User }) {
  const asked = useApiQuery<Session[]>(withQuery(SESSIONS, { user: me.login, awaitingReply: true, limit: 1000 }));
  const items = (asked.data ?? []).map((s) => ({ href: sessionHref(s), name: s.jobId === null ? `Session #${s.id}` : `Job #${s.jobId}`, text: about(s) }));
  if (items.length === 0 && !asked.error) return null;
  return (
    <Section title="Waiting for your reply" hint={items.length > 0 && "The agent has a question in these."}>
      <QueryError error={asked.error} updatedAt={asked.dataUpdatedAt} />
      <div className="rule-list">
        {items.map((i) => <div key={i.href}><Link href={i.href}>{i.name}</Link> <span className="muted">{i.text}</span></div>)}
      </div>
    </Section>
  );
}

/** What the admins say about the whole cluster; nothing if they say nothing. */
function GlobalNote() {
  const note = useApiQuery<{ note: string }>("/api/note");
  if (!note.data?.note && !note.error) return null;
  return (
    <Section title="Global note" hint="The admins' word about the whole cluster. The agent keeps to it in every run.">
      <QueryError error={note.error} updatedAt={note.dataUpdatedAt} />
      {note.data?.note && <div className="message">{note.data.note}</div>}
    </Section>
  );
}

/** The standalone sessions that stay in force. */
function Lasting({ me }: { me: User }) {
  const lasting = useApiQuery<Session[]>(`${SESSIONS}?kind=standalone&status=lasting&limit=1000`);
  return (
    <Section title="In force" hint="The agent keeps to these in every run until they end.">
      <DataTable
        rows={lasting.data}
        error={lasting.error} updatedAt={lasting.dataUpdatedAt}
        rowKey={(s) => s.id}
        empty="None."
        columns={[
          { header: "Session", title: true, cell: (s) => <SessionText session={s} /> },
          { header: "User", cell: (s) => s.user },
          { header: "Agent's answer", cell: (s) => s.resolution },
          { header: "Since", nowrap: true, cell: (s) => when(s.resolvedAt) },
          { header: "Ends", nowrap: true, cell: (s) => (s.endsAt === null ? "when withdrawn" : when(s.endsAt)) },
          { header: "", nowrap: true, cell: (s) => <Withdraw session={s} me={me} /> },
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
  const sessions = useApiQuery<Session[]>(`${SESSIONS}?limit=50`);
  const [text, setText] = useState("");
  const [, goTo] = useLocation();
  const start = useAction({
    run: (first: string) => api<Session>("POST", SESSIONS, { text: first }),
    success: "Session started",
    invalidates: [SESSIONS],
  });

  return (
    <Page title="Policy agent" actions={<StateChip state={enabled ? "enabled" : "disabled"} />}>
      <QueryError error={status.error} updatedAt={status.dataUpdatedAt} />
      {enabled ? (
        <>
          {failing && <Failing failing={failing} />}
          <Text size="sm" c="dimmed">
            The agent reads the admins' global note and notes on machines, and what users say in sessions: each job has one, which its intent opens, and you can start others below. It puts tasks from the global queue in machines' queues, in the order they should start, and takes them back; every new task waits for it. On each machine the dispatcher then starts the tasks of its queue as they fit.
          </Text>
        </>
      ) : (
        <Notice tone="warning" title="The policy agent is off">
          It has no model; an admin can add one in the Admin console. Until then new tasks stay in the global queue, tasks already in machines' queues still start, and sessions wait for an answer.
        </Notice>
      )}

      <WaitingForYou me={me} />
      <GlobalNote />

      <Section title="Ask the agent" hint="Say what you need in plain language; that starts a session. What is about one job you can also write on the job's page.">
        <form onSubmit={(e) => (e.preventDefault(), start.mutate(text.trim(), { onSuccess: (s) => goTo(sessionPath(s.id)) }))}>
          <Stack gap="xs" align="flex-start">
            <Textarea
              w="100%"
              aria-label="What you need"
              placeholder="e.g. Do not run my jobs on marin-5 between 8 am and 10 pm"
              autosize
              minRows={2}
              maxLength={4000}
              value={text}
              readOnly={start.isPending}
              onChange={(e) => setText(e.currentTarget.value)}
            />
            <Button type="submit" disabled={!text.trim()} loading={start.isPending}>Start session</Button>
          </Stack>
        </form>
      </Section>

      <Lasting me={me} />
      <Wakeups />

      <Section title="Sessions" hint="The newest 50 conversations with the agent, of both kinds: each job's, shown on the job's page, and those users started to ask for something.">
        <DataTable
          rows={sessions.data}
          error={sessions.error} updatedAt={sessions.dataUpdatedAt}
          rowKey={(s) => s.id}
          empty="No sessions yet."
          columns={[
            { header: "Session", title: true, cell: (s) => <SessionText session={s} /> },
            { header: "User", cell: (s) => s.user },
            { header: "Status", cell: (s) => s.status && <StateChip state={s.status} /> },
            { header: "Agent's answer", cell: (s) => [s.resolution, s.endReason && `Over: ${s.endReason}`].filter(Boolean).join(" ") },
            { header: "Started", nowrap: true, cell: (s) => when(s.createdAt) },
            { header: "", nowrap: true, cell: (s) => <Link href={runsHref(s)} aria-label={s.jobId === null ? `Runs about session #${s.id}` : `Runs about job #${s.jobId}`}>Runs</Link> },
            { header: "", nowrap: true, cell: (s) => s.status === "open" && <Withdraw session={s} me={me} /> },
          ]}
        />
      </Section>

      <Runs />
    </Page>
  );
}
