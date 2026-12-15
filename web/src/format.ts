/** How values are written out for people. */

export const when = (ms: number | null | undefined): string => (ms ? new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");

export const size = (mb: number | null | undefined): string => (mb == null ? "?" : mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`);

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} kB`;
  return size(n / 1024 ** 2);
}

/** A number without needless decimals: 2, 0.5, 1.25. */
export const num = (n: number): string => String(Math.round(n * 100) / 100);

export const resources = (r: { cores: number; memoryMb: number; gpus: number; diskMb?: number }): string =>
  [`${num(r.cores)} ${r.cores === 1 ? "core" : "cores"}`, size(r.memoryMb), r.gpus ? `${r.gpus} GPU` : "", r.diskMb ? `${size(r.diskMb)} disk` : ""]
    .filter(Boolean)
    .join(", ");

/** The page to show of `total` items: the wanted one, or the last one if the list has become shorter. */
export const pageWithin = (wanted: number, total: number, pageSize: number): number => Math.min(Math.max(wanted, 1), Math.max(Math.ceil(total / pageSize), 1));

/** GitHub logins are case-insensitive. */
export const sameUser = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
