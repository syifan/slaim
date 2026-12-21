import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import { useLocation } from "wouter";
import type { MachineHistory } from "../api/types.ts";
import { clock } from "../format.ts";
import { busy, json, machine, serveMachines, user } from "../test/machines.ts";
import { renderApp } from "../test/render.tsx";
import { MachineDetail } from "./MachineDetail.tsx";

const MIN = 60_000;
const page = (isAdmin = false, name = "marin-1") => <MachineDetail name={name} me={user(isAdmin)} />;
/** The value under a label. */
const fact = async (label: string) => (await screen.findByText(label)).nextElementSibling as HTMLElement;
const openAction = async (name: string) => {
  await userEvent.click(await screen.findByRole("button", { name: "Actions for marin-1" }));
  await userEvent.click(await screen.findByRole("menuitem", { name }));
};

test("a machine's page shows what is scheduled, what it measured, its queue and its note", async () => {
  serveMachines([busy({ note: "only from 8 pm", labels: ["mac"], queue: { tasks: 12, cores: 24, since: Date.now() - 3 * 3_600_000 }, freeDiskMb: 2048 })]);
  renderApp(page(), "/machines/marin-1");
  expect((await fact("Cores")).textContent).toBe("2 / 8 scheduled4.38 load");
  expect((await fact("Memory")).textContent).toBe("20.0 GB / 24.0 GB scheduled18.0 GB in use");
  // The bars' hover text keeps the values as written, not rounded to counts.
  expect(screen.getByTitle("4.38 load")).toBeTruthy();
  expect(screen.getByTitle("18.0 GB in use")).toBeTruthy();
  expect((await fact("Queue")).textContent).toBe("12 tasks 24 coresoldest waits 3 h");
  expect((await fact("Running tasks")).textContent).toBe("2");
  expect((await fact("Labels")).textContent).toBe("mac");
  expect((await fact("Address")).textContent).toBe("slaim@marin-1");
  expect((await fact("Note")).textContent).toBe("only from 8 pm");
  expect(screen.queryByText("GPUs")).toBeNull(); // it has none
  expect(screen.getByText("ready")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Machines" }).getAttribute("href")).toBe("/machines");
  // Not an admin: nothing to change here.
  expect(screen.queryByRole("button", { name: "Actions for marin-1" })).toBeNull();
});

test.each(["unreachable", "unprobed"] as const)("an %s machine shows why, and nothing it measured before", async (status) => {
  serveMachines([busy({ status, error: "ssh: connection timed out" })]);
  renderApp(page(), "/machines/marin-1");
  expect(await screen.findByText("ssh: connection timed out")).toBeTruthy();
  expect(screen.getByText(status)).toBeTruthy();
  expect((await fact("Cores")).textContent).toBe("2 / 8 scheduled");
  expect((await fact("Memory")).textContent).toBe("20.0 GB / 24.0 GB scheduled");
  expect(screen.getByText(/2 cores scheduled, load not measured/)).toBeTruthy();
});

test("the charts read out the sample under the pointer, and the latest otherwise", async () => {
  const now = Date.now();
  const history: MachineHistory = {
    at: [now - 12 * 60 * MIN, now - 12 * 60 * MIN + 5 * MIN],
    machines: { "marin-1": { usedCores: [1, 6], load1: [1.25, null], scheduledMemoryMb: [1024, 2048], memoryInUseMb: [512, null] } },
  };
  serveMachines([busy()], { "GET /api/machines/history?hours=24&machine=marin-1": () => json(history) });
  renderApp(page(), "/machines/marin-1");
  const chart = await screen.findByRole("img", { name: "Cores scheduled and load over time" });
  await waitFor(() => expect(chart.querySelector('[data-mark="scheduled"]')!.getAttribute("d")!.match(/M/g)).toHaveLength(2));
  expect(screen.getByText(/: 2 cores scheduled, load 4\.38$/)).toBeTruthy();
  chart.getBoundingClientRect = () => ({ left: 0, width: 1440 }) as DOMRect; // a pixel per minute
  fireEvent.pointerMove(chart, { clientX: 719 });
  expect(screen.getByText(`At ${clock(history.at[0]!)}: 1 core scheduled, load 1.25`)).toBeTruthy();
  fireEvent.pointerMove(chart, { clientX: 723 });
  expect(screen.getByText(`At ${clock(history.at[1]!)}: 6 cores scheduled, load not measured`)).toBeTruthy();
  fireEvent.pointerMove(chart, { clientX: 1000 }); // no samples there
  expect(screen.getByText(/: 2 cores scheduled, load 4\.38$/)).toBeTruthy();
});

test("a name no machine has says so", async () => {
  serveMachines([machine()]);
  renderApp(page(true, "marin-9"), "/machines/marin-9");
  expect(await screen.findByText("No such machine")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Machines" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Actions/ })).toBeNull();
});

test("an admin changes a machine's SSH settings; the server's refusal is shown", async () => {
  let refuse = true;
  const writes = serveMachines([machine()], {
    "POST /api/admin/machines/marin-1/ssh": () =>
      refuse ? json({ error: "marin-1 still has 2 tasks running or waiting to be killed." }, 409) : json(machine({ sshUser: "runner", workDir: "work/slaim" })),
  });
  renderApp(page(true), "/machines/marin-1");
  await openAction("SSH settings");
  const dialog = await screen.findByRole("dialog");
  await userEvent.clear(within(dialog).getByLabelText("SSH user"));
  await userEvent.type(within(dialog).getByLabelText("SSH user"), "runner");
  await userEvent.clear(within(dialog).getByLabelText("Work directory"));
  await userEvent.type(within(dialog).getByLabelText("Work directory"), "work/slaim");
  await userEvent.click(within(dialog).getByRole("button", { name: "Save and probe" }));
  expect(await screen.findByText("marin-1 still has 2 tasks running or waiting to be killed.")).toBeTruthy();
  expect(screen.getByRole("dialog")).toBeTruthy(); // still open, to try again

  refuse = false;
  await userEvent.click(within(dialog).getByRole("button", { name: "Save and probe" }));
  expect(await screen.findByText("SSH settings of marin-1 saved; the probe passed")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(writes.at(-1)).toEqual({ path: "POST /api/admin/machines/marin-1/ssh", body: { sshUser: "runner", workDir: "work/slaim" } });
});

test("an admin edits the machine's note", async () => {
  const noted = machine({ note: "only from 8 pm" });
  const writes = serveMachines([noted], { "PUT /api/admin/machines/marin-1/note": () => json(noted) });
  renderApp(page(true), "/machines/marin-1");
  await openAction("Note");
  const field = within(await screen.findByRole("dialog")).getByLabelText("Note");
  expect((field as HTMLTextAreaElement).value).toBe("only from 8 pm");
  await userEvent.clear(field);
  await userEvent.type(field, "free to use ");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes.at(-1)).toEqual({ path: "PUT /api/admin/machines/marin-1/note", body: { note: "free to use", expected: "only from 8 pm" } }));
});

test("an admin's old draft of a note does not overwrite a newer one: the editor keeps it and says why", async () => {
  serveMachines([machine({ note: "only from 8 pm" })], {
    "PUT /api/admin/machines/marin-1/note": () => json({ error: "the note on marin-1 was changed meanwhile, by someone else or the policy agent: look at it again." }, 409),
  });
  renderApp(page(true), "/machines/marin-1");
  await openAction("Note");
  const dialog = within(await screen.findByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("Note"), ", and weekends");
  await userEvent.click(dialog.getByRole("button", { name: "Save" }));
  // The server's sentence, then the editor's, with a space between them.
  expect(await dialog.findByText(/the policy agent: look at it again\. To go on, copy your draft/)).toBeTruthy();
  expect((dialog.getByLabelText("Note") as HTMLTextAreaElement).value).toBe("only from 8 pm, and weekends");
});

test("a change of the machine, coming in while its note is being edited, keeps the editor and its draft", async () => {
  let now = machine();
  serveMachines(() => [now]);
  const { queryClient } = renderApp(page(true), "/machines/marin-1");
  await openAction("Note");
  await userEvent.type(within(await screen.findByRole("dialog")).getByLabelText("Note"), "weekends only");
  now = machine({ note: "not before 8 pm", status: "error", error: "disk full" });
  await queryClient.refetchQueries();
  expect(await screen.findByText("not before 8 pm")).toBeTruthy();
  expect(screen.getByText("disk full")).toBeTruthy();
  expect((within(screen.getByRole("dialog")).getByLabelText("Note") as HTMLTextAreaElement).value).toBe("weekends only");
});

test("removing a machine leads back to the machines, also when it had to be forced", async () => {
  const writes = serveMachines([machine()], {
    "DELETE /api/admin/machines/marin-1": () => json({ error: "2 cancelled or lost tasks may still be running. Wait, or remove with ?force=true if the machine is gone for good." }, 409),
    "DELETE /api/admin/machines/marin-1?force=true": () => json({ ok: true }),
  });
  const Where = () => <output>{useLocation()[0]}</output>;
  renderApp(<>{page(true)}<Where /></>, "/machines/marin-1");
  await openAction("Remove");
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));
  await userEvent.click(await screen.findByRole("button", { name: "Force remove" }));
  await waitFor(() => expect(screen.getByText("/machines")).toBeTruthy());
  expect(writes.map((w) => w.path)).toEqual(["DELETE /api/admin/machines/marin-1", "DELETE /api/admin/machines/marin-1?force=true"]);
});
