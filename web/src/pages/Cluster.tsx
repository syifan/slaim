import { Stack, Tooltip } from "@mantine/core";
import { useContext, useState } from "react";
import { Link } from "wouter";
import { withQuery } from "../api/client.ts";
import { POLL, useApiQuery } from "../api/hooks.ts";
import type { Attention, ClusterSummary, Machine, UsageSample, UserUsage } from "../api/types.ts";
import { sessionPath } from "../components/agent.tsx";
import { QueryError } from "../components/bits.tsx";
import { StackedArea, type Series } from "../components/charts.tsx";
import { DataTable } from "../components/DataTable.tsx";
import { Kpi, SegmentBar, colorOfUser, USER_COLOR_COUNT, UserColors, UserName, userSlotsLike, type UserSlots } from "../components/marks.tsx";
import { ago, clock, cores, count, duration, memory, plural, resourceRange } from "../format.ts";

/** The summary and the machines change with every poll of the workers, every 10 s by default. */
const REFRESH = 10_000;
const DAY = 24 * 3_600_000;
/** How often the head records the cluster's use (USAGE_SAMPLE_MS on the server). */
const SAMPLE_MS = 5 * 60_000;
const percent = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

/** How busy a machine is, as a step of the heat ramp; null for one that takes no tasks. */
function heatState(m: Machine): { state: "down" | "draining" | "idle"; step: number } {
  if (m.status !== "ready") return { state: "down", step: 0 };
  const busy = m.capacity.cores > 0 ? m.usedCores / m.capacity.cores : 0;
  return { state: m.draining || m.paused ? "draining" : "idle", step: Math.min(5, Math.floor(busy * 5) + 1) };
}

/** What most machines of a group are: "256 cores, 1.0 TB, 8 GPUs". */
function typical(machines: Machine[]): string {
  const specs = new Map<string, number>();
  for (const m of machines) {
    if (!m.cores) continue;
    const spec = [m.arch === "arm64" ? "arm64" : "", `${cores(m.cores)} cores`, memory(m.memoryMb ?? 0), m.gpus ? plural(m.gpus, "GPU") : ""].filter(Boolean).join(", ");
    specs.set(spec, (specs.get(spec) ?? 0) + 1);
  }
  const [spec, n] = [...specs].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  return n === machines.length ? spec : n ? `most ${spec}` : "";
}

function Heatmap({ machines }: { machines: Machine[] }) {
  const groups = new Map<string, Machine[]>();
  for (const m of machines) {
    const label = m.labels[0] ?? "no label";
    groups.set(label, [...(groups.get(label) ?? []), m]);
  }
  return (
    <div>
      {[...groups].map(([label, list]) => (
        <div key={label} style={{ marginBottom: 12 }}>
          <div style={{ fontSize: 13, marginBottom: 4 }}>
            <b>{label}</b> <span className="muted">{plural(list.length, "machine")}{typical(list) && `, ${typical(list)}`}</span>
          </div>
          <div className="heat">
            {list.map((m) => {
              const { state, step } = heatState(m);
              const what =
                state === "down" ? `${m.status}${m.error ? `: ${m.error}` : ""}`
                : `${cores(m.usedCores)} of ${cores(m.capacity.cores)} cores, ${plural(m.runningTasks, "task")}${m.draining ? ", draining" : ""}${m.paused ? `, paused by the policy agent: ${m.paused.reason}` : ""}`;
              return (
                <Tooltip key={m.name} label={`${m.name}: ${what}${m.note ? `. Note: ${m.note}` : ""}`} multiline maw={360} withinPortal openDelay={100}>
                  <Link
                    href={withQuery("/machines", { q: m.name })}
                    aria-label={`${m.name}: ${what}`}
                    data-state={state === "idle" ? undefined : state}
                    style={{ background: `var(--s-heat-${Math.max(step, 1)})` }}
                  />
                </Tooltip>
              );
            })}
          </div>
        </div>
      ))}
      <div className="heat-legend">
        idle {[1, 2, 3, 4, 5].map((i) => <i key={i} style={{ background: `var(--s-heat-${i})` }} />)} full
        <span style={{ marginLeft: 18, display: "inline-flex", gap: 6, alignItems: "center" }}>
          <i style={{ background: "var(--s-paper)", boxShadow: "inset 0 0 0 1.5px var(--s-fail)" }} /> unreachable or error
        </span>
        <span style={{ marginLeft: 10, display: "inline-flex", gap: 6, alignItems: "center" }}>
          <i style={{ background: "repeating-linear-gradient(135deg, var(--s-warn) 0 2px, var(--s-paper) 2px 4px)" }} /> draining or paused
        </span>
      </div>
    </div>
  );
}

const names = (list: string[], shown = 5) => (list.length <= shown ? list.join(", ") : `${list.slice(0, shown).join(", ")} and ${list.length - shown} more`);

/** How an agent action reads in a sentence. */
function agentAction(a: Extract<Attention, { kind: "agent" }>): React.ReactNode {
  const d = a.detail as Record<string, unknown>;
  switch (a.action) {
    case "set_job_priority":
      return <>Policy agent set <Link href={`/jobs/${String(d.jobId)}`}>#{String(d.jobId)}</Link> to priority {String(d.priority)}</>;
    case "hold_job":
    case "cancel_job":
    case "set_job_machines": {
      const job = <Link href={`/jobs/${String(d.jobId)}`}>#{String(d.jobId)}</Link>;
      if (a.action === "hold_job") return <>Policy agent holds {job}</>;
      if (a.action === "cancel_job") return <>Policy agent cancelled {job}</>;
      return <>Policy agent lets {job} start on {Array.isArray(d.machines) ? names(d.machines) : "any machine"}</>;
    }
    case "resolve_session":
      return <>Policy agent answered <Link href={sessionPath(Number(d.sessionId))}>session #{String(d.sessionId)}</Link></>;
    case "end_session":
      return <>Policy agent ended <Link href={sessionPath(Number(d.sessionId))}>session #{String(d.sessionId)}</Link></>;
    case "schedule_wakeup":
    case "cancel_wakeup":
      return `Policy agent ${a.action === "schedule_wakeup" ? "scheduled" : "cancelled"} a wake-up`;
    case "set_user_quota":
      return d.maxCores == null ? `Policy agent removed ${String(d.user)}'s quota` : `Policy agent capped ${String(d.user)} at ${cores(Number(d.maxCores))} cores`;
    case "create_reservation":
      return `Policy agent reserved ${String(d.machine)} for ${String(d.user)}`;
    case "cancel_reservation":
      return `Policy agent cancelled reservation ${String(d.reservationId)}`;
    case "set_machine_note":
      return `Policy agent changed the note on ${String(d.machine)}`;
    case "set_global_note":
      return "Policy agent changed the global note";
    case "pause_machine":
    case "resume_machine":
      return `Policy agent ${a.action === "pause_machine" ? "paused" : "resumed"} ${String(d.machine)}`;
    case "set_machine_preference":
      return `Policy agent set the preference of ${String(d.machine)}`;
    default:
      return `Policy agent changed the scheduler parameters`;
  }
}

/** One thing that needs attention: a colored bar, what it is, and a line of detail. */
function AttentionItem({ item, machines }: { item: Attention; machines: Machine[] }) {
  const bar = { machines: "var(--s-fail)", failures: "var(--s-fail)", waiting: "var(--s-warn)", agent: "var(--s-run)" }[item.kind];
  let title: React.ReactNode;
  let detail: React.ReactNode;
  if (item.kind === "machines") {
    const down = machines.filter((m) => item.machines.some((d) => d.name === m.name));
    // One whose probe failed was never in service at its present address: only the others went down at some time.
    const unprobed = item.machines.filter((m) => m.status === "unprobed");
    const lost = item.machines.filter((m) => m.status !== "unprobed");
    const seen = lost.flatMap((m) => m.lastSeen ?? []);
    const states = [...new Set(item.machines.map((m) => m.status))].join(" or ");
    title = `${plural(item.machines.length, "machine")} ${states}${seen.length ? ` since ${clock(Math.min(...seen))}` : ""}`;
    const downCores = down.reduce((n, m) => n + (m.cores ?? 0), 0);
    const gpus = down.reduce((n, m) => n + (m.gpus ?? 0), 0);
    detail = (
      <>
        {item.machines.map((m, i) => <span key={m.name}>{i ? ", " : ""}<Link href={withQuery("/machines", { q: m.name })}>{m.name}</Link></span>).slice(0, 6)}
        {item.machines.length > 6 && ` and ${item.machines.length - 6} more`}.
        {downCores > 0 && ` ${cores(downCores)} cores${gpus ? ` and ${count(gpus)} GPUs` : ""} out of service.`}
        {lost.some((m) => m.status === "unreachable") && " Tasks of unreachable machines run again elsewhere."}
        {unprobed[0] && ` The probe of ${unprobed[0].name} failed: ${unprobed[0].error}`}
      </>
    );
  } else if (item.kind === "failures") {
    title = <><Link href={`/jobs/${item.jobId}?tasks=failed`}>Job #{item.jobId}</Link> has {plural(item.failed, "failed task")} in the last day</>;
    detail = `${item.user}: ${item.intent || item.name}. Last one ${ago(item.lastAt)}.`;
  } else if (item.kind === "waiting") {
    title = <><Link href={`/jobs/${item.jobId}`}>Job #{item.jobId}</Link> has waited {duration(Date.now() - item.since)}</>;
    // What even the smallest task needs against the most any single machine has free.
    const least = item.taskResources.min;
    const free = machines.filter((m) => m.status === "ready" && !m.draining && !m.paused);
    const most = (of: (m: Machine) => number) => Math.max(0, ...free.map(of));
    const short =
      least.gpus > 0 && most((m) => m.capacity.gpus - m.usedGpus) < least.gpus ? `the most free on any machine is ${plural(most((m) => m.capacity.gpus - m.usedGpus), "GPU")}`
      : most((m) => m.capacity.cores - m.usedCores) < least.cores ? `the most free on any machine is ${cores(most((m) => m.capacity.cores - m.usedCores))} ${most((m) => m.capacity.cores - m.usedCores) === 1 ? "core" : "cores"}`
      : null;
    detail = `${item.user}: ${plural(item.waiting, "task")} waiting, each needs ${resourceRange(item.taskResources)}${short ? `; ${short}` : ""}.`;
  } else {
    title = agentAction(item);
    detail = `${ago(item.at)}. ${item.reason}`;
  }
  return (
    <div className="attention">
      <i style={{ background: bar }} />
      <p style={{ margin: 0 }}><b>{title}</b><span>{detail}</span></p>
    </div>
  );
}

const SHOWN_USERS = 8;

function Users({ users }: { users: UserUsage[] }) {
  const rest = users.slice(SHOWN_USERS);
  const rows: (UserUsage & { others?: number })[] = [...users.slice(0, SHOWN_USERS)];
  if (rest.length) {
    const sum = (of: (u: UserUsage) => number) => rest.reduce((n, u) => n + of(u), 0);
    rows.push({ user: "", others: rest.length, cores: sum((u) => u.cores), gpus: sum((u) => u.gpus), running: sum((u) => u.running), waiting: sum((u) => u.waiting), jobs: sum((u) => u.jobs) });
  }
  return (
    <DataTable
      rows={rows}
      rowKey={(u) => u.user}
      empty="Nobody uses the cluster now."
      columns={[
        { header: "User", title: true, cell: (u) => (u.others ? <UserName user="">{plural(u.others, "other")}</UserName> : <Link href={withQuery("/jobs", { user: u.user })}><UserName user={u.user} /></Link>) },
        { header: "Cores", align: "right", cell: (u) => cores(u.cores) },
        { header: "Running", align: "right", cell: (u) => count(u.running) },
        { header: "Waiting", align: "right", cell: (u) => count(u.waiting) },
        { header: "Jobs", align: "right", cell: (u) => count(u.jobs) },
      ]}
    />
  );
}

/**
 * The history as a chart's series: the users who used the most cores over
 * these samples by name, whether or not they use any now, and everyone else
 * as one.
 */
function useHistorySeries(samples: UsageSample[] | undefined): Series[] {
  const current = useContext(UserColors);
  const [shown, setShown] = useState<{ samples: typeof samples; current: UserSlots; top: string[]; slots: UserSlots }>({ samples: undefined, current, top: [], slots: new Map() });
  if (samples && (samples !== shown.samples || current !== shown.current)) {
    const used = new Map<string, number>();
    for (const x of samples) for (const [user, c] of Object.entries(x.cores)) if (c > 0) used.set(user, (used.get(user) ?? 0) + c);
    const top = [...used].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([user]) => user).slice(0, USER_COLOR_COUNT);
    setShown({ samples, current, top, slots: userSlotsLike(current, shown.slots, top) });
  }
  if (!samples) return [];
  const named = new Set(shown.top);
  const others = samples.map((x) => Object.entries(x.cores).reduce((n, [user, c]) => n + (named.has(user) ? 0 : c), 0));
  return [
    ...shown.top.map((user) => ({ key: user, label: user, color: colorOfUser(shown.slots, user), values: samples.map((x) => x.cores[user] ?? 0) })),
    ...(others.some((c) => c > 0) ? [{ key: "", label: "others", color: "var(--s-user-rest)", values: others }] : []),
  ];
}

/** The cluster at a glance: how busy, who uses it, the last day, every machine, and what needs attention. */
export function Cluster() {
  const summary = useApiQuery<ClusterSummary>("/api/cluster/summary", { poll: REFRESH });
  const history = useApiQuery<UsageSample[]>("/api/cluster/history?hours=24", { poll: POLL.slow });
  const machines = useApiQuery<Machine[]>("/api/machines", { poll: REFRESH });
  const slots = useContext(UserColors);
  const series = useHistorySeries(history.data);
  const broken = [summary, history, machines].find((q) => q.error);

  const s = summary.data;
  if (!s) return <QueryError error={summary.error} />;

  // The users with a color, then everyone else as one.
  const top = s.users.slice(0, USER_COLOR_COUNT);
  const others = s.users.slice(USER_COLOR_COUNT);
  const othersCores = others.reduce((n, u) => n + u.cores, 0);
  const idle = Math.max(0, s.cores.capacity - s.cores.used);
  const shares = [...top.map((u) => ({ value: u.cores, color: colorOfUser(slots, u.user), label: u.user })), { value: othersCores, color: "var(--s-user-rest)", label: `${others.length} others` }];

  const samples = history.data ?? [];
  const now = Date.now();

  return (
    <Stack gap={0}>
      <QueryError error={broken?.error ?? null} updatedAt={broken?.dataUpdatedAt} />
      <div className="kpis">
        <h1 className="page-title">{percent(s.cores.used, s.cores.capacity)}% <small>busy, {cores(s.cores.used)} of {cores(s.cores.capacity)} cores</small></h1>
        <Kpi value={`${memory(s.memoryMb.scheduled)} of ${memory(s.memoryMb.capacity)}`}>memory scheduled</Kpi>
        {s.gpus.capacity > 0 && <Kpi value={`${count(s.gpus.used)} of ${count(s.gpus.capacity)}`}>GPUs</Kpi>}
        <Kpi value={count(s.tasks.waiting)}>tasks waiting</Kpi>
        <Kpi value={`${count(s.machines.ready)} of ${count(s.machines.total)}`}>machines in service</Kpi>
      </div>
      <SegmentBar className="share" segments={shares} total={Math.max(s.cores.capacity, s.cores.used)} label="Cores in use by user" />
      <div className="keys">
        {shares.filter((x) => x.value > 0).map((x) => (
          <span key={x.label}><i className="swatch" style={{ background: x.color }} />{x.label} <span className="muted">{cores(x.value)}</span></span>
        ))}
        <span className="muted">idle {cores(idle)}</span>
      </div>

      <div className="columns">
        <div>
          <section className="section">
            <h2>Cores in use, last 24 hours</h2>
            <p className="sub">By user. The dashed line is tasks waiting (right axis).</p>
            <StackedArea
              times={samples.map((x) => x.at)}
              series={series}
              line={samples.map((x) => x.waiting)}
              lineLabel="tasks waiting"
              capacity={s.cores.capacity}
              from={now - DAY}
              to={now}
              sampleMs={SAMPLE_MS}
              empty="No history yet: the cluster's use is recorded every 5 minutes."
            />
          </section>
          <section className="section">
            <h2>Machines</h2>
            <p className="sub">One square per machine, shaded from idle to full as in the key below. Point at one for details; select it to open it.</p>
            {machines.data ? <Heatmap machines={machines.data} /> : <QueryError error={machines.error} />}
          </section>
        </div>
        <div>
          <section className="section">
            <h2>Needs attention</h2>
            <p className="sub">{s.attention.length ? `Only what is wrong or unusual. ${plural(s.attention.length, "item")}.` : "Nothing is wrong or unusual."}</p>
            {s.attention.length > 0 && (
              <div className="rule-list">
                {s.attention.map((item, i) => <AttentionItem key={i} item={item} machines={machines.data ?? []} />)}
              </div>
            )}
          </section>
          <section className="section">
            <h2>Users</h2>
            <p className="sub">Who is using the cluster now. Waiting tasks of held jobs are not counted.</p>
            <Users users={s.users} />
          </section>
        </div>
      </div>
    </Stack>
  );
}
