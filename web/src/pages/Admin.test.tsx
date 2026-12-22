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
});

/** A head that keeps settings as the real one does: the key goes in and never comes out. */
function serve(routes: Record<string, () => Response> = {}) {
  const settings = defaults();
  const writes: { path: string; body: any }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method} ${String(input)}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method !== "GET") writes.push({ path: key, body });
    if (routes[key]) return routes[key]();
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
