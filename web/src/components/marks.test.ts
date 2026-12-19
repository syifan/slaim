import { expect, test } from "vitest";
import { userSlots, userSlotsLike } from "./marks.tsx";

test("a user keeps their color while among the top ones; a newcomer takes a free one", () => {
  const first = userSlots(new Map(), ["a", "b", "c", "d", "e", "f", "g"]);
  expect(Object.fromEntries(first)).toEqual({ a: 0, b: 1, c: 2, d: 3, e: 4, f: 5 });
  // b overtakes a, and g takes c's place.
  expect(Object.fromEntries(userSlots(first, ["b", "a", "g", "d", "e", "f", "c"]))).toEqual({ a: 0, b: 1, g: 2, d: 3, e: 4, f: 5 });
});

test("another list of users takes over the colors of now, and gives the rest colors of their own", () => {
  const now = new Map([["a", 0], ["b", 1]]);
  const day = userSlotsLike(now, new Map(), ["x", "b", "y"]);
  expect(Object.fromEntries(day)).toEqual({ b: 1, x: 2, y: 3 }); // not 0, which is a's
  // x and y keep theirs as they change places, unless one is now somebody's of the list.
  expect(Object.fromEntries(userSlotsLike(now, day, ["y", "x", "b"]))).toEqual({ b: 1, x: 2, y: 3 });
  expect(Object.fromEntries(userSlotsLike(new Map([["b", 1], ["c", 2]]), day, ["x", "c", "b", "y"]))).toEqual({ b: 1, c: 2, y: 3, x: 0 });
});
