import { Group, Select, Switch, Text, TextInput } from "@mantine/core";
import { Link, useSearchParams } from "wouter";
import { withQuery } from "../api/client.ts";
import { useApiQuery } from "../api/hooks.ts";
import type { Job, JobState, User } from "../api/types.ts";
import { Page, StateChip, TaskCounts } from "../components/bits.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { resources, sameUser, when } from "../format.ts";

const LIMIT = 500;
/** States of a job that still has work to do; the server can select these. */
const UNFINISHED: JobState[] = ["held", "pending", "running"];
const FINISHED: JobState[] = ["succeeded", "failed", "cancelled"];
const FILTERS = [
  { value: "all", label: "All states" },
  { value: "unfinished", label: "Unfinished" },
  ...[...UNFINISHED, ...FINISHED].map((s) => ({ value: s, label: s[0]!.toUpperCase() + s.slice(1) })),
];

/** The list of jobs. Its filters live in the address (`?state=running&user=alice`), so a view can be linked to. */
export function Jobs({ me }: { me: User }) {
  const [params, setParams] = useSearchParams();
  const state = FILTERS.some((f) => f.value === params.get("state")) ? params.get("state")! : "all";
  const user = params.get("user") ?? "";
  const setFilter = (key: "state" | "user", value: string) =>
    setParams((old) => {
      const next = new URLSearchParams(old);
      // "all" means no filter for the state only: a user may be called "all".
      if (value && !(key === "state" && value === "all")) next.set(key, value);
      else next.delete(key);
      return next;
    }, { replace: true });

  // The server filters by user and by "unfinished"; a single state is picked out here.
  const unfinishedOnly = state === "unfinished" || UNFINISHED.includes(state as JobState);
  const jobs = useApiQuery<Job[]>(withQuery("/api/jobs", { user, active: unfinishedOnly, limit: LIMIT }));
  const rows = state === "all" || state === "unfinished" ? jobs.data : jobs.data?.filter((j) => j.state === state);

  return (
    <Page title="Jobs">
      <Group gap="sm" align="flex-end">
        <Select label="State" w={170} data={FILTERS} value={state} onChange={(value) => setFilter("state", value ?? "all")} allowDeselect={false} />
        <TextInput
          // Remounted when the filter changes elsewhere, e.g. by the switch.
          key={user}
          label="User"
          w={170}
          placeholder="anyone"
          defaultValue={user}
          autoCapitalize="none"
          onBlur={(e) => setFilter("user", e.currentTarget.value.trim())}
          onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
        />
        <Switch label="Mine" mb={8} checked={sameUser(user, me.login)} onChange={(e) => setFilter("user", e.currentTarget.checked ? me.login : "")} />
      </Group>
      <DataTable
        rows={rows}
        error={jobs.error} updatedAt={jobs.dataUpdatedAt}
        rowKey={(j) => j.id}
        empty="No jobs match."
        columns={[
          { header: "Job", title: true, cell: (j) => <Link href={`/jobs/${j.id}`}>#{j.id}{j.name ? ` ${j.name}` : ""}</Link> },
          { header: "State", cell: (j) => <StateChip state={j.state} /> },
          { header: "User", cell: (j) => j.user },
          { header: "Priority", cell: (j) => j.priority },
          { header: "Per task", nowrap: true, cell: (j) => resources(j) },
          { header: "Tasks", cell: (j) => <TaskCounts counts={j.taskCounts} /> },
          { header: "Intent", cell: (j) => j.intent && <span className="clamp" title={j.intent}>{j.intent}</span> },
          { header: "Submitted", nowrap: true, cell: (j) => when(j.createdAt) },
        ]}
      />
      {jobs.data?.length === LIMIT && <Text size="sm" c="dimmed">Showing the newest {LIMIT} jobs.</Text>}
    </Page>
  );
}
