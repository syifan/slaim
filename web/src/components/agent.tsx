/** Pieces about the policy agent's runs, shared by the pages that show them. */
import { Fragment } from "react";
import { Link } from "wouter";
import type { AgentModel, AgentRun, AgentStatus, PolicyEvent } from "../api/types.ts";
import { clock, count, when } from "../format.ts";
import { Notice, StateChip } from "./bits.tsx";

/** What pays for a model: an API key, or the subscription of a ChatGPT account. */
export const PROVIDERS: Record<AgentModel["provider"], string> = {
  openai: "OpenAI-compatible API",
  anthropic: "Anthropic API",
  chatgpt: "ChatGPT subscription",
};

export const runPath = (id: number): string => `/agent/runs/${id}`;

/** An attempt's state, and which attempt it is after the first. */
export const RunState = ({ run }: { run: AgentRun }) => {
  const state = run.finishedAt === null ? "running" : run.error === null ? "succeeded" : "failed";
  return <StateChip state={state} label={run.attempt > 1 ? `${state}, attempt ${run.attempt}` : state} />;
};

/** Says that the agent's attempts fail, since when, and what happens next. */
export function Failing({ failing }: { failing: NonNullable<AgentStatus["failing"]> }) {
  return (
    <Notice tone="bad" title={`The policy agent has been failing since ${when(failing.since)}`}>
      {failing.attempts === 1 ? "An attempt has" : `${count(failing.attempts)} attempts have`} failed, the latest with: {failing.error}
      <br />
      {failing.nextAttemptAt ? `It tries again at ${clock(failing.nextAttemptAt)}.` : "It is trying again now."} Nothing is lost: what it was asked waits until an attempt succeeds. Machines go on starting the tasks in their queues, but new tasks may be placed late. What an attempt put in or took out of the queues holds at once, also if it failed afterwards.
    </Notice>
  );
}

export const sessionPath = (id: number): string => `/agent/sessions/${id}`;

const SessionLink = ({ id }: { id: number }) => <Link href={sessionPath(id)}>session #{id}</Link>;
const JobLink = ({ id }: { id: number }) => <Link href={`/jobs/${id}`}>job #{id}</Link>;

/** An event in a few words. */
export function EventName({ event: e }: { event: PolicyEvent }) {
  switch (e.type) {
    case "session_started":
      return <>new <SessionLink id={e.sessionId} /> of {e.user}</>;
    case "job_submitted":
      return <>new <JobLink id={e.jobId} /> of {e.user}</>;
    case "global_note_changed":
      return <>a change of the global note</>;
    case "job_started":
      return <>start of <JobLink id={e.jobId} />, which was held</>;
    case "tasks_queued":
      return <>{count(e.tasks)} more queued {e.tasks === 1 ? "task" : "tasks"} of <JobLink id={e.jobId} /></>;
    case "tasks_briefed":
      return <>briefings on {count(e.tasks)} waiting {e.tasks === 1 ? "task" : "tasks"} of <JobLink id={e.jobId} /></>;
    case "tasks_finished":
      return <>{finishedTasks(e)} of <JobLink id={e.jobId} />{e.machine === null ? " in the global queue" : <> on {e.machine}</>}</>;
    case "tasks_lost":
      return <>{count(e.tasks)} {e.tasks === 1 ? "task" : "tasks"} of <JobLink id={e.jobId} /> lost on {e.machine}</>;
    case "tasks_returned":
      return <>{count(e.tasks)} {e.tasks === 1 ? "task" : "tasks"} of <JobLink id={e.jobId} /> back in the queue of {e.machine}, which takes none now</>;
    case "tasks_stopped":
      return <>{count(e.tasks)} {e.tasks === 1 ? "task" : "tasks"} of <JobLink id={e.jobId} /> stopped on {e.machine} for memory</>;
    case "tasks_too_large":
      return <>{count(e.tasks)} {e.tasks === 1 ? "task" : "tasks"} of <JobLink id={e.jobId} /> too large for {e.machine} now</>;
    case "tasks_shut_out":
      return <>{count(e.tasks)} {e.tasks === 1 ? "task" : "tasks"} of <JobLink id={e.jobId} /> back from {e.machine}, where their owner's account does not work</>;
    case "account_works":
      return <>the account of {e.user} works on {e.machine} now</>;
    case "machine_changed":
      return <>{e.machine} {e.status === "removed" ? "removed" : `now ${e.status}`}</>;
    case "machine_limits_changed":
      return <>a change of the limits of {e.machine}</>;
    case "queue_empty":
      return <>the empty queue of {e.machine}</>;
    case "job_waiting_long":
      return <>long wait of <JobLink id={e.jobId} /></>;
    case "session_ended":
      return <>end of <SessionLink id={e.sessionId} /> of {e.user}</>;
    case "message_posted":
      return <>message {e.jobId !== undefined ? <>about <JobLink id={e.jobId} /></> : <>in <SessionLink id={e.sessionId} /></>} of {e.user}</>;
    case "machine_note_changed":
      return <>a change of the note on {e.machine}</>;
    case "wakeup_due":
      return <>wake-up of {when(e.at)}</>;
  }
}

/** What finished, e.g. "3 tasks succeeded" or "4 tasks finished (3 succeeded, 1 failed)". */
function finishedTasks(e: Extract<PolicyEvent, { type: "tasks_finished" }>): string {
  const parts = ([["succeeded", e.succeeded], ["failed", e.failed], ["cancelled", e.cancelled]] as const).filter(([, n]) => n > 0);
  const all = e.succeeded + e.failed + e.cancelled;
  const tasks = `${count(all)} ${all === 1 ? "task" : "tasks"}`;
  return parts.length === 1 ? `${tasks} ${parts[0]![0]}` : `${tasks} finished (${parts.map(([what, n]) => `${count(n)} ${what}`).join(", ")})`;
}

const SHOWN = 3;

/** What a run is for, on a line: the briefing it writes, or the first few events that woke the agent, and how many more. */
export const WhatFor = ({ run: { briefs, events } }: { run: AgentRun }) => (
  <>
    {briefs !== null && <>to brief the agent on waiting tasks of <JobLink id={briefs} /></>}
    {events.slice(0, SHOWN).map((event, i) => <Fragment key={i}>{i > 0 && ", "}<EventName event={event} /></Fragment>)}
    {events.length > SHOWN && ` and ${events.length - SHOWN} more`}
  </>
);
