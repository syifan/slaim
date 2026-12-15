import { useState, type Key, type ReactNode } from "react";

export const Tag = ({ value }: { value: string | null | undefined }) => (value ? <span className={`tag ${value}`}>{value}</span> : null);

export const when = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleString() : "");

export const gb = (mb: number | null | undefined) => (mb == null ? "?" : mb < 1024 ? `${Math.round(mb)} MB` : `${(mb / 1024).toFixed(1)} GB`);

export function Bar({ used, total }: { used: number; total: number | null }) {
  const fraction = total ? Math.min(used / total, 1) : 0;
  return (
    <div className="bar" title={`${used} of ${total ?? "?"}`}>
      <div style={{ width: `${fraction * 100}%` }} />
    </div>
  );
}

/**
 * `rowKey` identifies a row across reloads. Give it whenever rows hold
 * inputs, so that an input stays with its row when rows come and go.
 */
export function Table<T>({
  rows,
  columns,
  empty,
  rowKey,
}: {
  rows: T[] | undefined;
  columns: Record<string, (row: T) => ReactNode>;
  empty: string;
  rowKey?: (row: T) => Key;
}) {
  if (!rows) return <p className="muted">Loading…</p>;
  if (rows.length === 0) return <p className="muted">{empty}</p>;
  return (
    <table>
      <thead>
        <tr>{Object.keys(columns).map((name) => <th key={name}>{name}</th>)}</tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={rowKey ? rowKey(row) : i}>{Object.entries(columns).map(([name, cell]) => <td key={name}>{cell(row)}</td>)}</tr>
        ))}
      </tbody>
    </table>
  );
}

/**
 * A number that lives on the server. It shows the server's value, following
 * reloads, except while the user is editing it; leaving the field (or Enter)
 * commits the edit if it is a number different from the server's value.
 */
export function NumberField({ value, onCommit, width = 70 }: { value: number; onCommit: (value: number) => void; width?: number }) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    const edited = draft === null || draft.trim() === "" ? NaN : Number(draft);
    if (Number.isFinite(edited) && edited !== value) onCommit(edited);
    setDraft(null);
  };
  return (
    <input
      style={{ width }}
      type="number"
      step="any"
      value={draft ?? value}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
    />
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
