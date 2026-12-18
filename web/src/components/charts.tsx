/**
 * The two charts of the at-scale pages, as plain SVG: cores in use over a
 * day, stacked by user, and a job's finished tasks per interval. Each shows
 * the values under the pointer in a line above it.
 */
import { useState, type ReactNode } from "react";
import { clock, count, duration } from "../format.ts";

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

/**
 * Areas stacked from the bottom, one per series, against the left axis; and
 * a dashed line against the right axis, e.g. tasks waiting.
 */
export function StackedArea({ times, series, line, lineLabel, capacity, empty }: {
  times: number[];
  series: Series[];
  line: number[];
  lineLabel: string;
  /** The top of the left axis at least, e.g. the cluster's cores. */
  capacity: number;
  empty: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const H = 180;
  const n = times.length;
  if (n < 2) return <p className="sub">{empty}</p>;
  const totals = times.map((_, i) => series.reduce((sum, s) => sum + (s.values[i] ?? 0), 0));
  const top = niceMax(Math.max(capacity, ...totals));
  const lineTop = niceMax(Math.max(...line, 1));
  const x = (i: number) => LEFT + (i * (W - LEFT - RIGHT)) / (n - 1);
  const y = (v: number) => H - (v / top) * H;
  const yLine = (v: number) => H - (v / lineTop) * H;

  let base = new Array<number>(n).fill(0);
  const areas = series.map((s) => {
    const upper = base.map((b, i) => b + (s.values[i] ?? 0));
    const d =
      upper.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("") +
      base.map((_, k) => `L${x(n - 1 - k).toFixed(1)},${y(base[n - 1 - k]!).toFixed(1)}`).join("") +
      "Z";
    base = upper;
    return <path key={s.key} d={d} fill={s.color} />;
  });
  const lineD = line.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${yLine(v).toFixed(1)}`).join("");
  const span = times[n - 1]! - times[0]!;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  const onMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const at = ((e.clientX - box.left) / box.width) * W;
    setHover(Math.min(n - 1, Math.max(0, Math.round(((at - LEFT) / (W - LEFT - RIGHT)) * (n - 1)))));
  };

  return (
    <div>
      <Readout>
        {hover !== null
          ? `${clock(times[hover]!)}: ${count(totals[hover]!)} cores in use, ${count(line[hover]!)} ${lineLabel}`
          : `Now: ${count(totals[n - 1]!)} cores in use, ${count(line[n - 1]!)} ${lineLabel}`}
      </Readout>
      <svg className="chart" viewBox={`0 -8 ${W} ${H + 30}`} width="100%" role="img" aria-label="Cores in use by user over time" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
        {[0, 0.5, 1].map((f) => (
          <g key={f}>
            <line className="grid" x1={LEFT} x2={W - RIGHT} y1={H - f * H} y2={H - f * H} />
            <text x={0} y={H - f * H + 4}>{short(f * top)}</text>
            <text x={W - RIGHT + 6} y={H - f * H + 4}>{short(f * lineTop)}</text>
          </g>
        ))}
        {areas}
        <path d={lineD} fill="none" stroke="var(--s-text)" strokeWidth={1.5} strokeDasharray="4 3" />
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} stroke="var(--s-text)" strokeWidth={1} />}
        {ticks.map((f) => (
          <text key={f} x={LEFT + f * (W - LEFT - RIGHT)} y={H + 20} textAnchor={f === 0 ? "start" : f === 1 ? "end" : "middle"}>
            {f === 1 ? "now" : `${duration(span * (1 - f))} ago`}
          </text>
        ))}
      </svg>
    </div>
  );
}

/** Bars per interval, succeeded at the bottom and failed on top. */
export function FinishedBars({ buckets, bucketMs }: { buckets: { at: number; succeeded: number; failed: number }[]; bucketMs: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const H = 120;
  const n = buckets.length;
  if (n === 0) return <p className="sub">Nothing has finished yet.</p>;
  const top = niceMax(Math.max(...buckets.map((b) => b.succeeded + b.failed), 1));
  const step = (W - LEFT - RIGHT) / n;
  const y = (v: number) => (v / top) * H;
  const minutes = Math.round(bucketMs / 60_000);
  const shown = hover === null ? null : buckets[hover]!;

  return (
    <div>
      <Readout>
        {shown
          ? `${clock(shown.at)}–${clock(shown.at + bucketMs)}: ${count(shown.succeeded)} succeeded, ${count(shown.failed)} failed`
          : `Hover for the counts of a ${minutes}-minute interval.`}
      </Readout>
      <svg className="chart" viewBox={`0 0 ${W} ${H + 26}`} width="100%" role="img" aria-label={`Tasks finished per ${minutes} minutes`} onPointerLeave={() => setHover(null)}>
        <line className="grid" x1={LEFT} x2={W - RIGHT} y1={H} y2={H} />
        <line className="grid" x1={LEFT} x2={W - RIGHT} y1={0} y2={0} />
        <text x={0} y={10}>{short(top)}</text>
        <text x={0} y={H}>0</text>
        {buckets.map((b, i) => {
          const bx = LEFT + i * step;
          const w = Math.max(step - (step > 4 ? 1.5 : 0.5), 0.5);
          return (
            <g key={b.at} onPointerEnter={() => setHover(i)}>
              <rect x={bx} y={0} width={step} height={H} fill="transparent" />
              <rect x={bx} y={H - y(b.succeeded)} width={w} height={y(b.succeeded)} fill="var(--s-ok)" opacity={hover === null || hover === i ? 1 : 0.55} />
              <rect x={bx} y={H - y(b.succeeded) - y(b.failed)} width={w} height={y(b.failed)} fill="var(--s-fail)" opacity={hover === null || hover === i ? 1 : 0.55} />
            </g>
          );
        })}
        <text x={LEFT} y={H + 18}>{duration(buckets[n - 1]!.at + bucketMs - buckets[0]!.at)} ago</text>
        <text x={W - RIGHT} y={H + 18} textAnchor="end">now</text>
      </svg>
    </div>
  );
}
