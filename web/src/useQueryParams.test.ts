import { expect, test } from "vitest";
import { pageOf } from "./useQueryParams.ts";

test("the page is a positive whole number whose offset is one too; anything else is the first page", () => {
  const page = (value: string) => pageOf(new URLSearchParams({ page: value }), 25);
  expect(page("7")).toBe(7);
  for (const bad of ["", "0", "-2", "1.5", "Infinity", "NaN", "x", String(Number.MAX_SAFE_INTEGER), "1e300"]) expect(page(bad), bad).toBe(1);
  expect(pageOf(new URLSearchParams(), 25)).toBe(1);
});
