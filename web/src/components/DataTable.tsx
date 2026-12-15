import { Box, Group, Loader, Paper, Stack, Table, Text } from "@mantine/core";
import { useMediaQuery } from "@mantine/hooks";
import type { Key, ReactNode } from "react";
import { QueryError } from "./bits.tsx";

export interface Column<T> {
  /** The column heading; also the label of the value on a card. Empty for a column of actions. */
  header: string;
  cell: (row: T) => ReactNode;
  /** On narrow screens the row becomes a card; this column is its heading. */
  title?: boolean;
  /** Keeps the cell on one line in the table. */
  nowrap?: boolean;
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
}

/** Below this width a table is shown as a list of cards. */
export const NARROW = "(max-width: 62em)";

export const useIsNarrow = (): boolean => useMediaQuery(NARROW, false, { getInitialValueInEffect: false });

/** A title is a user's text, e.g. a job name: it breaks anywhere rather than widening the table, but keeps a readable width. */
const TITLE_CELL = { overflowWrap: "anywhere", minWidth: 140 } as const;

const isBlank = (node: ReactNode) => node === null || node === undefined || node === false || node === "";

/**
 * A table on wide screens and a list of cards on narrow ones, from the same
 * column definitions.
 */
export function DataTable<T>({ rows, columns, rowKey, empty, error = null, updatedAt, onRowClick }: Props<T>) {
  const narrow = useIsNarrow();
  if (!rows) {
    return error ? <QueryError error={error} /> : <Loader size="sm" aria-label="Loading" />;
  }
  // A refresh that failed: the rows are still shown, with a warning.
  const stale = <QueryError error={error} updatedAt={updatedAt} />;
  if (rows.length === 0) return <Stack gap="xs">{stale}<Text c="dimmed" size="sm">{empty}</Text></Stack>;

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
      <Stack gap="xs" data-testid="card-list">
        {stale}
        {rows.map((row) => (
          <Paper key={rowKey(row)} withBorder p="sm" {...rowProps(row)}>
            <Stack gap={6}>
              {columns.map((column, i) => {
                const value = column.cell(row);
                if (isBlank(value)) return null;
                if (column.title) return <Box key={i} fw={600} miw={0} style={{ overflowWrap: "anywhere" }}>{value}</Box>;
                if (!column.header) return <Box key={i} mt={4}>{value}</Box>;
                return (
                  <Group key={i} justify="space-between" align="flex-start" wrap="nowrap" gap="md">
                    <Text size="sm" c="dimmed" style={{ flexShrink: 0 }}>{column.header}</Text>
                    <Box fz="sm" ta="right" miw={0} style={{ overflowWrap: "anywhere" }}>{value}</Box>
                  </Group>
                );
              })}
            </Stack>
          </Paper>
        ))}
      </Stack>
    );
  }

  return (
    <Stack gap="xs">
      {stale}
      <Table.ScrollContainer minWidth={0}>
        <Table verticalSpacing="xs" highlightOnHover={!!onRowClick}>
          <Table.Thead>
            <Table.Tr>
              {columns.map((column, i) => <Table.Th key={i} style={{ whiteSpace: "nowrap" }}>{column.header}</Table.Th>)}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {rows.map((row) => (
              <Table.Tr key={rowKey(row)} {...rowProps(row)}>
                {columns.map((column, i) => (
                  <Table.Td key={i} style={column.nowrap ? { whiteSpace: "nowrap" } : column.title ? TITLE_CELL : undefined}>{column.cell(row)}</Table.Td>
                ))}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </Stack>
  );
}
