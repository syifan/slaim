/**
 * When a repeating wake-up of the policy agent is due: at a time of day on
 * some days of the week, as the clocks of a time zone show it. Daylight
 * saving time is taken into account: a time that a clock change skips is due
 * when the clocks have been put forward, and one that occurs twice is due
 * once, the first time.
 */

export const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

export interface Repeat {
  /** A time of day, "HH:MM" on a 24-hour clock. */
  at: string;
  /** The days on which it is due; null for every day. */
  days: Weekday[] | null;
}

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Whether a time of day is written as `Repeat.at` wants it. */
export const isTimeOfDay = (at: string): boolean => TIME.test(at);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const formats = new Map<string, Intl.DateTimeFormat>();

/** The wall-clock time in `timeZone` at the instant `ms`, written as if it were UTC. */
function wallClock(ms: number, timeZone: string): number {
  let format = formats.get(timeZone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
    });
    formats.set(timeZone, format);
  }
  const part = Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!) + (ms % 1000 + 1000) % 1000;
}

/** How far the clocks of `timeZone` are ahead of UTC at the instant `ms`. */
const offset = (ms: number, timeZone: string) => wallClock(ms, timeZone) - ms;

/**
 * The first instant at which the clocks of `timeZone` show the wall-clock
 * time `wall` (written as if it were UTC), or, if they skip it, the instant
 * at which they skip past it.
 */
export function instantOf(wall: number, timeZone: string): number {
  // Around any instant there are at most two offsets: the one before a clock change and the one after.
  const before = offset(wall - DAY, timeZone);
  const after = offset(wall + DAY, timeZone);
  const shows = [wall - before, wall - after].filter((ms) => wallClock(ms, timeZone) === wall);
  if (shows.length > 0) return Math.min(...shows);
  // Skipped: the clocks jumped from before `wall` to after it, somewhere in between these two.
  let lo = wall - after;
  let hi = wall - before;
  while (hi - lo > MINUTE) {
    const mid = lo + Math.max(1, Math.floor((hi - lo) / 2 / MINUTE)) * MINUTE;
    if (wallClock(mid, timeZone) < wall) lo = mid;
    else hi = mid;
  }
  return hi;
}

/** The first instant after `after` at which the repeating wake-up is due. */
export function nextDue(repeat: Repeat, after: number, timeZone: string): number {
  const [, hours, minutes] = TIME.exec(repeat.at)!;
  const today = wallClock(after, timeZone);
  const midnight = today - (today % DAY);
  // A week holds every weekday; one day more for a time today that has passed, and one for a clock change.
  for (let day = 0; day <= 8; day++) {
    const date = midnight + day * DAY;
    if (repeat.days && !repeat.days.includes(WEEKDAYS[new Date(date).getUTCDay()]!)) continue;
    const due = instantOf(date + Number(hours) * HOUR + Number(minutes) * MINUTE, timeZone);
    if (due > after) return due;
  }
  throw new Error(`no time is due for ${JSON.stringify(repeat)}`);
}

/** The time zone of the head, in which people's times are read. */
export const headTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;
