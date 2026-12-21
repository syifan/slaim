import { describe, expect, it } from "vitest";
import { instantOf, isTimeOfDay, nextDue, type Repeat } from "../src/recurrence.ts";

const NY = "America/New_York";
const iso = (ms: number) => new Date(ms).toISOString();
const due = (repeat: Partial<Repeat>, after: string, zone = NY) => iso(nextDue({ at: "08:00", days: null, ...repeat }, Date.parse(after), zone));

describe("a repeating wake-up", () => {
  it("is due next at its time of day, after the instant given", () => {
    expect(due({}, "2027-03-01T12:00:00Z")).toBe("2027-03-01T13:00:00.000Z");
    expect(due({}, "2027-03-01T14:00:00Z")).toBe("2027-03-02T13:00:00.000Z");
    expect(due({}, "2027-03-01T12:59:59Z")).toBe("2027-03-01T13:00:00.000Z");
    expect(due({}, "2027-03-01T13:00:00Z")).toBe("2027-03-02T13:00:00.000Z"); // not at the instant itself
    expect(due({ at: "00:00" }, "2027-03-01T04:59:00Z")).toBe("2027-03-01T05:00:00.000Z");
    expect(due({ at: "23:59" }, "2027-12-31T12:00:00Z", "UTC")).toBe("2027-12-31T23:59:00.000Z");
  });

  it("is due on its weekdays only, as they are where the clocks are", () => {
    // Monday 1 March 2027.
    expect(due({ days: ["mon"] }, "2027-03-01T14:00:00Z")).toBe("2027-03-08T13:00:00.000Z");
    expect(due({ days: ["fri", "tue"] }, "2027-03-01T14:00:00Z")).toBe("2027-03-02T13:00:00.000Z");
    // Late on a Sunday in New York is Monday in UTC.
    expect(due({ at: "23:00", days: ["sun"] }, "2027-03-01T03:00:00Z")).toBe("2027-03-01T04:00:00.000Z");
    expect(due({ at: "23:00", days: ["mon"] }, "2027-03-01T03:00:00Z")).toBe("2027-03-02T04:00:00.000Z");
  });

  it("keeps its time of day when the clocks change", () => {
    // New York: 02:00 becomes 03:00 on 14 March 2027, and 02:00 becomes 01:00 on 7 November.
    expect(due({}, "2027-03-13T14:00:00Z")).toBe("2027-03-14T12:00:00.000Z");
    expect(due({}, "2027-11-06T14:00:00Z")).toBe("2027-11-07T13:00:00.000Z");
    // A time that is skipped is due when the clocks jump past it.
    expect(due({ at: "02:30" }, "2027-03-13T12:00:00Z")).toBe("2027-03-14T07:00:00.000Z");
    expect(due({ at: "02:30" }, "2027-03-14T07:00:00Z")).toBe("2027-03-15T06:30:00.000Z");
    // A time that occurs twice is due the first time only.
    expect(due({ at: "01:30" }, "2027-11-06T12:00:00Z")).toBe("2027-11-07T05:30:00.000Z");
    expect(due({ at: "01:30" }, "2027-11-07T05:30:00Z")).toBe("2027-11-08T06:30:00.000Z");
    // Elsewhere: the other way round in the south, and by half an hour on Lord Howe Island.
    expect(due({ at: "02:30" }, "2027-10-02T00:00:00Z", "Australia/Sydney")).toBe("2027-10-02T16:00:00.000Z");
    expect(due({ at: "02:15" }, "2027-10-02T00:00:00Z", "Australia/Lord_Howe")).toBe("2027-10-02T15:30:00.000Z");
    expect(due({ at: "01:45" }, "2027-04-03T00:00:00Z", "Australia/Lord_Howe")).toBe("2027-04-03T14:45:00.000Z");
  });

  it("is written as HH:MM on a 24-hour clock", () => {
    for (const at of ["00:00", "08:05", "23:59"]) expect(isTimeOfDay(at)).toBe(true);
    for (const at of ["8:00", "24:00", "12:60", "12:00:00", "noon", ""]) expect(isTimeOfDay(at)).toBe(false);
  });

  it("finds the instant that a wall-clock time stands for", () => {
    expect(iso(instantOf(Date.parse("2027-07-01T12:00:00Z"), NY))).toBe("2027-07-01T16:00:00.000Z");
    expect(iso(instantOf(Date.parse("2027-03-14T02:00:00Z"), NY))).toBe("2027-03-14T07:00:00.000Z");
    expect(iso(instantOf(Date.parse("2027-11-07T01:00:00Z"), NY))).toBe("2027-11-07T05:00:00.000Z");
  });
});
