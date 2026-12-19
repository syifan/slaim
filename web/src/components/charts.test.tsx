import { fireEvent, render, screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { Providers } from "../Providers.tsx";
import { clock } from "../format.ts";
import { renderApp } from "../test/render.tsx";
import { FinishedBars, StackedArea } from "./charts.tsx";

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
