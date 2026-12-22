import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { setToken } from "../api/client.ts";
import type { AgentModel, AuditEntry, Settings } from "../api/types.ts";
import { renderApp } from "../test/render.tsx";
import { Admin } from "./Admin.tsx";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const defaults = (): Settings => ({
  ssh: { user: "slaim", workDir: "slaim", extraArgs: [] },
  monitor: { pollIntervalSeconds: 10, unreachableAfterPolls: 3, longWaitMinutes: 60, reprobeMinutes: 5 },
  agent: { maxSteps: 20, wakeMinutes: 10 },
  agentModels: [],
  chatgpt: { state: "none", email: null, since: null, restsUntil: null, restReason: null, signInUrl: null },
});

const MODELS = "/api/admin/settings/agentModels";

/** A head that keeps settings as the real one does: a key goes in and never comes out. */
function serve(routes: Record<string, (body: any) => Response> = {}, settings = defaults()) {
  const writes: { path: string; body: any }[] = [];
  let lastId = Math.max(0, ...settings.agentModels.map((m) => m.id));
  const stored = (id: number, { apiKey, ...rest }: any, hint: string | null = null): AgentModel => ({ id, ...rest, apiKeyHint: apiKey ? `****${apiKey.slice(-4)}` : hint });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const key = `${init?.method} ${String(input)}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (init?.method !== "GET") writes.push({ path: key, body });
    if (routes[key]) return routes[key](body);
    const models = settings.agentModels;
    const id = Number(key.match(/agentModels\/(\d+)$/)?.[1]);
    if (key === `POST ${MODELS}`) return json(Object.assign(settings, { agentModels: [...models, stored(++lastId, body)] }), 201);
    if (key === `PUT ${MODELS}`) return json(Object.assign(settings, { agentModels: body.ids.map((i: number) => models.find((m) => m.id === i)) }));
    if (key === `PUT ${MODELS}/${id}`) return json(Object.assign(settings, { agentModels: models.map((m) => (m.id === id ? stored(id, body, body.provider === "chatgpt" ? null : m.apiKeyHint) : m)) }));
    // The sign-in goes with the last model on the subscription.
    if (key === `DELETE ${MODELS}/${id}` && !models.some((m) => m.provider === "chatgpt" && m.id !== id)) Object.assign(settings.chatgpt, { state: "none", since: null });
    if (key === `DELETE ${MODELS}/${id}`) return json(Object.assign(settings, { agentModels: models.filter((m) => m.id !== id) }));
    const section = key.match(/^PUT \/api\/admin\/settings\/(ssh|monitor|agent)$/)?.[1] as "ssh" | "monitor" | "agent" | undefined;
    if (section) return json(Object.assign(settings, { [section]: { ...settings[section], ...body } }));
    if (key === "GET /api/admin/settings") return json(settings);
    if (key === "GET /api/admin/users") return json([{ login: "admin", isAdmin: true, createdAt: 1 }]);
    if (key === "GET /api/note") return json({ note: "" });
    return json({ error: "not found" }, 404);
  });
  setToken("secret");
  return writes;
}

const openTab = async (name: string) => userEvent.click(await screen.findByRole("tab", { name }));
const click = async (name: string | RegExp) => userEvent.click(await screen.findByRole("button", { name }));
/** The open form of a new model, or of the one at this place. */
const form = async (name = "New model") => within(await screen.findByRole("form", { name }));

const OPENAI: AgentModel = { id: 1, provider: "openai", apiKeyHint: "****abcd" };
const CLAUDE: AgentModel = { id: 2, provider: "anthropic", model: "some-claude", baseURL: "https://proxy.test/v1", apiKeyHint: "****wxyz" };
const PLAN: AgentModel = { id: 3, provider: "chatgpt", apiKeyHint: null };

/** The policy agent tab of a head with these models and this sign-in to ChatGPT, which `routes` may change. */
async function agentPage(agentModels: AgentModel[], chatgpt: Partial<Settings["chatgpt"]> = {}, routes: (settings: Settings) => Parameters<typeof serve>[0] = () => ({})) {
  const settings = { ...defaults(), agentModels };
  Object.assign(settings.chatgpt, chatgpt);
  const writes = serve(routes(settings), settings);
  renderApp(<Admin />, "/admin");
  await openTab("Policy agent");
  await screen.findByText(/^The agent is o(n|ff)/);
  return writes;
}
/** The names of the models in the list, as shown. */
const listed = () => within(screen.getByRole("list")).getAllByRole("listitem").map((li) => li.querySelector("p")!.textContent);

test("the console has a tab per area and opens on the users", async () => {
  serve();
  renderApp(<Admin />, "/admin");
  expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["Users", "Scheduler", "Policy agent", "Monitor", "SSH defaults", "Audit log"]);
  expect(await screen.findByText("admin")).toBeTruthy();
});

test("the open tab is in the address, and stays open when the page is loaded again", async () => {
  serve();
  const { unmount, address } = renderApp(<Admin />, "/admin?tab=nonsense");
  expect(await screen.findByText("admin")).toBeTruthy();
  await openTab("Policy agent");
  expect(await screen.findByText(/^The agent is off/)).toBeTruthy();
  expect(address()).toBe("/admin?tab=agent");
  unmount();
  renderApp(<Admin />, "/admin?tab=agent");
  expect(await screen.findByText(/^The agent is off/)).toBeTruthy();
  await openTab("Users");
  expect(await screen.findByText("admin")).toBeTruthy();
});

test("models are added at the end, and the key that was typed never comes back", async () => {
  const writes = await agentPage([]);
  expect(screen.getByText(/The agent is off: it has no model/)).toBeTruthy();
  expect(screen.getByText(/tries them from the top down: if a run fails with one, the next takes over at once\. If all fail, it starts again at the top after a pause/)).toBeTruthy();
  expect(screen.queryByRole("list")).toBeNull();

  await click("Add model");
  await userEvent.type((await form()).getByLabelText("API key"), "sk-secret-key-wxyz");
  await userEvent.click((await form()).getByRole("button", { name: "Add" }));
  expect(await screen.findByText("The agent is on.")).toBeTruthy();
  expect(screen.getByText("API key ****wxyz")).toBeTruthy();
  expect(screen.queryByRole("form", { name: "New model" })).toBeNull();
  expect(document.body.innerHTML).not.toContain("sk-secret-key-wxyz");

  await click("Add model");
  expect(((await form()).getByLabelText("API key") as HTMLInputElement).value).toBe("");
  await userEvent.selectOptions((await form()).getByLabelText("Provider"), "Anthropic API");
  await userEvent.type((await form()).getByLabelText("Model"), "some-claude");
  await userEvent.type((await form()).getByLabelText("Base URL"), "https://proxy.test/v1");
  await userEvent.type((await form()).getByLabelText("API key"), "sk-ant-key-efgh");
  await userEvent.click((await form()).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(listed()).toEqual(["1. OpenAI-compatible API · gpt-6.2-sol", "2. Anthropic API · some-claude"]));
  expect(screen.getByText("API key ****efgh, at https://proxy.test/v1")).toBeTruthy();
  expect(writes).toEqual([
    { path: `POST ${MODELS}`, body: { provider: "openai", apiKey: "sk-secret-key-wxyz" } },
    { path: `POST ${MODELS}`, body: { provider: "anthropic", model: "some-claude", baseURL: "https://proxy.test/v1", apiKey: "sk-ant-key-efgh" } },
  ]);
});

test("a refused model stays in its form, with the server's reason", async () => {
  await agentPage([], {}, () => ({ [`POST ${MODELS}`]: () => json({ error: "an API key is needed" }, 400) }));
  await click("Add model");
  await userEvent.type((await form()).getByLabelText("Model"), "some-model");
  await userEvent.click((await form()).getByRole("button", { name: "Add" }));
  expect(await screen.findByText("an API key is needed")).toBeTruthy();
  expect(((await form()).getByLabelText("Model") as HTMLInputElement).value).toBe("some-model");
  await userEvent.click((await form()).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("form", { name: "New model" })).toBeNull();
});

test("models are moved up and down, which the ends of the list limit", async () => {
  const writes = await agentPage([OPENAI, CLAUDE, PLAN], { state: "connected" });
  const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
  expect(["Move model 1 up", "Move model 1 down", "Move model 3 up", "Move model 3 down"].map((name) => button(name).disabled)).toEqual([true, false, false, true]);
  await click("Move model 3 up");
  await waitFor(() => expect(listed()).toEqual(["1. OpenAI-compatible API · gpt-6.2-sol", "2. ChatGPT subscription · gpt-6.2-sol", "3. Anthropic API · some-claude"]));
  await click("Move model 1 down");
  await waitFor(() => expect(listed()).toEqual(["1. ChatGPT subscription · gpt-6.2-sol", "2. OpenAI-compatible API · gpt-6.2-sol", "3. Anthropic API · some-claude"]));
  expect(writes).toEqual([{ path: `PUT ${MODELS}`, body: { ids: [1, 3, 2] } }, { path: `PUT ${MODELS}`, body: { ids: [3, 1, 2] } }]);
});

test("a move that comes too late is reported, and the list is read again", async () => {
  await agentPage([OPENAI, CLAUDE], {}, (settings) => ({ [`PUT ${MODELS}`]: () => ((settings.agentModels = [CLAUDE]), json({ error: "models were added or removed meanwhile" }, 409)) }));
  await click("Move model 2 up");
  expect(await screen.findByText("models were added or removed meanwhile")).toBeTruthy();
  await waitFor(() => expect(listed()).toEqual(["1. Anthropic API · some-claude"]));
});

test("an edit keeps the key, unless the provider or base URL changes", async () => {
  const writes = await agentPage([OPENAI, CLAUDE]);
  await click("Edit model 2");
  const page = await form("Model 2");
  const key = () => page.getByLabelText("API key") as HTMLInputElement;
  expect((page.getByLabelText("Model") as HTMLInputElement).value).toBe("some-claude");
  expect([key().value, key().placeholder]).toEqual(["", "leave empty to keep the current key"]);
  await userEvent.clear(page.getByLabelText("Base URL"));
  expect(key().placeholder).toBe("enter it again for another provider or base URL");
  await userEvent.type(page.getByLabelText("Base URL"), "https://proxy.test/v1");
  expect(key().placeholder).toBe("leave empty to keep the current key");
  await userEvent.type(page.getByLabelText("Model"), "-2");
  await userEvent.click(page.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(listed()).toEqual(["1. OpenAI-compatible API · gpt-6.2-sol", "2. Anthropic API · some-claude-2"]));
  expect(writes).toEqual([{ path: `PUT ${MODELS}/2`, body: { provider: "anthropic", model: "some-claude-2", baseURL: "https://proxy.test/v1" } }]);
  expect(screen.getByText(/API key \*\*\*\*wxyz/)).toBeTruthy();
});

test("a typed key is dropped when the provider changes, also by way of the ChatGPT subscription, but not when the base URL does", async () => {
  const writes = await agentPage([]);
  await click("Add model");
  const page = await form();
  const key = () => (page.getByLabelText("API key") as HTMLInputElement).value;
  const choose = (provider: string) => userEvent.selectOptions(page.getByLabelText("Provider"), provider);
  await userEvent.type(page.getByLabelText("API key"), "sk-for-openai");
  await choose("Anthropic API");
  expect(key()).toBe("");
  await userEvent.type(page.getByLabelText("API key"), "sk-for-anthropic");
  await choose("ChatGPT subscription");
  await choose("OpenAI-compatible API");
  expect(key()).toBe("");
  await userEvent.click(page.getByRole("button", { name: "Add" }));
  await waitFor(() => expect(writes).toEqual([{ path: `POST ${MODELS}`, body: { provider: "openai" } }]));

  await click("Add model");
  await userEvent.type((await form()).getByLabelText("API key"), "sk-for-the-proxy");
  await userEvent.type((await form()).getByLabelText("Base URL"), "https://proxy.test/v1");
  await userEvent.click((await form()).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(writes[1]).toEqual({ path: `POST ${MODELS}`, body: { provider: "openai", baseURL: "https://proxy.test/v1", apiKey: "sk-for-the-proxy" } }));
});

test("removing a model says what follows, above all if it is the last that can be used", async () => {
  const writes = await agentPage([OPENAI, CLAUDE, PLAN]); // nobody is signed in to ChatGPT
  await click("Remove model 1");
  let dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/The policy agent goes on with the other models\. slaim forgets the API key \(\*\*\*\*abcd\)/)).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(listed()).toEqual(["1. Anthropic API · some-claude", "2. ChatGPT subscription · gpt-6.2-sol"]));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

  await click("Remove model 1");
  dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/The policy agent stops: .*The global queue stands still, so new tasks wait there, while tasks already in machines' queues still start/)).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
  expect(await screen.findByText(/The agent is off: nobody is signed in to ChatGPT/)).toBeTruthy();
  expect(writes.map((w) => w.path)).toEqual([`DELETE ${MODELS}/1`, `DELETE ${MODELS}/2`]);
});

test("a connection test reports the model's answer or the error, next to the model", async () => {
  let outcome: unknown = { ok: false, error: "401 incorrect API key" };
  await agentPage([OPENAI, CLAUDE], {}, () => ({ [`POST ${MODELS}/2/test`]: () => json(outcome) }));
  const second = within(screen.getAllByRole("listitem")[1]!);
  await click("Test connection of model 2");
  expect((await second.findByRole("alert")).textContent).toContain("401 incorrect API key");
  outcome = { ok: true };
  await click("Test connection of model 2");
  expect(await second.findByText("The model answered")).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("the settings of the agent's runs are saved when their field is left", async () => {
  const writes = await agentPage([OPENAI]);
  const minutes = screen.getByLabelText(/Minutes between routine runs/) as HTMLInputElement;
  expect([minutes.value, (screen.getByLabelText(/Maximum steps per run/) as HTMLInputElement).value]).toEqual(["10", "20"]);
  await userEvent.clear(minutes);
  await userEvent.type(minutes, "2.5{Enter}");
  await waitFor(() => expect(writes).toEqual([{ path: "PUT /api/admin/settings/agent", body: { wakeMinutes: 2.5 } }]));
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
    { id: 2, at: 1_800_000_000_000, user: "carol", key: "agentModels.1 (openai).apiKey", oldValue: "(not set)", newValue: "****abcd" },
    { id: 1, at: 1_800_000_000_000, user: "admin", key: "monitor.pollIntervalSeconds", oldValue: "10", newValue: "30" },
  ];
  serve({ "GET /api/admin/audit": () => json(entries) });
  renderApp(<Admin />, "/admin");
  await openTab("Audit log");
  expect(await screen.findByText("agentModels.1 (openai).apiKey")).toBeTruthy();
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

/** Signing in as OpenAI and the head do it, up to the address that ends it. */
const SIGN_IN_URL = "https://auth.openai.com/api/accounts/authorize?state=s";
const ADDRESS = "http://127.0.0.1:18455/auth/callback?state=s";
const signingIn = (settings: Settings): Parameters<typeof serve>[0] => ({
  "POST /api/admin/chatgpt/sign-in": () => (Object.assign(settings.chatgpt, { signInUrl: SIGN_IN_URL }), json({ url: SIGN_IN_URL })),
  "POST /api/admin/chatgpt/callback": ({ address }) => {
    if (address !== ADDRESS) return json({ error: "This address is from another sign-in." }, 400);
    Object.assign(settings.chatgpt, { state: "connected", email: "ada@example.com", since: 1, signInUrl: null });
    if (!settings.agentModels.some((m) => m.provider === "chatgpt")) settings.agentModels = [...settings.agentModels, PLAN];
    return json(settings);
  },
});

test("to sign in with ChatGPT is to add the subscription: a new tab, then the address of the page that does not load", async () => {
  const tab = { opener: window as unknown, location: { replace: vi.fn() }, close: vi.fn() };
  const open = vi.fn(() => tab);
  vi.stubGlobal("open", open);
  const writes = await agentPage([OPENAI], {}, signingIn);
  await click("Add model");
  const page = await form();
  await userEvent.selectOptions(page.getByLabelText("Provider"), "ChatGPT subscription");
  for (const field of ["Model", "API key", "Base URL"]) expect(page.queryByLabelText(field)).toBeNull();
  expect(page.queryByRole("button", { name: "Add" })).toBeNull();
  expect(page.getByText(/shows a page that will not load. That is expected: copy its address and paste it here/)).toBeTruthy();
  expect(page.getByText(/do not allow making an account available to others.*For a team, use an API key/)).toBeTruthy();
  expect(page.queryByLabelText("Address of the page that does not load")).toBeNull();

  await userEvent.click(page.getByRole("button", { name: "Continue with ChatGPT" }));
  const field = await page.findByLabelText("Address of the page that does not load");
  expect(open).toHaveBeenCalledOnce();
  expect(tab.location.replace).toHaveBeenCalledWith(SIGN_IN_URL);
  expect(tab.opener).toBeNull();
  expect(page.getByRole("link", { name: "Go on in ChatGPT" }).getAttribute("href")).toBe(SIGN_IN_URL);

  // Enter ends the sign-in and does not save the model around it.
  await userEvent.type(field, "http://127.0.0.1:18455/auth/callback?state=x{Enter}");
  expect((await page.findByRole("alert")).textContent).toContain("This address is from another sign-in.");
  await userEvent.clear(field);
  await userEvent.type(field, ADDRESS);
  await userEvent.click(page.getByRole("button", { name: "Finish signing in" }));
  await waitFor(() => expect(listed()).toEqual(["1. OpenAI-compatible API · gpt-6.2-sol", "2. ChatGPT subscription · gpt-6.2-sol"]));
  expect(screen.queryByRole("form", { name: "New model" })).toBeNull();
  expect(within(screen.getAllByRole("listitem")[1]!).getByText("ada@example.com")).toBeTruthy();
  expect(writes.map((w) => w.path)).toEqual(["POST /api/admin/chatgpt/sign-in", "POST /api/admin/chatgpt/callback", "POST /api/admin/chatgpt/callback"]);
});

test("a sign-in goes on where it was if the page is loaded again meanwhile", async () => {
  const settings = { ...defaults(), agentModels: [OPENAI] };
  settings.chatgpt.signInUrl = SIGN_IN_URL;
  serve(signingIn(settings), settings);
  renderApp(<Admin />, "/admin?tab=agent"); // the address keeps the open tab
  await userEvent.type((await form()).getByLabelText("Address of the page that does not load"), `${ADDRESS}{Enter}`);
  await waitFor(() => expect(listed()).toHaveLength(2));
  expect(screen.queryByRole("form", { name: "New model" })).toBeNull();
});

test("the sign-in to ChatGPT is shown once, with the first model that uses it", async () => {
  const writes = await agentPage([PLAN, { ...PLAN, id: 4, model: "gpt-6.1-sol" }], { state: "connected", email: "ada@example.com", since: 1 });
  const [first, second] = screen.getAllByRole("listitem").map((li) => within(li));
  expect(first!.getByText("ada@example.com")).toBeTruthy();
  expect(second!.getByText("It uses the same ChatGPT account.")).toBeTruthy();
  await click("Add model");
  await userEvent.selectOptions((await form()).getByLabelText("Provider"), "ChatGPT subscription");
  await userEvent.type((await form()).getByLabelText("Model"), "gpt-6-sol");
  await userEvent.click((await form()).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(writes).toEqual([{ path: `POST ${MODELS}`, body: { provider: "chatgpt", model: "gpt-6-sol" } }]));
  expect(screen.getAllByText("ada@example.com")).toHaveLength(1);
});

test("while a model on the subscription waits for the sign-in, which is in the list, no other one can be added", async () => {
  await agentPage([OPENAI, PLAN]);
  expect(within(screen.getAllByRole("listitem")[1]!).getByRole("button", { name: "Continue with ChatGPT" })).toBeTruthy();
  await click("Add model");
  expect(within((await form()).getByLabelText("Provider")).getAllByRole("option").map((o) => o.textContent)).toEqual(["OpenAI-compatible API", "Anthropic API"]);
});

test("the subscription can be added without a new sign-in if somebody is signed in already", async () => {
  const writes = await agentPage([OPENAI], { state: "connected", email: "ada@example.com", since: 1 });
  await click("Add model");
  await userEvent.selectOptions((await form()).getByLabelText("Provider"), "ChatGPT subscription");
  expect((await form()).queryByRole("button", { name: "Continue with ChatGPT" })).toBeNull();
  await userEvent.click((await form()).getByRole("button", { name: "Add" }));
  await waitFor(() => expect(writes).toEqual([{ path: `POST ${MODELS}`, body: { provider: "chatgpt" } }]));
  expect(await screen.findByText("ada@example.com")).toBeTruthy();
});

test("a sign-in that cannot begin closes the tab it opened", async () => {
  const tab = { opener: null, location: { replace: vi.fn() }, close: vi.fn() };
  vi.stubGlobal("open", () => tab);
  await agentPage([PLAN], {}, () => ({ "POST /api/admin/chatgpt/sign-in": () => json({ error: "Sign out first." }, 400) }));
  await click("Continue with ChatGPT");
  expect(await screen.findByText("Sign out first.")).toBeTruthy();
  expect(tab.close).toHaveBeenCalledOnce();
  expect(tab.location.replace).not.toHaveBeenCalled();
});

test("no edit changes a model to the ChatGPT subscription or from it", async () => {
  const writes = await agentPage([OPENAI, PLAN], { state: "connected", email: "ada@example.com", since: 1 });
  const providers = async (name: string) => within((await form(name)).getByLabelText("Provider")).getAllByRole("option").map((o) => o.textContent);
  await click("Edit model 1");
  expect(await providers("Model 1")).toEqual(["OpenAI-compatible API", "Anthropic API"]);
  await click("Edit model 2");
  expect(await providers("Model 2")).toEqual(["ChatGPT subscription"]);
  await userEvent.type((await form("Model 2")).getByLabelText("Model"), "gpt-6.1-sol");
  await userEvent.click((await form("Model 2")).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(writes).toEqual([{ path: `PUT ${MODELS}/3`, body: { provider: "chatgpt", model: "gpt-6.1-sol" } }]));
});

test("the subscription shows its account and use, and to remove it is to sign out", async () => {
  const writes = await agentPage([PLAN], { state: "connected", email: "ada@example.com", since: 1, restsUntil: Date.now() + 60_000, restReason: "OpenAI does not let slaim use this subscription." }, (settings) => ({
    [`DELETE ${MODELS}/3`]: () => (Object.assign(settings.chatgpt, { state: "none", since: null, restsUntil: null, restReason: null }), (settings.agentModels = []), json({ ...settings, revoked: false })),
  }));
  expect(screen.getByText("ada@example.com")).toBeTruthy();
  expect(screen.getByRole("link", { name: "Manage usage" }).getAttribute("href")).toBe("https://chatgpt.com/settings/usage");
  expect(screen.getByText(/OpenAI does not let slaim use this subscription\. slaim leaves it alone until/)).toBeTruthy();

  await click("Remove model 1");
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/The policy agent stops: .* slaim signs out of ChatGPT\.$/)).toBeTruthy();
  await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
  expect(await screen.findByText("OpenAI could not be told")).toBeTruthy();
  expect(screen.getByText(/The agent is off: it has no model/)).toBeTruthy();
  expect(writes).toEqual([{ path: `DELETE ${MODELS}/3`, body: undefined }]);

  // The next sign-in may be with another account.
  await click("Add model");
  await userEvent.selectOptions((await form()).getByLabelText("Provider"), "ChatGPT subscription");
  expect((await form()).getByRole("button", { name: "Use another account" })).toBeTruthy();
});

test("a ChatGPT session that has ended asks to sign in again", async () => {
  vi.stubGlobal("open", () => null); // the browser lets no page open a tab
  const writes = await agentPage([PLAN], { state: "expired", email: "ada@example.com", since: 1 }, signingIn);
  expect(screen.getByText(/OpenAI has ended the session of ada@example.com/)).toBeTruthy();
  await click("Sign in again");
  expect((await screen.findByRole("link", { name: "Go on in ChatGPT" })).getAttribute("href")).toBe(SIGN_IN_URL);
  await click("Use another account");
  await waitFor(() => expect(writes.map((w) => w.body)).toEqual([{ newAccount: false }, { newAccount: true }]));
});
