import { Autocomplete } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "wouter";
import { api, getToken, withQuery } from "../api/client.ts";
import { notifyError, POLL, useApiQuery } from "../api/hooks.ts";
import type { Machine, Task } from "../api/types.ts";
import { machinePath } from "./machine.tsx";

/** Where an entry of the box leads. */
export type Target = { kind: "job"; id: number } | { kind: "task"; id: number } | { kind: "machine"; name: string } | { kind: "search"; text: string };

const label = (t: Target): string =>
  t.kind === "job" ? `Job #${t.id}` : t.kind === "task" ? `Task ${t.id}` : t.kind === "machine" ? `Machine ${t.name}` : `Jobs matching “${t.text}”`;

/**
 * What the typed text may mean: a number is a job or a task ("t12" or
 * "task 12" only a task), and the machine of exactly that name if there is
 * one; other text a machine whose name contains it, or a search of the jobs.
 */
export function targetsFor(text: string, machines: string[]): Target[] {
  const t = text.trim();
  if (!t) return [];
  const lower = t.toLowerCase();
  const exact = machines.filter((m) => m.toLowerCase() === lower).map((name): Target => ({ kind: "machine", name }));
  const task = /^t(?:ask)?\s*#?(\d+)$/i.exec(t);
  if (task) return [{ kind: "task", id: Number(task[1]) }, ...exact];
  const number = /^#?(\d+)$/.exec(t);
  if (number) return [{ kind: "job", id: Number(number[1]) }, { kind: "task", id: Number(number[1]) }, ...exact];
  const containing = machines.filter((m) => m.toLowerCase().includes(lower) && m.toLowerCase() !== lower).map((name): Target => ({ kind: "machine", name }));
  return [...[...exact, ...containing].slice(0, 6), { kind: "search", text: t }];
}

/** The "Go to" box in the header: a job, a task or a machine by its number or name. */
export function GoTo({ onDone }: { onDone?: () => void }) {
  const [text, setText] = useState("");
  const [location, navigate] = useLocation();
  // Each choice, change of page, or end of the box (as at logging out) makes
  // the task lookups still on their way stale: their answer is then dropped.
  const choice = useRef(0);
  const picked = useRef(false);
  useEffect(() => {
    choice.current++;
  }, [location]);
  useEffect(() => () => void choice.current++, []);
  // Machine names are read once the box holds what may be one: they have no
  // "#" or space, so "#42" and "task 12" need none.
  const maybeMachine = /^[^#\s]+$/.test(text.trim());
  const machines = useApiQuery<Machine[]>("/api/machines", { poll: POLL.never, enabled: maybeMachine });
  const targets = targetsFor(text, machines.data?.map((m) => m.name) ?? []);

  const go = async (target: Target) => {
    const mine = ++choice.current;
    const token = getToken();
    const current = () => mine === choice.current && getToken() === token;
    setText("");
    // `onDone` (e.g. closing the drawer the box is in, which ends the box) only
    // once the box has led somewhere: not while a task is looked up, nor after
    // the lookup failed.
    const lead = (to: string) => {
      navigate(to);
      onDone?.();
    };
    if (target.kind === "job") lead(`/jobs/${target.id}`);
    else if (target.kind === "machine") lead(machinePath(target.name));
    else if (target.kind === "search") lead(withQuery("/jobs", { state: "all", q: target.text }));
    else {
      // A task is shown on its job's page.
      try {
        const task = await api<Task>("GET", `/api/tasks/${target.id}`);
        if (current()) lead(`/jobs/${task.jobId}?task=${task.id}`);
      } catch (error) {
        if (current()) notifyError(error);
      }
    }
  };

  return (
    <Autocomplete
      aria-label="Go to"
      placeholder="Go to job, task or machine…"
      leftSection={<IconSearch size={14} />}
      w={{ base: "100%", sm: 260 }}
      size="sm"
      value={text}
      // After a pick the box would show the option's label: it is emptied instead.
      onChange={(value) => setText(picked.current ? ((picked.current = false), "") : value)}
      data={targets.map(label)}
      filter={({ options }) => options}
      selectFirstOptionOnChange
      onOptionSubmit={(value) => {
        picked.current = true;
        setTimeout(() => (picked.current = false)); // in case no change follows
        const target = targets.find((t) => label(t) === value);
        if (target) void go(target);
      }}
      comboboxProps={{ withinPortal: true }}
    />
  );
}
