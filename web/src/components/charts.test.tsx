import { screen } from "@testing-library/react";
import { expect, test } from "vitest";
import { renderApp } from "../test/render.tsx";
import { StackedArea } from "./charts.tsx";

const MIN = 60_000;

test("samples sit at their time, a gap stays empty, and an old last sample is called by its time", () => {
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
  expect(screen.getByText(/^Last recorded at/).textContent).toContain("5 cores in use, 9 tasks waiting");
});
