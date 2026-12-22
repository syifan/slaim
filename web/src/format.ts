/** How values are written out for people. */
import type { ResourceRange, Resources } from "./api/types.ts";

export const when = (ms: number | null | undefined): string => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

export const size = (mb: number | null | undefined): string => (mb == null ? "?" : mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`);

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} kB`;
  return size(n / 1024 ** 2);
}

/** A number without needless decimals: 2, 0.5, 1.25. */
export const num = (n: number): string => String(Math.round(n * 100) / 100);

/** What tasks declare: "1 core, 500 MB", or "1 to 8 cores, 500 MB to 8.0 GB" where they differ. */
export function resourceRange({ min, max }: ResourceRange): string {
  const span = (lo: number, hi: number, write: (n: number) => string) => (write(lo) === write(hi) ? write(hi) : `${write(lo)} to ${write(hi)}`);
  return [
    `${span(min.cores, max.cores, num)} ${max.cores === 1 ? "core" : "cores"}`,
    span(min.memoryMb, max.memoryMb, size),
    max.gpus ? `${span(min.gpus, max.gpus, num)} GPU` : "",
    max.diskMb ? `${span(min.diskMb, max.diskMb, size)} disk` : "",
  ].filter(Boolean).join(", ");
}

export const resources = (r: Resources): string => resourceRange({ min: r, max: r });

/** The page to show of `total` items: the wanted one, or the last one if the list has become shorter. */
export const pageWithin = (wanted: number, total: number, pageSize: number): number => Math.min(Math.max(wanted, 1), Math.max(Math.ceil(total / pageSize), 1));

/** What a job is called: its name, else how its intent begins, which may be a page long; empty if it has neither. */
export function jobTitle(name: string, intent: string): string {
  const words = [...intent.trim().replace(/\s+/g, " ")];
  return name.trim() || (words.length > 80 ? `${words.slice(0, 80).join("").trimEnd()}…` : words.join(""));
}

/** GitHub logins are case-insensitive. */
export const sameUser = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** A count with thousands separators: 12,480. */
export const count = (n: number): string => Math.round(n).toLocaleString("en-US");
/** An amount of cores, which may be a fraction: "0.25", "1,234.5". Counts of tasks or machines use `count`. */
export const cores = (n: number): string => (Math.round(n * 100) / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });

/** A length of time, roughly: 45 s, 12 min, 3 h, 2 d; "3.5 h" below ten hours. */
export function duration(ms: number): string {
  const s = ms / 1000;
  if (s < 60) return `${Math.max(0, Math.round(s))} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  const h = s / 3600;
  if (h < 10) return `${Math.round(h * 10) / 10} h`;
  if (h < 48) return `${Math.round(h)} h`;
  return `${Math.round(h / 24)} d`;
}

/** How long ago: "just now", "12 min ago", "3 h ago", or the date for anything over a week. */
export function ago(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return "";
  const passed = now - ms;
  if (passed < 45_000) return "just now";
  if (passed > 7 * 86_400_000) return new Date(ms).toLocaleDateString(undefined, { dateStyle: "medium" });
  return `${duration(passed)} ago`;
}

/** A time of day, or with the date when it is not today. */
export function clock(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const today = new Date(now).toDateString() === d.toDateString();
  return today ? d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** Memory in the largest fitting unit: 512 MB, 3.2 GB, 41.2 TB. */
export const memory = (mb: number): string => (mb >= 1024 ** 2 ? `${Math.round((mb / 1024 ** 2) * 10) / 10} TB` : size(mb));

/** Memory out of a total, with the unit once if both have the same: "20.8 / 23.3 GB", "725.2 GB / 1 TB". */
export function memoryShare(part: number, total: number): string {
  const whole = memory(total);
  const unit = whole.slice(whole.indexOf(" "));
  const some = memory(part);
  return `${some.endsWith(unit) ? some.slice(0, -unit.length) : some} / ${whole}`;
}

/** "1 task", "2 tasks". */
export const plural = (n: number, one: string, many = `${one}s`): string => `${count(n)} ${n === 1 ? one : many}`;
