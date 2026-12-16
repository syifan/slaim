/** Small pieces shared by the pages. */
import { ActionIcon, Badge, Box, Button, Card, CloseButton, Code, CopyButton, Group, Paper, Progress, Stack, Text, TextInput, Title, Tooltip } from "@mantine/core";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";
import type { TaskState } from "../api/types.ts";
import { TONE_COLOR, toneOf, type Tone } from "../theme.ts";

/** A state as a colored chip. */
export const StateChip = ({ state }: { state: string }) => (
  <Badge className="chip" data-tone={toneOf(state)} radius="sm">{state}</Badge>
);

export const Page = ({ title, actions, children }: { title: ReactNode; actions?: ReactNode; children: ReactNode }) => (
  <Stack gap="lg">
    <Group justify="space-between" align="center">
      {/* A name without spaces, such as a long job name, breaks rather than widening the page. */}
      <Title order={2} miw={0} style={{ overflowWrap: "anywhere" }}>{title}</Title>
      {actions}
    </Group>
    {children}
  </Stack>
);

export const Section = ({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) => (
  <Card withBorder padding="md">
    <Stack gap="sm">
      <div>
        <Title order={4}>{title}</Title>
        {hint && <Text size="sm" c="dimmed">{hint}</Text>}
      </div>
      {children}
    </Stack>
  </Card>
);

/**
 * A message box. The tone colors its edge only: the text keeps the normal
 * text color, which reads on both themes.
 */
export const Notice = ({ tone = "active", title, onClose, children }: { tone?: Tone; title?: string; onClose?: () => void; children?: ReactNode }) => (
  <Paper withBorder p="sm" role={tone === "bad" ? "alert" : "status"} style={{ borderLeft: `4px solid ${TONE_COLOR[tone]}` }}>
    <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
      <Stack gap={4} miw={0} style={{ flex: 1 }}>
        {title && <Text fw={600} size="sm">{title}</Text>}
        {children && <Box fz="sm" style={{ overflowWrap: "anywhere" }}>{children}</Box>}
      </Stack>
      {onClose && <CloseButton onClick={onClose} aria-label="Dismiss" />}
    </Group>
  </Paper>
);

/**
 * Reports a failed load. With `updatedAt`, the time of the data still on
 * screen, it is a failed refresh: the data stays, marked as old.
 */
export function QueryError({ error, updatedAt }: { error: Error | null; updatedAt?: number }) {
  if (!error) return null;
  if (!updatedAt) return <Notice tone="bad" title="Could not load">{error.message}</Notice>;
  return (
    <Notice tone="warning" title="Could not refresh">
      Showing data from {new Date(updatedAt).toLocaleTimeString()}. {error.message}
    </Notice>
  );
}

interface UsageProps {
  label: string;
  used: number;
  total: number;
  format?: (n: number) => string;
  /** For a resource that must not run out, such as memory: the bar changes color when it is nearly full. */
  warnWhenFull?: boolean;
}

/** How much of something is in use, as a labelled bar. */
export function Usage({ label, used, total, format = String, warnWhenFull = false }: UsageProps) {
  const percent = total > 0 ? Math.min((used / total) * 100, 100) : 0;
  return (
    <div>
      <Group justify="space-between" gap="xs">
        <Text size="xs" c="dimmed">{label}</Text>
        <Text size="xs">{format(used)} / {format(total)}</Text>
      </Group>
      <Progress value={percent} size="sm" color={TONE_COLOR[warnWhenFull && percent >= 90 ? "bad" : "good"]} aria-label={label} />
    </div>
  );
}

const TASK_STATES: TaskState[] = ["succeeded", "running", "pending", "lost", "failed", "cancelled"];

/** A job's tasks by state: a segmented bar with the counts spelled out next to it. */
export function TaskCounts({ counts }: { counts: Partial<Record<TaskState, number>> }) {
  const present = TASK_STATES.filter((s) => counts[s]);
  const total = present.reduce((n, s) => n + counts[s]!, 0);
  const text = present.map((s) => `${counts[s]} ${s}`).join(", ");
  return (
    <Box miw={120}>
      <Progress.Root size="sm" aria-label={text}>
        {present.map((s) => <Progress.Section key={s} value={(counts[s]! / total) * 100} color={TONE_COLOR[toneOf(s)]} />)}
      </Progress.Root>
      <Text size="xs" c="dimmed" mt={2}>{text}</Text>
    </Box>
  );
}

export const CopyIcon = ({ value, label = "Copy" }: { value: string; label?: string }) => (
  <CopyButton value={value}>
    {({ copied, copy }) => (
      <Tooltip label={copied ? "Copied" : label}>
        <ActionIcon variant="default" size="lg" onClick={copy} aria-label={label}>
          {copied ? <IconCheck size={18} /> : <IconCopy size={18} />}
        </ActionIcon>
      </Tooltip>
    )}
  </CopyButton>
);

/** Text to copy, e.g. a command or a token, with a copy button. */
export const CopyBlock = ({ value, label }: { value: string; label?: string }) => (
  <Group gap="xs" wrap="nowrap" align="flex-start">
    <Code block style={{ flex: 1, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{value}</Code>
    <CopyIcon value={value} label={label} />
  </Group>
);

export const CopyTextButton = ({ value, children }: { value: string; children: string }) => (
  <CopyButton value={value}>
    {({ copied, copy }) => <Button variant="default" leftSection={copied ? <IconCheck size={16} /> : <IconCopy size={16} />} onClick={copy}>{copied ? "Copied" : children}</Button>}
  </CopyButton>
);

interface NumberFieldProps {
  /** The server's value. */
  value: number | null;
  onCommit: (value: number) => void;
  /** Given for a value that may be unset: called when the field is emptied. */
  onClear?: () => void;
  label: string;
  placeholder?: string;
  width?: number;
}

/**
 * A number that lives on the server. It shows the server's value, following
 * refetches, except while the user is editing it; leaving the field (or
 * Enter) commits the edit if it differs from the server's value. An edit
 * that is not a number is dropped, with a message.
 */
export function NumberField({ value, onCommit, onClear, label, placeholder, width = 90 }: NumberFieldProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [rejected, setRejected] = useState(false);
  const shown = value === null ? "" : String(value);
  const commit = (input: HTMLInputElement) => {
    // Text that is no number, such as "-" or "1e", reaches us as an empty
    // value. It is not a wish to clear the field: the server's value stays.
    if (input.validity.badInput || (draft !== null && draft.trim() !== "" && !Number.isFinite(Number(draft)))) {
      setRejected(true);
      setDraft(null);
      input.value = shown; // the browser still shows the rejected text
      return;
    }
    if (draft === null) return;
    const text = draft.trim();
    if (text === "") {
      if (onClear && value !== null) onClear();
    } else if (Number(text) !== value) {
      onCommit(Number(text));
    }
    setDraft(null);
  };
  return (
    <TextInput
      type="number"
      step="any"
      w={width}
      aria-label={label}
      placeholder={placeholder}
      value={draft ?? shown}
      error={rejected && "Not a number; unchanged"}
      onChange={(e) => (setDraft(e.currentTarget.value), setRejected(false))}
      onBlur={(e) => commit(e.currentTarget)}
      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
    />
  );
}
