import { Box, Loader, Stack, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import { Fragment, useState, type Key, type ReactNode } from "react";
import { QueryError } from "./bits.tsx";

export interface Column<T> {
  /** The column heading; also the label of the value on a card. Empty for a column of actions. */
  header: string;
  cell: (row: T) => ReactNode;
  /** On narrow screens the row becomes a card; this column is its heading. */
  title?: boolean;
  /** Keeps the cell on one line in the table. */
  nowrap?: boolean;
  /** Numbers: right-aligned. */
  align?: "right";
  /** One line, cut off with an ellipsis; takes this share of the table's width, e.g. "40%". */
  ellipsis?: string;
  /** Makes the column sortable: compares two rows for ascending order. */
  sort?: (a: T, b: T) => number;
}

export interface Sorting {
  /** The heading of the column sorted by. */
  by: string;
  descending: boolean;
}

interface Props<T> {
  /** Undefined while loading. */
  rows: T[] | undefined;
  columns: Column<T>[];
  /** Identifies a row across refetches, so that inputs in a row stay with it. */
  rowKey: (row: T) => Key;
  empty: string;
  error?: Error | null;
  /** When `rows` were loaded; with an `error`, they are then shown as old data. */
  updatedAt?: number;
  onRowClick?: (row: T) => void;
  /** The order before the user picks a column, for a table with sortable columns. */
  defaultSort?: Sorting;
  /** Shown under the table, e.g. a pager. */
  footer?: ReactNode;
}

/** Below this width a table is shown as a list of cards. */
export const NARROW = "(max-width: 62em)";

export const useIsNarrow = (): boolean => useMediaQuery(NARROW, false, { getInitialValueInEffect: false });

const isBlank = (node: ReactNode) => node === null || node === undefined || node === false || node === "";

/**
 * A dense table on wide screens and a list of cards on narrow ones, from the
 * same column definitions. Columns with a `sort` sort the rows on a click of
 * their heading; the table pages and filters nothing itself.
 */
export function DataTable<T>({ rows, columns, rowKey, empty, error = null, updatedAt, onRowClick, defaultSort, footer }: Props<T>) {
  const narrow = useIsNarrow();
  const [sorting, setSorting] = useState<Sorting | undefined>(defaultSort);
  if (!rows) {
    return error ? <QueryError error={error} /> : <Loader size="sm" aria-label="Loading" />;
  }
  // A refresh that failed: the rows are still shown, with a warning.
  const stale = <QueryError error={error} updatedAt={updatedAt} />;
  if (rows.length === 0) return <Stack gap="xs">{stale}<Text c="dimmed" size="sm">{empty}</Text>{footer}</Stack>;

  const sortColumn = sorting && columns.find((c) => c.header === sorting.by && c.sort);
  const shown = sortColumn ? [...rows].sort((a, b) => sortColumn.sort!(a, b) * (sorting!.descending ? -1 : 1)) : rows;

  // A row with an action is also reachable by keyboard.
  const rowProps = (row: T) =>
    onRowClick && {
      className: "clickable-row",
      tabIndex: 0,
      onClick: () => onRowClick(row),
      onKeyDown: (e: React.KeyboardEvent) => e.key === "Enter" && e.target === e.currentTarget && onRowClick(row),
    };

  if (narrow) {
    return (
      <Stack gap={0}>
        {stale}
        <div data-testid="card-list" className="rule-list">
          {shown.map((row) => {
            const cells = columns.map((column, i) => ({ ...column, i, value: column.cell(row) })).filter((c) => !isBlank(c.value));
            const actions = cells.filter((c) => !c.title && !c.header);
            const facts = cells.filter((c) => !c.title && c.header);
            return (
              <div key={rowKey(row)} {...rowProps(row)}>
                <div className="card-head">
                  <div className="card-title">{cells.filter((c) => c.title).map((c) => <Fragment key={c.i}>{c.value}</Fragment>)}</div>
                  {actions.map((c) => <div key={c.i}>{c.value}</div>)}
                </div>
                {facts.length > 0 && (
                  <dl className="card-facts">
                    {facts.map((c) => <div key={c.i}><dt>{c.header}</dt><dd>{c.value}</dd></div>)}
                  </dl>
                )}
              </div>
            );
          })}
        </div>
        {footer}
      </Stack>
    );
  }

  const heading = (column: Column<T>, i: number) => {
    const sorted = sorting?.by === column.header && !!column.sort;
    const ariaSort = sorted ? (sorting!.descending ? "descending" : "ascending") : undefined;
    const className = column.align === "right" ? "r" : undefined;
    if (!column.sort) return <th key={i} className={className}>{column.header}</th>;
    // A first click sorts numbers from the largest, text from A.
    const toggle = () => setSorting(sorted ? { by: column.header, descending: !sorting!.descending } : { by: column.header, descending: column.align === "right" });
    return (
      <th key={i} className={className} aria-sort={ariaSort}>
        <button type="button" onClick={toggle}>{column.header}{sorted ? (sorting!.descending ? " ↓" : " ↑") : ""}</button>
      </th>
    );
  };
  const cellClass = (column: Column<T>) =>
    [column.align === "right" ? "r" : "", column.ellipsis ? "ellipsis" : column.nowrap ? "nowrap" : column.title ? "title" : ""].filter(Boolean).join(" ") || undefined;

  return (
    <Stack gap="xs">
      {stale}
      <Box style={{ overflowX: "auto" }}>
        <table className="dense">
          <thead>
            <tr>{columns.map(heading)}</tr>
          </thead>
          <tbody>
            {shown.map((row) => (
              <tr key={rowKey(row)} {...rowProps(row)}>
                {columns.map((column, i) => (
                  <td key={i} className={cellClass(column)} style={column.ellipsis ? { width: column.ellipsis } : undefined}>{column.cell(row)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </Box>
      {footer}
    </Stack>
  );
}
