import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { setToken } from "./api/client.ts";
import { renderWholeApp } from "./test/render.tsx";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const user = (login: string) => ({ login, isAdmin: false, quotaCores: null, createdAt: 0 });
const tokenRow = (id: number, name: string) => ({ id, user: "", name, kind: "api", createdAt: 1, lastUsedAt: null });

test("a change of token starts over: nothing of the old login is shown under the new one", async () => {
  // Alice's token list is answered by hand, to make one answer arrive after she is gone.
  let answerAlice: (response: Response) => void = () => {};
  let aliceLists = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const who = (init?.headers as Record<string, string>).authorization === "Bearer token-alice" ? "alice" : "bob";
    switch (`${init?.method} ${String(input)}`) {
      case "GET /api/info":
        return json({ devMode: false, agentEnabled: true, retentionDays: 365 });
      case "GET /api/me":
        return json(user(who));
      case "POST /api/tokens":
        return json({ id: 9, token: `slaim_pat_of_${who}` }, 201);
      case "GET /api/tokens":
        if (who === "bob") return json([tokenRow(2, "bob's agent")]);
        // Her first list arrives at once; the refetch after creating a token hangs.
        if (aliceLists++ === 0) return json([tokenRow(1, "alice's agent")]);
        return new Promise<Response>((resolve) => (answerAlice = resolve));
      default:
        return json({ error: "not found" }, 404);
    }
  });

  setToken("token-alice");
  renderWholeApp(<App />, "/account");
  expect(await screen.findByText("alice's agent")).toBeTruthy();
  await userEvent.type(screen.getByLabelText("Token name"), "new");
  await userEvent.click(screen.getByRole("button", { name: "Create token" }));
  expect(await screen.findByText("slaim_pat_of_alice")).toBeTruthy();
  // A confirmation is left open.
  await userEvent.click(screen.getByRole("button", { name: "Revoke" }));
  expect(await screen.findByRole("dialog")).toBeTruthy();

  // Another tab logs in as bob.
  act(() => setToken("token-bob"));
  expect(await screen.findByText("bob's agent")).toBeTruthy();
  expect(screen.getByText("bob", { selector: "b" })).toBeTruthy();
  expect(screen.queryByText("alice", { selector: "b" })).toBeNull();
  expect(screen.queryByText("slaim_pat_of_alice")).toBeNull();
  expect(screen.queryByText("alice's agent")).toBeNull();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  // Alice's late answer changes nothing.
  await act(async () => {
    answerAlice(json([tokenRow(1, "alice's agent"), tokenRow(9, "alice's new token")]));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(screen.queryByText("alice's new token")).toBeNull();
  expect(screen.queryByText("alice's agent")).toBeNull();
  expect(screen.getByText("bob's agent")).toBeTruthy();
});

test("without a token the login screen is shown, and a 401 leads back to it", async () => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
    String(input) === "/api/info" ? json({ devMode: true, agentEnabled: false, retentionDays: 365 }) : json({ error: "missing or invalid token" }, 401),
  );
  setToken("expired");
  renderWholeApp(<App />, "/jobs");
  expect(await screen.findByRole("button", { name: "Log in with GitHub" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Dev login" })).toBeTruthy();
});
