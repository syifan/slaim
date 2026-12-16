import { expect, test } from "vitest";
import { pageWithin } from "./format.ts";

test("pageWithin keeps to the pages that exist", () => {
  expect(pageWithin(2, 101, 100)).toBe(2);
  expect(pageWithin(2, 99, 100)).toBe(1); // the list became shorter
  expect(pageWithin(5, 250, 100)).toBe(3);
  expect(pageWithin(1, 0, 100)).toBe(1);
  expect(pageWithin(0, 50, 100)).toBe(1);
});
