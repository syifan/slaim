import { expect, test } from "vitest";
import { userSlots } from "./marks.tsx";

test("a user keeps their color while among the top ones; a newcomer takes a free one", () => {
  const first = userSlots(new Map(), ["a", "b", "c", "d", "e", "f", "g"]);
  expect(Object.fromEntries(first)).toEqual({ a: 0, b: 1, c: 2, d: 3, e: 4, f: 5 });
  // b overtakes a, and g takes c's place.
  expect(Object.fromEntries(userSlots(first, ["b", "a", "g", "d", "e", "f", "c"]))).toEqual({ a: 0, b: 1, g: 2, d: 3, e: 4, f: 5 });
});
