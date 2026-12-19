/**
 * The two charts of the at-scale pages, as plain SVG: cores in use over a
 * day, stacked by user, and a job's finished tasks per interval. Each shows
 * the values under the pointer in a line above it.
 */
import { useState, type ReactNode } from "react";
import { clock, cores, count, duration } from "../format.ts";

const W = 760;
const LEFT = 44;
const RIGHT = 44;

/** Readable round steps for an axis that reaches `max`. */
function niceMax(max: number): number {
  if (max <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  for (const step of [1, 2, 2.5, 5, 10]) if (step * power >= max) return step * power;
  return 10 * power;
}

const short = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : count(n));

/** Reads out the point under the pointer; `null` when the pointer is elsewhere. */
function Readout({ children }: { children: ReactNode }) {
  return <div className="sub" style={{ minHeight: 19, margin: "0 0 4px" }} aria-live="polite">{children}</div>;
}

export interface Series {
  key: string;
  label: string;
  color: string;
  values: number[];
}

/** The runs of samples without a gap: a gap is more than two intervals between samples. */
function runsOf(times: number[], sampleMs: number): number[][] {
  const runs: number[][] = [];
  times.forEach((t, i) => {
    if (i === 0 || t - times[i - 1]! > 2 * sampleMs) runs.push([]);
    runs.at(-1)!.push(i);
  });
  return runs;
}

/**
 * Areas stacked from the bottom, one per series, against the left axis; and
 * a dashed line against the right axis, e.g. tasks waiting. Samples sit at
 * their time within the window from `from` to `to`; where none were taken
 * (the head was down), the chart is left empty. A legend below names the
 * series.
 */
export function StackedArea({ times, series, line, lineLabel, capacity, empty, from, to, sampleMs }: {
  times: number[];
  series: Series[];
  line: number[];
  lineLabel: string;
  /** The top of the left axis at least, e.g. the cluster's cores. */
  capacity: number;
  empty: string;
  /** The window shown; `to` is now. */
  from: number;
  to: number;
  /** How often samples are taken. */
  sampleMs: number;
}) {
  // The time of the sample under the pointer: its place in the list changes as old samples leave the window.
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const H = 180;
  const n = times.length;
  if (n < 2) return <p className="sub">{empty}</p>;
  const totals = times.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const top = niceMax(Math.max(capacity, ...totals));
  const lineTop = niceMax(Math.max(...line, 1));
  const inner = W - LEFT - RIGHT;
  const x = (t: number) => LEFT + (Math.min(Math.max(t, from), to) - from) / (to - from) * inner;
  const y = (v: number) => H - (v / top) * H;
  const yLine = (v: number) => H - (v / lineTop) * H;
  const runs = runsOf(times, sampleMs);
  const at = (i: number) => x(times[i]!).toFixed(1);

  // Each series' area is one path of a shape per run of samples.
  let base = new Array<number>(n).fill(0);
  const areas = series.map((s) => {
    const upper = base.map((b, i) => b + (s.values[i] ?? 0));
    const d = runs
      .map((run) =>
        run.map((i, k) => `${k ? "L" : "M"}${at(i)},${y(upper[i]!).toFixed(1)}`).join("") +
        [...run].reverse().map((i) => `L${at(i)},${y(base[i]!).toFixed(1)}`).join("") +
        "Z",
      )
      .join("");
    base = upper;
    return <path key={s.key} d={d} fill={s.color} />;
  });
  const lineD = runs.map((run) => run.map((i, k) => `${k ? "L" : "M"}${at(i)},${yLine(line[i]!).toFixed(1)}`).join("")).join("");
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  // The pointer reads the sample nearest in time, if one is near.
  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const t = from + (((e.clientX - box.left) / box.width) * W - LEFT) / inner * (to - from);
    let nearest = 0;
    times.forEach((ti, i) => Math.abs(ti - t) < Math.abs(times[nearest]! - t) && (nearest = i));
    setHoverAt(Math.abs(times[nearest]! - t) <= sampleMs ? times[nearest]! : null);
  };
  const hover = hoverAt === null ? -1 : times.indexOf(hoverAt); // -1 also when that sample is gone
  // Always with its time: even the latest sample is minutes old, and use may have moved since.
  const read = hover >= 0 ? hover : n - 1;

  return (
    <div>
      <Readout>
        At {clock(times[read]!)}: {cores(totals[read]!)} cores in use, {count(line[read]!)} {lineLabel}
      </Readout>
      <svg className="chart" viewBox={`0 -8 ${W} ${H + 30}`} width="100%" role="img" aria-label="Cores in use by user over time" onPointerMove={onMove} onPointerLeave={() => setHoverAt(null)}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line className="grid" x1={LEFT} x2={W - RIGHT} y1={H - f * H} y2={H - f * H} />
            <text x={0} y={H - f * H + 4}>{short(f * top)}</text>
            <text x={W - RIGHT + 6} y={H - f * H + 4}>{short(f * lineTop)}</text>
          </g>
        ))}
        {areas}
        <path d={lineD} fill="none" stroke="var(--s-text)" strokeWidth={1.5} strokeDasharray="4 3" data-testid="line" />
        {hover >= 0 && <line x1={x(times[hover]!)} x2={x(times[hover]!)} y1={0} y2={H} stroke="var(--s-text)" strokeWidth={1} />}
        {ticks.map((f) => (
          <text key={f} x={LEFT + f * inner} y={H + 20} textAnchor={f === 0 ? "start" : f === 1 ? "end" : "middle"}>
            {f === 1 ? "now" : `${duration((to - from) * (1 - f))} ago`}
          </text>
        ))}
      </svg>
      <div className="keys" role="group" aria-label="Users in the chart">
        {series.map((s) => <span key={s.key}><i className="swatch" style={{ background: s.color }} />{s.label}</span>)}
      </div>
    </div>
  );
}

/** Bars per interval, succeeded at the bottom and failed on top. */
export function FinishedBars({ buckets, bucketMs }: { buckets: { at: number; succeeded: number; failed: number }[]; bucketMs: number }) {
  const [hoverAt, setHoverAt] = useState<number | null>(null);
  const H = 120;
  const n = buckets.length;
  if (n === 0) return <p className="sub">Nothing has finished yet.</p>;
  const top = niceMax(Math.max(...buckets.map((b) => b.succeeded + b.failed), 1));
  const step = (W - LEFT - RIGHT) / n;
  const y = (v: number) => (v / top) * H;
  const minutes = Math.round(bucketMs / 60_000);
  const shown = buckets.find((b) => b.at === hoverAt); // none when that interval has left the window

  return (
    <div>
      <Readout>
        {shown
          ? `${clock(shown.at)}–${clock(shown.at + bucketMs)}: ${count(shown.succeeded)} succeeded, ${count(shown.failed)} failed`
          : `Hover for the counts of a ${minutes}-minute interval.`}
      </Readout>
      <svg className="chart" viewBox={`0 0 ${W} ${H + 26}`} width="100%" role="img" aria-label={`Tasks finished per ${minutes} minutes`} onPointerLeave={() => setHoverAt(null)}>
        <line className="grid" x1={LEFT} x2={W - RIGHT} y1={H} y2={H} />
        <line className="grid" x1={LEFT} x2={W - RIGHT} y1={0} y2={0} />
        <text x={0} y={10}>{short(top)}</text>
        <text x={0} y={H}>0</text>
        {buckets.map((b, i) => {
          const bx = LEFT + i * step;
          const w = Math.max(step - (step > 4 ? 1.5 : 0.5), 0.5);
          return (
            <g key={b.at} onPointerEnter={() => setHoverAt(b.at)}>
              <rect x={bx} y={0} width={step} height={H} fill="transparent" />
              <rect x={bx} y={H - y(b.succeeded)} width={w} height={y(b.succeeded)} fill="var(--s-ok)" opacity={!shown || shown === b ? 1 : 0.55} />
              <rect x={bx} y={H - y(b.succeeded) - y(b.failed)} width={w} height={y(b.failed)} fill="var(--s-fail)" opacity={!shown || shown === b ? 1 : 0.55} />
            </g>
          );
        })}
        <text x={LEFT} y={H + 18}>{duration(buckets[n - 1]!.at + bucketMs - buckets[0]!.at)} ago</text>
        <text x={W - RIGHT} y={H + 18} textAnchor="end">now</text>
      </svg>
    </div>
  );
}
