import { useState, type ReactNode } from "react";

export const Tag = ({ value }: { value: string | null | undefined }) => (value ? <span className={`tag ${value}`}>{value}</span> : null);

export const when = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString() : "");

export const gb = (mb: number | null | undefined) => (mb == null ? "?" : `${(mb / 1024).toFixed(1)} GB`);

export function Bar({ used, total }: { used: number; total: number | null }) {
  const fraction = total ? Math.min(used / total, 1) : 0;
  return (
    <div className="bar" title={`${used} of ${total ?? "?"}`}>
      <div style={{ width: `${fraction * 100}%` }} />
    </div>
  );
}

export function Table<T>({ rows, columns, empty }: { rows: T[] | undefined; columns: Record<string, (row: T) => ReactNode>; empty: string }) {
  if (!rows) return <p className="muted">Loading…</p>;
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  return (
    <table>
      <thead>
        <tr>{Object.keys(columns).map((name) => <th key={name}>{name}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={i}>{Object.entries(columns).map(([name, cell]) => <td key={name}>{cell(row)}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

/** Runs an action, showing its error if it fails. */
export function useAction(after?: () => void): [(action: () => Promise<unknown>) => void, ReactNode] {
  const [error, setError] = useState<string | null>(null);
  const run = (action: () => Promise<unknown>) => {
    setError(null);
    action().then(() => after?.(), (e: Error) => setError(e.message));
  };
  return [run, error && <p className="error">{error}</p>];
}
