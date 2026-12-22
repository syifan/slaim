import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test } from "vitest";
import type { JoinRequest } from "../api/types.ts";
import { json, serveMachines, user } from "../test/machines.ts";
import { renderApp } from "../test/render.tsx";
import { Join } from "./Join.tsx";

const PATH = "/api/admin/join-requests/ABCD-2345";
const asks = (over: Partial<JoinRequest> = {}): JoinRequest => ({
  name: "m7", address: "100.64.0.7:22", fingerprint: "SHA256:abc", state: "waiting", outcome: null, reason: null, registered: false, conflict: null, ...over,
});

/** The page with a head that answers so to its request, and to an approval. */
function open(request: () => Response, approve: () => Response = () => json({}, 500), isAdmin = true) {
  const writes = serveMachines([], {
    [`GET ${PATH}`]: request,
    [`POST ${PATH}/approve`]: approve,
    [`POST ${PATH}/refuse`]: () => json(asks({ state: "refused", outcome: "An admin refused to add this machine." })),
  });
  return { ...renderApp(<Join code="ABCD-2345" me={user(isAdmin)} />, "/join/ABCD-2345"), writes };
}

test("shows which machine asks, and adds it only when the button is pressed", async () => {
  const { writes } = open(() => json(asks()), () => json(asks({ state: "joined", outcome: "This machine is registered as m7, and slaim can use it.", registered: true })));
  expect(await screen.findByText("100.64.0.7:22")).toBeTruthy();
  expect(screen.getByText("SHA256:abc")).toBeTruthy();
  expect(writes).toEqual([]);
  await userEvent.click(screen.getByRole("button", { name: "Add m7" }));
  expect(await screen.findByText(/registered as m7, and slaim can use it/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "Go to m7" }).getAttribute("href")).toBe("/machines/m7");
  // The answer counts at once, before the request is read again.
  expect(screen.queryByRole("button", { name: "Add m7" })).toBeNull();
  expect(writes.map((w) => w.path)).toEqual([`POST ${PATH}/approve`]);
});

test("says why a machine could not be used", async () => {
  open(() => json(asks()), () => json(asks({ state: "failed", outcome: "slaim cannot use this machine, so nothing was changed.", reason: "Connection refused" })));
  await userEvent.click(await screen.findByRole("button", { name: "Add m7" }));
  expect(await screen.findByText(/nothing was changed\. The reason: Connection refused/)).toBeTruthy();
  for (const name of ["Add m7", "Refuse"]) expect(screen.queryByRole("button", { name })).toBeNull();
});

test("refuses a machine", async () => {
  open(() => json(asks()));
  await userEvent.click(await screen.findByRole("button", { name: "Refuse" }));
  expect(await screen.findByText("An admin refused to add this machine.")).toBeTruthy();
});

test("says before the button is pressed that a registered machine gets another host key", async () => {
  open(() => json(asks({ registered: true })));
  expect(await screen.findByText(/trusts this host key in place of the one it knew.*labels, limits and note stay/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Trust and check" })).toBeTruthy();
});

test("does not offer to add a machine whose name or address is taken, but to refuse it", async () => {
  open(() => json(asks({ conflict: "Another machine named m7 is registered, at m7:22." })));
  expect(await screen.findByText(/Another machine named m7/)).toBeTruthy();
  expect(screen.getAllByRole("button").map((b) => b.textContent)).toEqual(["Refuse"]);
  expect(screen.queryByText(/Go on only/)).toBeNull();
});

test("shows the check of another admin's approval as under way", async () => {
  open(() => json(asks({ state: "checking" })));
  expect(await screen.findByText(/Checking the machine/)).toBeTruthy();
  for (const button of screen.getAllByRole("button")) expect((button as HTMLButtonElement).disabled).toBe(true);
});

test("a link that is unknown or expired says what to do", async () => {
  open(() => json({ error: "this link is unknown or has expired" }, 404));
  expect(await screen.findByText(/Run the join command on the machine again/)).toBeTruthy();
});

test("follows what happens elsewhere: another admin's answer, and a link that ends while the page is open", async () => {
  let now = () => json(asks({ state: "checking" }));
  const { queryClient } = open(() => now());
  const readAgain = () => act(() => queryClient.refetchQueries({ queryKey: [PATH] }));
  expect(await screen.findByText(/Checking the machine/)).toBeTruthy();
  now = () => json(asks());
  await readAgain();
  await waitFor(() => expect((screen.getByRole("button", { name: "Add m7" }) as HTMLButtonElement).disabled).toBe(false));
  now = () => json({ error: "this link is unknown or has expired" }, 404);
  await readAgain();
  expect(await screen.findByText(/Run the join command on the machine again/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Add m7" })).toBeNull();
});

test("a user who is no admin is told so, and nothing is asked of the head", async () => {
  let asked = false;
  open(() => ((asked = true), json(asks())), undefined, false);
  expect(await screen.findByText(/Only an admin can add a machine, and you are logged in as me/)).toBeTruthy();
  await waitFor(() => expect(asked).toBe(false));
});
