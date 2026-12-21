import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { Providers } from "../Providers.tsx";
import { clock } from "../format.ts";
import { renderApp } from "../test/render.tsx";
import { CapacityPlot, FinishedBars, StackedArea, stepsOf } from "./charts.tsx";

const MIN = 60_000;

test("samples sit at their time, a gap stays empty, and the readout gives the last one with its time", () => {
  const to = Date.UTC(2026, 11, 17, 12);
  const from = to - 24 * 60 * MIN;
  // Two runs: the first 10 minutes of the day, and 5 minutes ending two hours ago.
  const times = [from, from + 5 * MIN, from + 10 * MIN, to - 125 * MIN, to - 120 * MIN];
  renderApp(
    <StackedArea times={times} series={[{ key: "a", label: "a", color: "red", values: [1, 2, 3, 4, 5] }]} line={[0, 0, 0, 7, 9]} lineLabel="tasks waiting"
      capacity={10} empty="none" from={from} to={to} sampleMs={5 * MIN} />,
  );
  const d = screen.getByTestId("line").getAttribute("d")!;
  const xs = [...d.matchAll(/[ML]([\d.]+),/g)].map((m) => Number(m[1]));
  const moves = d.match(/M/g)!.length;
  expect(moves).toBe(2); // the gap is not drawn over
  // 760 wide, 44 at each side: 672 for 24 hours.
  expect(xs[0]).toBeCloseTo(44, 0);
  expect(xs[3]).toBeCloseTo(44 + 672 * ((1440 - 125) / 1440), 0);
  expect(xs[4]).toBeCloseTo(44 + 672 * (22 / 24), 0);
  expect(screen.getByText(`At ${clock(to - 120 * MIN)}: 5 cores in use, 9 tasks waiting`)).toBeTruthy();
});

test("the readout stays with the sample under the pointer as the window moves, and returns to the latest when it is gone", () => {
  const t0 = Date.UTC(2026, 11, 17, 12);
  const chart = (times: number[], values: number[]) => (
    <Providers env="test">
      <StackedArea times={times} series={[{ key: "a", label: "a", color: "red", values }]} line={values} lineLabel="tasks waiting"
        capacity={10} empty="none" from={times[0]!} to={times.at(-1)!} sampleMs={5 * MIN} />
    </Providers>
  );
  const at = (i: number) => t0 + i * 5 * MIN;
  const view = render(chart([at(0), at(1), at(2)], [1, 2, 3]));
  const svg = screen.getByRole("img");
  svg.getBoundingClientRect = () => ({ left: 0, width: 760 }) as DOMRect;
  fireEvent.pointerMove(svg, { clientX: 380 }); // the middle: the second sample
  const readout = `At ${clock(at(1))}: 2 cores in use, 2 tasks waiting`;
  expect(screen.getByText(readout)).toBeTruthy();
  view.rerender(chart([at(1), at(2), at(3)], [2, 3, 4]));
  expect(screen.getByText(readout)).toBeTruthy();
  view.rerender(chart([at(2), at(3)], [3, 4]));
  expect(screen.getByText(`At ${clock(at(3))}: 4 cores in use, 4 tasks waiting`)).toBeTruthy();
});

test("the bars' readout stays with its interval, and goes when the interval has left the window", () => {
  const bucket = (i: number) => ({ at: i * 10 * MIN, succeeded: i, failed: 0 });
  const chart = (from: number) => <Providers env="test"><FinishedBars buckets={[bucket(from), bucket(from + 1)]} bucketMs={10 * MIN} /></Providers>;
  const view = render(chart(1));
  fireEvent.pointerEnter(screen.getByRole("img").querySelectorAll("g")[1]!);
  expect(screen.getByText(/2 succeeded/)).toBeTruthy();
  view.rerender(chart(2));
  expect(screen.getByText(/2 succeeded/)).toBeTruthy();
  view.rerender(chart(3));
  expect(screen.getByText(/^Hover for/)).toBeTruthy();
});

test("a sample stands for the time since the one before it, up to one interval, and not across a gap or a missing value", () => {
  const at = (...minutes: number[]) => minutes.map((m) => m * MIN);
  const steps = (minutes: number[], values: (number | null)[]) => stepsOf(at(...minutes), values, 5 * MIN).map((run) => run.map((s) => [s.from / MIN, s.to / MIN, s.value]));
  expect(steps([], [])).toEqual([]);
  expect(steps([10], [3])).toEqual([[[5, 10, 3]]]); // one alone is one interval wide
  expect(steps([10, 15, 17], [1, 2, 3])).toEqual([[[5, 10, 1], [10, 15, 2], [15, 17, 3]]]);
  expect(steps([10, 20], [1, 2])).toEqual([[[5, 10, 1], [10, 20, 2]]]); // one sample missed
  expect(steps([10, 60], [1, 2])).toEqual([[[5, 10, 1]], [[55, 60, 2]]]);
  expect(steps([10, 15, 20], [1, null, 3])).toEqual([[[5, 10, 1]], [[15, 20, 3]]]);
  expect(steps([10, 15], [null, null])).toEqual([]);
});

test("a capacity plot cuts off what is above the total and what is before its window", () => {
  const to = 1000 * MIN;
  const { container } = render(<CapacityPlot times={[to - 100 * MIN, to - 95 * MIN, to]} scheduled={[1, 2, 4]} measured={[0, 9, null]} total={4} from={to - 98 * MIN} to={to} sampleMs={50 * MIN} height={22} />);
  const d = (mark: string) => container.querySelector(`[data-mark="${mark}"]`)!.getAttribute("d");
  expect(d("scheduled")).toBe("M0,11H30.6V1H1000"); // full is one pixel from the top, so that the line keeps its width
  expect(d("measured")).toBe("M0,1H30.6V22H0Z"); // 9 of 4 is full
});
