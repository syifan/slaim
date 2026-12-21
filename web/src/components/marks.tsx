/** Small marks of the at-scale pages: segmented bars, user swatches, filter chips, a pager. */
import { Button, Group } from "@mantine/core";
import { createContext, useEffect, useContext, type ReactNode } from "react";
import type { TaskState } from "../api/types.ts";
import { count, sameUser } from "../format.ts";
import { TONE_COLOR, toneOf } from "../theme.ts";

/** One segment of a bar: a share of the total, in a color. */
export interface Segment {
  value: number;
  color: string;
  label: string;
  /** The hover text, for values that are not counts; by default the label and the value as a count. */
  text?: string;
}

/** A horizontal bar of segments; the rest of the total is left empty. */
export function SegmentBar({ segments, total, className = "", width, label }: { segments: Segment[]; total: number; className?: string; width?: number | string; label: string }) {
  return (
    <div className={`segbar ${className}`} style={{ width }} role="img" aria-label={label}>
      {total > 0 &&
        segments
          .filter((s) => s.value > 0)
          .map((s) => (
            // A small share stays visible.
            <i key={s.label} title={s.text ?? `${s.label}: ${count(s.value)}`} style={{ width: `max(${(s.value / total) * 100}%, 2px)`, background: s.color }} />
          ))}
    </div>
  );
}

/** Tasks by state as bar segments: succeeded, failed, running; waiting ones are the empty rest. */
export const taskSegments = (counts: Partial<Record<TaskState, number>>): Segment[] =>
  (["succeeded", "failed", "running"] as const).map((state) => ({ value: counts[state] ?? 0, color: TONE_COLOR[toneOf(state)], label: state }));

export const totalOf = (counts: Partial<Record<string, number>>): number => Object.values(counts).reduce<number>((n, c) => n + (c ?? 0), 0);

/** Which of the user colors each user has who has one. */
export type UserSlots = ReadonlyMap<string, number>;

/**
 * The colors of users: the few who use the most cores now each have one,
 * everyone else shares a pale one. Pages under one provider color a user the
 * same everywhere.
 */
export const UserColors = createContext<UserSlots>(new Map());

export const USER_COLOR_COUNT = 6;
const userColor = (slot: number | undefined): string => (slot === undefined ? "var(--s-user-rest)" : `var(--s-user-${slot + 1})`);

export const colorOfUser = (slots: UserSlots, user: string): string => userColor([...slots].find(([u]) => sameUser(u, user))?.[1]);

/**
 * Which color each of the top users has, given which they had before: who
 * stays among the top keeps theirs, though their rank changes with every
 * refresh; a newcomer takes a free one, if possible one nobody had.
 */
export function userSlots(previous: UserSlots, ranked: string[]): UserSlots {
  const top = ranked.slice(0, USER_COLOR_COUNT);
  const slots = new Map(top.filter((u) => previous.has(u)).map((u) => [u, previous.get(u)!]));
  const taken = new Set(slots.values());
  const free = Array.from({ length: USER_COLOR_COUNT }, (_, i) => i).filter((i) => !taken.has(i));
  const had = new Set(previous.values());
  free.sort((a, b) => Number(had.has(a)) - Number(had.has(b)));
  for (const u of top) if (!slots.has(u)) slots.set(u, free.shift()!);
  return slots;
}

/**
 * The same for another list of top users, e.g. those of the last day: who
 * has a color now (`current`) has it here too, the others keep the one they
 * had here (`previous`) unless it is now somebody's of this list.
 */
export function userSlotsLike(current: UserSlots, previous: UserSlots, ranked: string[]): UserSlots {
  const top = new Set(ranked.slice(0, USER_COLOR_COUNT));
  const taken = new Set([...current].filter(([u]) => top.has(u)).map(([, slot]) => slot));
  const kept = [...previous].filter(([u, slot]) => top.has(u) && !taken.has(slot));
  return userSlots(new Map([...kept, ...current]), ranked);
}

/** A user with their color. */
export function UserName({ user, children = user }: { user: string; children?: ReactNode }) {
  const slots = useContext(UserColors);
  return (
    <span style={{ whiteSpace: "nowrap" }}>
      <span className="swatch" style={{ background: colorOfUser(slots, user), marginRight: 7 }} />
      {children}
    </span>
  );
}

export interface ChipOption<V extends string> {
  value: V;
  label: string;
  count?: number;
}

/** Mutually exclusive filters as a row of chips, each with its count. */
export function FilterChips<V extends string>({ options, value, onChange, label }: { options: ChipOption<V>[]; value: V; onChange: (value: V) => void; label: string }) {
  return (
    <Group gap={8} role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" className="chip-filter" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>
          {o.label}
          {o.count !== undefined && <> <b>{count(o.count)}</b></>}
        </button>
      ))}
    </Group>
  );
}

/**
 * Moves to the last page when the list has shrunk below the page shown,
 * e.g. when tasks finish while their filter is open.
 */
export function useLastPageAtMost(page: number, pageSize: number, list: { data?: { total: number }; isPlaceholderData: boolean }, setPage: (page: number) => void) {
  // Only a total of this very page's request: while it loads, the one shown is the previous request's.
  const total = list.isPlaceholderData ? undefined : list.data?.total;
  const last = total === undefined ? page : Math.max(1, Math.ceil(total / pageSize));
  useEffect(() => {
    if (page > last) setPage(last);
  }, [page, last]); // eslint-disable-line react-hooks/exhaustive-deps -- setPage changes with every render
}

/** "1–25 of 340", with Previous and Next. Pages count from 1. */
export function Pager({ page, pageSize, total, onChange, loading = false }: { page: number; pageSize: number; total: number; onChange: (page: number) => void; loading?: boolean }) {
  if (total === 0) return null;
  const first = (page - 1) * pageSize + 1;
  const last = Math.min(page * pageSize, total);
  const pages = Math.ceil(total / pageSize);
  return (
    <div className="pager">
      <span>{count(first)}–{count(last)} of {count(total)}</span>
      {pages > 1 && (
        <Group gap={6}>
          <Button variant="default" size="compact-sm" disabled={loading || page <= 1} onClick={() => onChange(page - 1)}>Previous</Button>
          <Button variant="default" size="compact-sm" disabled={loading || page >= pages} onClick={() => onChange(page + 1)}>Next</Button>
        </Group>
      )}
    </div>
  );
}

/** A key figure: the value large, what it is below. */
export const Kpi = ({ value, children }: { value: ReactNode; children: ReactNode }) => (
  <div className="kpi"><b>{value}</b>{children}</div>
);
