import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { setToken } from "../api/client.ts";
import type { AuditEntry, Settings } from "../api/types.ts";
import { renderApp } from "../test/render.tsx";
import { Admin } from "./Admin.tsx";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const defaults = (): Settings => ({
  ssh: { user: "slaim", workDir: "slaim", extraArgs: [] },
  monitor: { pollIntervalSeconds: 10, unreachableAfterPolls: 3, longWaitMinutes: 60, reprobeMinutes: 5 },
  agent: { provider: "openai", maxSteps: 20, wakeMinutes: 10, apiKeySet: false, apiKeyHint: null },
  agentBackup: { provider: "openai", apiKeySet: false, apiKeyHint: null },
  chatgpt: { state: "none", email: null, since: null, restsUntil: null, restReason: null, signInUrl: null },
});

/** A head that keeps settings as the real one does: the key goes in and never comes out. */
function serve(routes: Record<string, (body: any) => Response> = {}, settings = defaults()) {
  const writes: { path: string; body: any }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method} ${String(input)}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method !== "GET") writes.push({ path: key, body });
    if (routes[key]) return routes[key](body);
    const section = key.match(/^PUT \/api\/admin\/settings\/(ssh|monitor|agent|agentBackup)$/)?.[1] as keyof Settings | undefined;
    if (section === "agent" || section === "agentBackup") {
      const { apiKey, ...rest } = body;
      Object.assign(settings[section], rest);
      if (apiKey !== undefined) Object.assign(settings[section], { apiKeySet: apiKey !== null, apiKeyHint: apiKey === null ? null : `****${apiKey.slice(-4)}` });
      return json(settings);
    }
    if (section) return json(Object.assign(settings, { [section]: { ...settings[section], ...body } }));
    if (key === "GET /api/admin/settings") return json(settings);
    if (key === "GET /api/admin/users") return json([{ login: "admin", isAdmin: true, createdAt: 1 }]);
    if (key === "GET /api/note") return json({ note: "" });
    return json({ error: "not found" }, 404);
  });
  setToken("secret");
  return writes;
}

/** The form of the main model or of the backup. */
const form = async (name: "Model" | "Backup model") => within(await screen.findByRole("form", { name }));

const openTab = async (name: string) => userEvent.click(await screen.findByRole("tab", { name }));

test("the console has a tab per area and opens on the users", async () => {
  serve();
  renderApp(<Admin />, "/admin");
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Users", "Scheduler", "Policy agent", "Monitor", "SSH defaults", "Audit log"]);
  expect(await screen.findByText("admin")).toBeTruthy();
});

test("the policy agent's key is written, never shown, and can be removed", async () => {
  const writes = serve();
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  expect(await screen.findByText(/The agent is off: it has no API key/)).toBeTruthy();

  await userEvent.type((await form("Model")).getByLabelText("Model"), "some-model");
  await userEvent.type((await form("Model")).getByLabelText("API key"), "sk-secret-key-wxyz");
  await userEvent.click((await form("Model")).getByRole("button", { name: "Save" }));
  expect(await screen.findByText("The agent is on. API key: ****wxyz")).toBeTruthy();
  expect(writes).toEqual([{ path: "PUT /api/admin/settings/agent", body: { provider: "openai", model: "some-model", baseURL: null, maxSteps: 20, wakeMinutes: 10, apiKey: "sk-secret-key-wxyz" } }]);
  // The form starts over from the server's answer: the key is gone from the page.
  await waitFor(async () => expect(((await form("Model")).getByLabelText("API key") as HTMLInputElement).value).toBe(""));
  expect(document.body.innerHTML).not.toContain("sk-secret-key-wxyz");

  // Saving something else leaves the key alone.
  await userEvent.selectOptions((await form("Model")).getByLabelText("Provider"), "anthropic");
  await userEvent.click((await form("Model")).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]!.body).toEqual({ provider: "anthropic", model: "some-model", baseURL: null, maxSteps: 20, wakeMinutes: 10 });

  await userEvent.click((await form("Model")).getByRole("button", { name: "Remove key" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/The global queue stands still, so new tasks wait there, while tasks already in machines' queues still start/)).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Remove key" }));
  expect(await screen.findByText(/The agent is off/)).toBeTruthy();
  expect(writes[2]!.body).toEqual({ apiKey: null });
  expect((await form("Model")).queryByRole("button", { name: "Remove key" })).toBeNull();
});

test("a saved key leaves the page even when nothing the server returns has changed", async () => {
  const writes = serve();
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  const save = async (key: string) => {
    await userEvent.type((await form("Model")).getByLabelText("API key"), key);
    await userEvent.click((await form("Model")).getByRole("button", { name: "Save" }));
  };
  await save("sk-first-key-wxyz");
  expect(await screen.findByText("The agent is on. API key: ****wxyz")).toBeTruthy();
  // Another key with the same ending: the server's answer is the same as before.
  await save("sk-second-key-wxyz");
  await waitFor(() => expect(writes).toHaveLength(2));
  await waitFor(async () => expect(((await form("Model")).getByLabelText("API key") as HTMLInputElement).value).toBe(""));
  expect(document.body.innerHTML).not.toContain("sk-second-key-wxyz");

  // An ordinary edit afterwards does not send the key again.
  await userEvent.type((await form("Model")).getByLabelText("Model"), "some-model");
  await userEvent.click((await form("Model")).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toHaveLength(3));
  expect(writes[2]!.body).toEqual({ provider: "openai", model: "some-model", baseURL: null, maxSteps: 20, wakeMinutes: 10 });
});

test("how often tasks that finish wake the agent is a setting of the agent, not of the backup", async () => {
  const writes = serve();
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  const field = (await form("Model")).getByLabelText("Minutes between routine runs") as HTMLInputElement;
  expect(field.value).toBe("10");
  expect((await form("Backup model")).queryByLabelText("Minutes between routine runs")).toBeNull();
  await userEvent.clear(field);
  await userEvent.type(field, "2.5");
  await userEvent.click((await form("Model")).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]!.body).toEqual({ provider: "openai", model: null, baseURL: null, maxSteps: 20, wakeMinutes: 2.5 });
});

test.each([["ChatGPT plan", "chatgpt"], ["Anthropic", "anthropic"], ["OpenAI", "openai"]])("how often tasks that finish wake the agent is not lost with a change to %s", async (label, provider) => {
  const writes = serve();
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  const page = await form("Model");
  const field = () => page.getByLabelText("Minutes between routine runs") as HTMLInputElement;
  await userEvent.clear(field());
  await userEvent.type(field(), "15");
  await userEvent.type(page.getByLabelText("Model"), "some-model");
  for (const choice of ["ChatGPT plan", "Anthropic", label]) {
    await userEvent.selectOptions(page.getByLabelText("Provider"), choice);
    expect(field().value).toBe("15");
  }
  await userEvent.click(page.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]!.body).toMatchObject({ provider, wakeMinutes: 15 });
});

test("a connection test reports the model's answer or the error", async () => {
  let outcome: unknown = { ok: false, error: "401 incorrect API key" };
  serve({ "POST /api/admin/settings/agent/test": () => json(outcome) });
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  await userEvent.click((await form("Model")).getByRole("button", { name: "Test connection" }));
  expect((await screen.findByRole("alert")).textContent).toContain("401 incorrect API key");
  outcome = { ok: true };
  await userEvent.click((await form("Model")).getByRole("button", { name: "Test connection" }));
  expect(await screen.findByText("The model answered")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the backup provider has its own form, and its key is as secret", async () => {
  const writes = serve({ "POST /api/admin/settings/agentBackup/test": () => json({ ok: false, error: "no such model" }) });
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  expect(await screen.findByText("There is no backup: it has no API key.")).toBeTruthy();
  const backup = await form("Backup model");
  expect(backup.queryByLabelText("Maximum steps per run")).toBeNull();
  await userEvent.selectOptions(backup.getByLabelText("Provider"), "anthropic");
  await userEvent.type(backup.getByLabelText("Model"), "other-model");
  await userEvent.type(backup.getByLabelText("API key"), "sk-backup-key-wxyz");
  await userEvent.click(backup.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("The backup is set up. API key: ****wxyz")).toBeTruthy();
  expect(writes).toEqual([{ path: "PUT /api/admin/settings/agentBackup", body: { provider: "anthropic", model: "other-model", baseURL: null, apiKey: "sk-backup-key-wxyz" } }]);
  expect(document.body.innerHTML).not.toContain("sk-backup-key-wxyz");
  expect(screen.getByText(/The agent is off/)).toBeTruthy();

  await userEvent.click((await form("Backup model")).getByRole("button", { name: "Test connection" }));
  expect(await screen.findByText("no such model")).toBeTruthy();
});

test("a monitor setting is saved when its field is left", async () => {
  const writes = serve();
  renderApp(<Admin />, "/admin");
  await openTab("Monitor");
  const interval = await screen.findByLabelText(/Seconds between polls/);
  expect((interval as HTMLInputElement).value).toBe("10");
  await userEvent.clear(interval);
  await userEvent.type(interval, "30{Enter}");
  await waitFor(() => expect(writes).toEqual([{ path: "PUT /api/admin/settings/monitor", body: { pollIntervalSeconds: 30 } }]));
  expect(await screen.findByText("Setting saved")).toBeTruthy();
});

test("the SSH defaults are saved together, one extra argument per line", async () => {
  const writes = serve();
  renderApp(<Admin />, "/admin");
  await openTab("SSH defaults");
  const user = await screen.findByLabelText("SSH user");
  await userEvent.clear(user);
  await userEvent.type(user, "runner");
  await userEvent.type(screen.getByLabelText("Extra ssh arguments"), "-o\nLogLevel=ERROR\n");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toEqual([{ path: "PUT /api/admin/settings/ssh", body: { user: "runner", workDir: "slaim", extraArgs: ["-o", "LogLevel=ERROR"] } }]));
});

test("a refused setting is reported with the server's reason", async () => {
  serve({ "PUT /api/admin/settings/ssh": () => json({ error: "workDir: must not contain . or .. segments" }, 400) });
  renderApp(<Admin />, "/admin");
  await openTab("SSH defaults");
  await userEvent.click(await screen.findByRole("button", { name: "Save" }));
  expect(await screen.findByText("workDir: must not contain . or .. segments")).toBeTruthy();
});

test("the audit log lists the changes", async () => {
  const entries: AuditEntry[] = [
    { id: 2, at: 1_800_000_000_000, user: "carol", key: "agent.apiKey", oldValue: "(not set)", newValue: "****abcd" },
    { id: 1, at: 1_800_000_000_000, user: "admin", key: "monitor.pollIntervalSeconds", oldValue: "10", newValue: "30" },
  ];
  serve({ "GET /api/admin/audit": () => json(entries) });
  renderApp(<Admin />, "/admin");
  await openTab("Audit log");
  expect(await screen.findByText("agent.apiKey")).toBeTruthy();
  expect(screen.getByText("(not set) → ****abcd")).toBeTruthy();
  expect(screen.getByText("10 → 30")).toBeTruthy();
  expect(screen.getByText("carol")).toBeTruthy();
});

test("an admin edits the global note; a draft from before a newer change is not saved over it, and stays", async () => {
  let note = "alice goes first this week";
  const writes = serve({
    "GET /api/note": () => json({ note }),
    "PUT /api/admin/note": () => json({ error: "the global note was changed meanwhile, by someone else or the policy agent: look at it again." }, 409),
  });
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  expect(await screen.findByText("alice goes first this week")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Edit" }));
  const dialog = within(await screen.findByRole("dialog"));
  await userEvent.type(dialog.getByLabelText("Note"), ", bob next");
  await userEvent.click(dialog.getByRole("button", { name: "Save" }));
  expect(await dialog.findByText(/was changed meanwhile/)).toBeTruthy();
  expect(dialog.getByText(/copy your draft, then close and open the editor again/)).toBeTruthy();
  expect((dialog.getByLabelText("Note") as HTMLTextAreaElement).value).toBe("alice goes first this week, bob next");
  expect(writes.at(-1)).toEqual({ path: "PUT /api/admin/note", body: { note: "alice goes first this week, bob next", expected: "alice goes first this week" } });
  note = "";
});

/** The policy agent tab of a head with this sign-in to ChatGPT, which `routes` may change. */
async function planPage(chatgpt: Partial<Settings["chatgpt"]>, agent: Partial<Settings["agent"]>, routes: (settings: Settings) => Parameters<typeof serve>[0] = () => ({})) {
  const settings = defaults();
  Object.assign(settings.chatgpt, chatgpt);
  Object.assign(settings.agent, agent);
  const writes = serve(routes(settings), settings);
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  return { writes, page: await form("Model") };
}

test("signing in with ChatGPT: a new tab, the address of the page that does not load, and the plan is used once saved", async () => {
  const tab = { opener: window as unknown, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.fn(() => tab);
  vi.stubGlobal("open", open);
  const signInUrl = "https://auth.openai.com/api/accounts/authorize?state=s";
  const { writes, page } = await planPage({}, {}, (settings) => ({
    "POST /api/admin/chatgpt/sign-in": () => (Object.assign(settings.chatgpt, { signInUrl }), json({ url: signInUrl })),
    "POST /api/admin/chatgpt/callback": ({ address }) => {
      if (!address.includes("state=s")) return json({ error: "This address is from another sign-in." }, 400);
      Object.assign(settings.chatgpt, { state: "connected", email: "ada@example.com", since: 1, signInUrl: null });
      return json(settings);
    },
  }));
  await userEvent.selectOptions(page.getByLabelText("Provider"), "ChatGPT plan");
  expect(page.queryByLabelText("API key")).toBeNull();
  expect(page.queryByLabelText("Base URL")).toBeNull();
  expect(page.getByText(/shows a page that will not load. That is expected: copy its address and paste it here/)).toBeTruthy();
  expect(page.getByText(/do not allow making an account available to others.*For a team, use an API key/)).toBeTruthy();
  expect(page.queryByLabelText("Address of the page that does not load")).toBeNull();

  await userEvent.click(page.getByRole("button", { name: "Continue with ChatGPT" }));
  const field = await page.findByLabelText("Address of the page that does not load");
  expect(open).toHaveBeenCalledOnce();
  expect(tab.location.replace).toHaveBeenCalledWith(signInUrl);
  expect(tab.opener).toBeNull();
  expect(page.getByRole("link", { name: "Go on in ChatGPT" }).getAttribute("href")).toBe(signInUrl);

  // Enter ends the sign-in and does not save the settings around it.
  await userEvent.type(field, "http://127.0.0.1:18455/auth/callback?state=x{Enter}");
  expect((await page.findByRole("alert")).textContent).toContain("This address is from another sign-in.");
  await userEvent.clear(field);
  await userEvent.type(field, "http://127.0.0.1:18455/auth/callback?state=s");
  await userEvent.click(page.getByRole("button", { name: "Finish signing in" }));
  expect(await page.findByText("ada@example.com")).toBeTruthy();
  expect(page.queryByRole("alert")).toBeNull();
  expect(page.queryByRole("button", { name: "Continue with ChatGPT" })).toBeNull();
  expect(writes.map((w) => w.path)).toEqual(["POST /api/admin/chatgpt/sign-in", "POST /api/admin/chatgpt/callback", "POST /api/admin/chatgpt/callback"]);

  expect(page.getByText(/The agent is off: it has no API key/)).toBeTruthy();
  expect(page.getByText("Save to use the ChatGPT plan here.")).toBeTruthy();
  await userEvent.click(page.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("The agent is on. Using ChatGPT plan")).toBeTruthy();
  expect(writes.at(-1)!.body).toEqual({ provider: "chatgpt", model: null, maxSteps: 20, wakeMinutes: 10, baseURL: null, apiKey: null });
});

test("a sign-in that cannot begin closes the tab it opened", async () => {
  const tab = { opener: null, location: { replace: vi.fn() }, close: vi.fn() };
  vi.stubGlobal("open", () => tab);
  const { page } = await planPage({}, { provider: "chatgpt" }, () => ({ "POST /api/admin/chatgpt/sign-in": () => json({ error: "Sign out first." }, 400) }));
  await userEvent.click(page.getByRole("button", { name: "Continue with ChatGPT" }));
  expect(await screen.findByText("Sign out first.")).toBeTruthy();
  expect(tab.close).toHaveBeenCalledOnce();
  expect(tab.location.replace).not.toHaveBeenCalled();
});

test("a change to the ChatGPT plan says that the stored key is forgotten before it happens", async () => {
  const { writes, page } = await planPage({}, { apiKeySet: true, apiKeyHint: "****wxyz" });
  await userEvent.selectOptions(page.getByLabelText("Provider"), "ChatGPT plan");
  await userEvent.click(page.getByRole("button", { name: "Save" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/slaim forgets the one that is stored \(\*\*\*\*wxyz\)/)).toBeTruthy();
  expect(writes).toEqual([]);
  await userEvent.click(dialog.getByRole("button", { name: "Change and remove key" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0]!.body).toMatchObject({ provider: "chatgpt", apiKey: null, baseURL: null });
  expect(await screen.findByText(/The agent is off: nobody is signed in to ChatGPT/)).toBeTruthy();
});

test("a connected ChatGPT plan shows its account and use, and can be signed out", async () => {
  const { writes, page } = await planPage({ state: "connected", email: "ada@example.com", since: 1, restsUntil: Date.now() + 60_000, restReason: "OpenAI does not let slaim use this plan." }, { provider: "chatgpt" }, (settings) => ({
    "DELETE /api/admin/chatgpt": () => (Object.assign(settings.chatgpt, { state: "none", since: null, restsUntil: null, restReason: null }), json({ revoked: false })),
  }));
  expect(page.getByText("ada@example.com")).toBeTruthy();
  expect(page.getByRole("link", { name: "Manage usage" }).getAttribute("href")).toBe("https://chatgpt.com/settings/usage");
  expect(page.getByText(/OpenAI does not let slaim use this plan\. slaim leaves the plan alone until/)).toBeTruthy();

  await userEvent.click(page.getByRole("button", { name: "Sign out" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/The policy agent stops/)).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Sign out" }));
  expect(await page.findByText("OpenAI could not be told")).toBeTruthy();
  expect(writes).toEqual([{ path: "DELETE /api/admin/chatgpt", body: undefined }]);
  expect(page.getByText(/The agent is off: nobody is signed in to ChatGPT/)).toBeTruthy();
  expect(page.getByRole("button", { name: "Use another account" })).toBeTruthy();
});

test("a ChatGPT session that has ended asks to sign in again", async () => {
  vi.stubGlobal("open", () => null); // the browser lets no page open a tab
  const { writes, page } = await planPage({ state: "expired", email: "ada@example.com", since: 1 }, { provider: "chatgpt" }, (settings) => ({
    "POST /api/admin/chatgpt/sign-in": () => (Object.assign(settings.chatgpt, { signInUrl: "https://auth.openai.com/x" }), json({ url: "https://auth.openai.com/x" })),
  }));
  expect(page.getByText(/OpenAI has ended the session of ada@example.com/)).toBeTruthy();
  await userEvent.click(page.getByRole("button", { name: "Sign in again" }));
  expect((await page.findByRole("link", { name: "Go on in ChatGPT" })).getAttribute("href")).toBe("https://auth.openai.com/x");
  await userEvent.click(page.getByRole("button", { name: "Use another account" }));
  await waitFor(() => expect(writes.map((w) => w.body)).toEqual([{ newAccount: false }, { newAccount: true }]));
});
