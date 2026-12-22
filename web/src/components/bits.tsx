/** Small pieces shared by the pages. */
import { ActionIcon, Box, Button, CloseButton, Code, CopyButton, Group, Stack, Text, TextInput, Title, Tooltip } from "@mantine/core";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { useState, type ReactNode } from "react";
import { TONE_COLOR, toneOf, type Tone } from "../theme.ts";

/** A state: a dot in its tone, then its name. */
export const StateChip = ({ state, label = state }: { state: string; label?: string }) => (
  <span className="state" data-tone={toneOf(state)} style={{ "--tone": TONE_COLOR[toneOf(state)] } as React.CSSProperties}>{label}</span>
);

/** A page: its title (with an optional quieter part), actions on the right, then its content. */
export const Page = ({ title, small, actions, children }: { title: ReactNode; small?: ReactNode; actions?: ReactNode; children: ReactNode }) => (
  <Stack gap="lg">
    <Group justify="space-between" align="flex-end" gap="md">
      {/* A name without spaces, such as a long job name, breaks rather than widening the page. */}
      <h1 className="page-title">{title}{small && <> <small>{small}</small></>}</h1>
      {actions}
    </Group>
    {children}
  </Stack>
);

/** A part of a page: a heading, an optional line under it, and the content. No box around it. */
export const Section = ({ title, hint, actions, children }: { title: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode }) => (
  <section className="section">
    <Group justify="space-between" align="flex-end" gap="sm" className="section-head">
      <Title order={2}>{title}</Title>
      {actions}
    </Group>
    {hint ? <p className="sub">{hint}</p> : <Box h={8} />}
    <Stack gap="sm">{children}</Stack>
  </section>
);

/**
 * A message. The tone colors the bar on its left only: the text keeps the
 * normal text color, which reads on both themes.
 */
export const Notice = ({ tone = "active", title, onClose, children }: { tone?: Tone; title?: string; onClose?: () => void; children?: ReactNode }) => (
  <Box role={tone === "bad" ? "alert" : "status"} p="sm" bg="var(--s-wash)" style={{ borderLeft: `4px solid ${TONE_COLOR[tone]}`, borderRadius: 2 }}>
    <Group justify="space-between" align="flex-start" wrap="nowrap" gap="xs">
      <Stack gap={4} miw={0} style={{ flex: 1 }}>
        {title && <Text fw={600} size="sm">{title}</Text>}
        {children && <Box fz="sm" style={{ overflowWrap: "anywhere" }}>{children}</Box>}
      </Stack>
      {onClose && <CloseButton onClick={onClose} aria-label="Dismiss" />}
    </Group>
  </Box>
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

/** A value under its label, for a grid of them. */
export const Fact = ({ label, value }: { label: string; value: ReactNode }) => (
  <div>
    <Text size="xs" c="dimmed">{label}</Text>
    <Text size="sm" component="div" style={{ overflowWrap: "anywhere" }}>{value}</Text>
  </div>
);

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
  size?: "xs" | "sm";
}

/**
 * A number that lives on the server. It shows the server's value, following
 * refetches, except while the user is editing it; leaving the field (or
 * Enter) commits the edit if it differs from the server's value. An edit
 * that is not a number is dropped, with a message.
 */
export function NumberField({ value, onCommit, onClear, label, placeholder, width = 90, size = "sm" }: NumberFieldProps) {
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
      style={{ flexShrink: 0 }}
      size={size}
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
