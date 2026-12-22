import { expect, test } from "vitest";
import { jobTitle, pageWithin } from "./format.ts";

test("pageWithin keeps to the pages that exist", () => {
  expect(pageWithin(2, 101, 100)).toBe(2);
  expect(pageWithin(2, 99, 100)).toBe(1); // the list became shorter
  expect(pageWithin(5, 250, 100)).toBe(3);
  expect(pageWithin(1, 0, 100)).toBe(1);
  expect(pageWithin(0, 50, 100)).toBe(1);
});

test("a job is called by its name, and by how its intent begins only if it has none", () => {
  expect(jobTitle("cache sweep", "Please give this job the highest priority.")).toBe("cache sweep");
  expect(jobTitle(" ", " urgent,\n paper deadline ")).toBe("urgent, paper deadline");
  expect(jobTitle("", "x".repeat(80))).toBe("x".repeat(80));
  expect(jobTitle("", `${"x".repeat(79)} and more`)).toBe(`${"x".repeat(79)}…`);
  expect(jobTitle("", "😀".repeat(81))).toBe(`${"😀".repeat(80)}…`);
  expect(jobTitle("", "")).toBe("");
});
