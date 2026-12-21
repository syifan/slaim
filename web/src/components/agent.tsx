/** Pieces about the policy agent's runs, shared by the pages that show them. */
import { Fragment } from "react";
import { Link } from "wouter";
import type { AgentRun, PolicyEvent } from "../api/types.ts";
import { StateChip } from "./bits.tsx";

export const runPath = (id: number): string => `/agent/runs/${id}`;

/** An attempt's state, and which attempt it is after the first. */
export const RunState = ({ run }: { run: AgentRun }) => {
  const state = run.finishedAt === null ? "running" : run.error === null ? "succeeded" : "failed";
  return <StateChip state={state} label={run.attempt > 1 ? `${state}, attempt ${run.attempt}` : state} />;
};

const JobLink = ({ id }: { id: number }) => <Link href={`/jobs/${id}`}>job #{id}</Link>;

/** An event in a few words. */
export function EventName({ event: e }: { event: PolicyEvent }) {
  switch (e.type) {
    case "request_submitted":
      return <>request #{e.requestId} of {e.user}</>;
    case "job_submitted":
      return <>new <JobLink id={e.jobId} /> of {e.user}</>;
    case "policy_changed":
      return <>a change of the policies</>;
    case "task_finished":
      return <>first failure in <JobLink id={e.jobId} /></>;
    case "reservation_expired":
      return <>end of {e.user}'s reservation of {e.machine}</>;
    case "job_waiting_long":
      return <>long wait of <JobLink id={e.jobId} /></>;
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
