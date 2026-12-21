/** Pieces about the policy agent's runs, shared by the pages that show them. */
import { Fragment } from "react";
import { Link } from "wouter";
import type { AgentRun, AgentStatus, PolicyEvent } from "../api/types.ts";
import { clock, count, when } from "../format.ts";
import { Notice, StateChip } from "./bits.tsx";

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
      {failing.nextAttemptAt ? `It tries again at ${clock(failing.nextAttemptAt)}.` : "It is trying again now."} Nothing is lost: what it was asked, and new jobs, wait until an attempt succeeds.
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
    case "task_finished":
      return <>first failure in <JobLink id={e.jobId} /></>;
    case "reservation_expired":
      return <>end of {e.user}'s reservation of {e.machine}</>;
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

const SHOWN = 3;

/** The events of a run on a line: the first few, and how many more. */
export const WokenBy = ({ events }: { events: PolicyEvent[] }) => (
  <>
    {events.slice(0, SHOWN).map((event, i) => <Fragment key={i}>{i > 0 && ", "}<EventName event={event} /></Fragment>)}
    {events.length > SHOWN && ` and ${events.length - SHOWN} more`}
  </>
);
