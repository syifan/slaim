import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { App } from "./App.tsx";
import { setToken } from "./api/client.ts";
import type { Machine } from "./api/types.ts";
import { renderWholeApp } from "./test/render.tsx";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const user = (login: string) => ({ login, isAdmin: false, createdAt: 0 });
const tokenRow = (id: number, name: string) => ({ id, user: "", name, kind: "api", createdAt: 1, lastUsedAt: null });

test("a change of token starts over: nothing of the old login is shown under the new one", async () => {
  // Alice's token list is answered by hand, to make one answer arrive after she is gone.
  let answerAlice: (response: Response) => void = () => {};
  let aliceLists = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const who = (init?.headers as Record<string, string>).authorization === "Bearer token-alice" ? "alice" : "bob";
    switch (`${init?.method} ${String(input)}`) {
      case "GET /api/info":
        return json({ devMode: false, agentEnabled: true });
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
    String(input) === "/api/info" ? json({ devMode: true, agentEnabled: false }) : json({ error: "missing or invalid token" }, 401),
  );
  setToken("expired");
  renderWholeApp(<App />, "/jobs");
  expect(await screen.findByRole("button", { name: "Log in with GitHub" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Dev login" })).toBeTruthy();
});

test("who opens the link of a machine that asks to join comes back to it after the GitHub login", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push(`${init?.method} ${String(input)}`);
    switch (asked.at(-1)) {
      case "GET /api/info":
        return json({ devMode: false, agentEnabled: true });
      case "POST /api/auth/device/start":
        return json({ deviceCode: "d", userCode: "WXYZ-1234", verificationUri: "https://github.com/login/device", interval: 0.01, expiresIn: 900 });
      case "POST /api/auth/device/poll":
        return json({ status: "ok", login: "alice", token: "token-alice" });
      case "GET /api/me":
        return json({ ...user("alice"), isAdmin: true });
      case "GET /api/admin/join-requests/ABCD-2345":
        return json({ name: "m7", address: "m7:22", fingerprint: "SHA256:abc", state: "waiting", outcome: null, reason: null, registered: false, conflict: null });
      default:
        return json({ error: "not found" }, 404);
    }
  });
  renderWholeApp(<App />, "/join/ABCD-2345");
  await userEvent.click(await screen.findByRole("button", { name: "Log in with GitHub" }));
  expect(await screen.findByRole("button", { name: "Add m7" })).toBeTruthy();
  // The login alone approves nothing.
  expect(asked.filter((a) => a.startsWith("POST") && !a.includes("/auth/"))).toEqual([]);
});

test("whether the policy agent is on is read again now and then: another admin may change it", async () => {
  let agentEnabled = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    switch (`${init?.method} ${String(input)}`) {
      case "GET /api/info":
        return json({ devMode: false, agentEnabled });
      case "GET /api/agent/status":
        return json({ enabled: agentEnabled, failing: null });
      case "GET /api/me":
        return json(user("alice"));
      default:
        return json([]);
    }
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    setToken("token-alice");
    renderWholeApp(<App />, "/agent");
    expect(await screen.findByText("The policy agent is off")).toBeTruthy();
    agentEnabled = true; // an admin sets a key elsewhere
    await act(() => vi.advanceTimersByTimeAsync(31_000));
    await waitFor(() => expect(screen.queryByText("The policy agent is off")).toBeNull());
    expect(screen.getByText("enabled")).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

/** Answers held back until the test releases them, to make them arrive after a change of login. */
function heldBack() {
  let release: (response: Response) => void = () => {};
  const pending = new Promise<Response>((resolve) => (release = resolve));
  return { pending, release: (response: Response) => act(async () => (release(response), await new Promise((r) => setTimeout(r, 50)))) };
}

test("an action that ends after its login is gone reports nothing", async () => {
  const revoke = heldBack();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const who = (init?.headers as Record<string, string>).authorization === "Bearer token-alice" ? "alice" : "bob";
    switch (`${init?.method} ${String(input)}`) {
      case "GET /api/info":
        return json({ devMode: false, agentEnabled: true });
      case "GET /api/me":
        return json(user(who));
      case "GET /api/tokens":
        return json([tokenRow(1, `${who}'s agent`)]);
      case "DELETE /api/tokens/1":
        return revoke.pending;
      default:
        return json({ error: "not found" }, 404);
    }
  });
  setToken("token-alice");
  renderWholeApp(<App />, "/account");
  await userEvent.click(await screen.findByRole("button", { name: "Revoke" }));
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke" }));

  act(() => setToken("token-bob"));
  expect(await screen.findByText("bob's agent")).toBeTruthy();
  await revoke.release(json({ ok: true }));
  expect(screen.queryByText(/revoked/)).toBeNull();
});

test("a refusal that arrives after its login is gone opens no dialog for the next one", async () => {
  const remove = heldBack();
  const machine: Machine = {
    id: 1, name: "marin-1", host: "marin-1", port: null, sshUser: "slaim", workDir: "slaim", labels: [], capCores: null, capMemoryMb: null, capGpus: null,
    status: "unreachable", draining: true, note: "", error: null, os: "linux", arch: "arm64", cores: 8, memoryMb: 1024, gpus: 0, load1: null, freeMemoryMb: null,
    freeDiskMb: null, measuredAt: null, createdAt: 1, capacity: { cores: 8, memoryMb: 1024, gpus: 0 }, runningTasks: 0, usedCores: 0, usedMemoryMb: 0,
    scheduledMemoryMb: 0, usedGpus: 0, queue: null,
  };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const who = (init?.headers as Record<string, string>).authorization === "Bearer token-alice" ? "alice" : "bob";
    switch (`${init?.method} ${String(input)}`) {
      case "GET /api/info":
        return json({ devMode: false, agentEnabled: true });
      case "GET /api/me":
        return json({ ...user(who), isAdmin: true });
      case "GET /api/machines":
        return json([machine]);
      case "GET /api/admin/join":
        return json({ publicKey: "ssh-ed25519 AAAA", sshUser: "slaim", workDir: "slaim", command: "curl | sudo sh", accountCommand: "curl | sudo sh -s -- --account-only" });
      case "DELETE /api/admin/machines/marin-1":
        return remove.pending;
      default:
        return json({ error: "not found" }, 404);
    }
  });
  setToken("token-alice");
  renderWholeApp(<App />, "/machines/marin-1");
  await userEvent.click(await screen.findByRole("button", { name: "Actions for marin-1" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Remove" }));
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove" }));

  act(() => setToken("token-bob"));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await screen.findByRole("button", { name: "Actions for marin-1" });
  await remove.release(json({ error: "2 cancelled or requeued tasks may still be running on the machine. Wait, or remove with ?force=true." }, 409));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(/Force remove/)).toBeNull();
  expect(screen.queryByText(/That did not work/)).toBeNull();
});

test("only pages that show users ask for the cluster's summary", async () => {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    asked.push(String(input));
    if (String(input) === "/api/info") return json({ devMode: false, agentEnabled: true });
    return String(input) === "/api/me" ? json(user("alice")) : json([]);
  });
  setToken("token-alice");
  const account = renderWholeApp(<App />, "/account");
  await waitFor(() => expect(asked).toContain("/api/tokens"));
  expect(asked).not.toContain("/api/cluster/summary");
  account.unmount();

  renderWholeApp(<App />, "/jobs/1");
  await waitFor(() => expect(asked).toContain("/api/cluster/summary"));
});
