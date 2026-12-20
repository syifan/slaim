import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import type { AgentRequest, Message, User } from "../api/types.ts";
import { RequestDetail } from "../pages/RequestDetail.tsx";
import { fakeFetch, renderApp } from "../test/render.tsx";

const user = (login: string, isAdmin = false): User => ({ login, isAdmin, quotaCores: null, createdAt: 0 });
const message = (id: number, m: Partial<Message>): Message => ({ id, requestId: 5, jobId: null, author: "alice", token: null, text: `text ${id}`, question: false, runId: null, at: 1_800_000_000_000, ...m });
const request = (r: Partial<AgentRequest> = {}): AgentRequest => ({
  id: 5, user: "alice", text: "keep off m1 at night", status: "open", resolution: null, runId: null, createdAt: 1_800_000_000_000, resolvedAt: null, endsAt: null, endedAt: null, endReason: null,
  messages: 2, awaitingReply: true, ...r,
});
const MESSAGES = "GET /api/messages?request=5&limit=10000";
const POST = "POST /api/requests/5/messages";
const open = (me: User) => renderApp(<RequestDetail id="5" me={me} agentEnabled />, "/agent/requests/5");

test("shows who said what, from where, and which question waits for a reply; the reply is sent, and new messages appear", async () => {
  const sent = vi.fn();
  const said = [message(1, { token: "my agent" }), message(2, { author: null, runId: 9, question: true, text: "Which night?" })];
  const routes: Parameters<typeof fakeFetch>[0] = {
    "GET /api/requests/5": { body: request() },
    [MESSAGES]: { body: said },
    [POST]: { status: 409, body: { error: "a person must go on" } },
  };
  const answer = fakeFetch(routes);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" && sent(JSON.parse(String(init.body))), answer(input, init)));
  const { queryClient } = open(user("Alice"));
  expect(await screen.findByText("keep off m1 at night")).toBeTruthy();
  expect(await screen.findByText(/^alice via token “my agent”/)).toBeTruthy();
  expect(screen.getByRole("link", { name: "run #9" }).getAttribute("href")).toBe("/agent/runs/9");
  expect(screen.getByText("question, waits for a reply")).toBeTruthy();

  await userEvent.type(screen.getByLabelText("Message"), "tonight");
  await userEvent.click(screen.getByRole("button", { name: "Reply" }));
  expect(await screen.findByText("a person must go on")).toBeTruthy(); // refused: in place, and nothing typed is lost
  expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("tonight");

  routes[POST] = { status: 201, body: message(3, {}) };
  await userEvent.click(screen.getByRole("button", { name: "Reply" }));
  await waitFor(() => expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(""));
  expect(sent).toHaveBeenLastCalledWith({ text: "tonight" });

  routes["GET /api/requests/5"] = { body: request({ awaitingReply: false, status: "lasting", resolution: "Done so." }) };
  routes[MESSAGES] = { body: [...said, message(3, { text: "tonight" }), message(4, { author: null, text: "Kept off." })] };
  await queryClient.invalidateQueries();
  expect(await screen.findByText("Kept off.")).toBeTruthy();
  expect(await screen.findByText("in force")).toBeTruthy();
  expect(screen.getByText("Done so.")).toBeTruthy();
  expect(screen.getByText("question")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Withdraw request 5" })).toBeTruthy();
});

test("takes no typing while a message is being sent, as the field is cleared after it", async () => {
  let done = () => {};
  const sending = new Promise<void>((resolve) => (done = resolve));
  const answer = fakeFetch({ "GET /api/requests/5": { body: request() }, [MESSAGES]: { body: [] }, [POST]: { status: 201, body: message(3, {}) } });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" && (await sending), answer(input, init)));
  open(user("alice"));
  const field = (await screen.findByLabelText("Message")) as HTMLTextAreaElement;
  await userEvent.type(field, "tonight");
  await userEvent.click(screen.getByRole("button", { name: "Reply" }));
  await userEvent.type(field, " and tomorrow");
  expect(field.value).toBe("tonight");
  done();
  await waitFor(() => expect(field.value).toBe(""));
  await userEvent.type(field, "and tomorrow");
  expect(field.value).toBe("and tomorrow");
});

test("only its user and admins may write, and nobody once it is over", async () => {
  const routes: Parameters<typeof fakeFetch>[0] = { "GET /api/requests/5": { body: request() }, [MESSAGES]: { body: [] } };
  vi.stubGlobal("fetch", fakeFetch(routes));
  const bob = open(user("bob"));
  expect(await screen.findByText("keep off m1 at night")).toBeTruthy();
  expect(screen.queryByLabelText("Message")).toBeNull();
  bob.unmount();
  const admin = open(user("root", true));
  expect(await screen.findByLabelText("Message")).toBeTruthy();
  admin.unmount();
  routes["GET /api/requests/5"] = { body: request({ status: "withdrawn", awaitingReply: false, endedAt: 1_800_000_000_000, endReason: "withdrawn by alice" }) };
  open(user("alice"));
  expect(await screen.findByText(/^This request is over/)).toBeTruthy();
  expect(screen.getByText(/: withdrawn by alice$/)).toBeTruthy();
  expect(screen.queryByLabelText("Message")).toBeNull();
});
