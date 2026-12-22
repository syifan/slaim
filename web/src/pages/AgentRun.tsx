import { Anchor, Box, SimpleGrid, Stack, Text } from "@mantine/core";
import { useState, type ReactNode } from "react";
import { Link } from "wouter";
import { POLL, useApiQuery } from "../api/hooks.ts";
import type { AgentChange, AgentModel, AgentRunDetail, AgentStep, AgentToolCall, PolicyEvent } from "../api/types.ts";
import { EventName, PROVIDERS, RunState } from "../components/agent.tsx";
import { CopyBlock, Fact, Notice, Page, QueryError, Section } from "../components/bits.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { bytes, count, duration, when } from "../format.ts";

const pretty = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value, null, 2));
const words = (name: string): string => name.replaceAll("_", " ");
const tokens = (n: number | null): string => (n === null ? "not told" : count(n));

/** Text of any length: shown if it is short, else behind a button that says how long it is. */
function Long({ name, text, open: initially = text.length <= 400 }: { name: string; text: string; open?: boolean }) {
  const [open, setOpen] = useState(initially);
  return (
    <Box miw={0}>
      <Anchor component="button" type="button" fz="sm" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide" : "Show"} {name} ({bytes(new Blob([text]).size)})
      </Anchor>
      {open && <Box mt={4}><CopyBlock value={text} label={`Copy ${name}`} /></Box>}
    </Box>
  );
}

/** What an event tells beyond its name. */
const eventText = (e: PolicyEvent): ReactNode => (e.type === "session_started" ? e.text : e.type === "job_submitted" ? e.intent : e.type === "wakeup_due" ? e.note : null);

const ToolCall = ({ call }: { call: AgentToolCall }) => (
  <Stack gap={4} pl="sm" style={{ borderLeft: "2px solid var(--s-line)" }}>
    <Text size="sm" fw={600}>{words(call.tool)}</Text>
    <Long name="arguments" text={pretty(call.input)} />
    {call.error === undefined ? <Long name="result" text={pretty(call.output ?? null)} /> : <Notice tone="bad" title="The call failed">{call.error}</Notice>}
  </Stack>
);

const Step = ({ step }: { step: AgentStep }) => (
  <div>
    <Stack gap="xs">
      <Text size="sm"><b>Step {step.step}</b> <span className="muted">{when(step.at)}, {tokens(step.inputTokens)} tokens in, {tokens(step.outputTokens)} out</span></Text>
      {step.reasoning && <Long name="reasoning" text={step.reasoning} open={false} />}
      {step.text && <Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{step.text}</Text>}
      {step.toolCalls.map((call, i) => <ToolCall key={i} call={call} />)}
    </Stack>
  </div>
);

/** Everything on record about one run of the policy agent. */
export function AgentRunPage({ id }: { id: string }) {
  // A finished run does not change any more.
  const [finished, setFinished] = useState(false);
  const run = useApiQuery<AgentRunDetail>(`/api/agent/runs/${id}`, { poll: finished ? POLL.never : POLL.live });
  const r = run.data;
  if (r && r.finishedAt !== null && !finished) setFinished(true);

  return (
    <Page title={`Run #${id}`} small={<Link href="/agent">Policy agent</Link>} actions={r && <RunState run={r} />}>
      <QueryError error={run.error} updatedAt={run.dataUpdatedAt} />
      {!r && !run.error && <Text c="dimmed" size="sm">Loading…</Text>}
      {r && (
        <>
          {r.error !== null && <Notice tone="bad" title="This attempt failed">{r.error}</Notice>}
          {r.summary && <Text style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{r.summary}</Text>}
          <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="sm">
            <Fact label="Started" value={when(r.startedAt)} />
            <Fact label="Took" value={r.finishedAt === null ? "still running" : duration(r.finishedAt - r.startedAt)} />
            <Fact label="Attempt" value={r.attempt} />
            <Fact label="Model" value={`${r.model} (${PROVIDERS[r.provider as AgentModel["provider"]] ?? r.provider})`} />
            <Fact label="Tokens in" value={tokens(r.inputTokens)} />
            <Fact label="Tokens out" value={tokens(r.outputTokens)} />
          </SimpleGrid>

          <Section title="Woken by">
            <div className="rule-list">
              {r.events.map((event, i) => (
                <div key={i}>
                  <Text size="sm" fw={600} component="div"><EventName event={event} /></Text>
                  <Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{eventText(event)}</Text>
                </div>
              ))}
            </div>
          </Section>

          <Section title="What it changed">
            <DataTable<AgentChange>
              rows={r.changes}
              rowKey={(c) => c.id}
              empty="Nothing."
              columns={[
                { header: "Change", title: true, cell: (c) => words(c.action) },
                { header: "Details", cell: (c) => <span className="mono" style={{ overflowWrap: "anywhere" }}>{JSON.stringify(c.detail)}</span> },
                { header: "Reason", cell: (c) => c.reason },
              ]}
            />
          </Section>

          <Section title="What it was given" hint="Exactly as sent to the model. The API keys and ChatGPT tokens in use when the run started, and those in use when something was recorded or sent, are blanked out; what was already recorded or in the conversation by then stays as it was.">
            <Long name="instructions" text={r.instructions} open={false} />
            <Long name="prompt" text={r.prompt} open={false} />
          </Section>

          <Section title="Steps" hint="Each answer of the model, with the tools it called and what they returned.">
            {r.steps.length === 0 && <Text size="sm" c="dimmed">No step has ended{r.finishedAt === null ? " yet" : ""}.</Text>}
            <div className="rule-list">{r.steps.map((s) => <Step key={s.step} step={s} />)}</div>
          </Section>
        </>
      )}
    </Page>
  );
}
