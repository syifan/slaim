import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { Route } from "wouter";
import type { Message, Session, User } from "../api/types.ts";
import { SessionDetail } from "../pages/SessionDetail.tsx";
import { fakeFetch, renderApp } from "../test/render.tsx";

const user = (login: string, isAdmin = false): User => ({ login, isAdmin, quotaCores: null, createdAt: 0 });
const message = (id: number, m: Partial<Message>): Message => ({ id, sessionId: 5, author: "alice", token: null, text: `text ${id}`, question: false, runId: null, at: 1_800_000_000_000, ...m });
const session = (r: Partial<Session> = {}): Session => ({
  id: 5, user: "alice", jobId: null, text: "keep off m1 at night", status: "open", resolution: null, runId: null, createdAt: 1_800_000_000_000, resolvedAt: null, endsAt: null, endedAt: null, endReason: null,
  messages: 3, awaitingReply: true, ...r,
});
const MESSAGES = "GET /api/messages?session=5&limit=10000";
const POST = "POST /api/sessions/5/messages";
const SESSION = "GET /api/sessions/5";
const open = (me: User) => renderApp(<SessionDetail id="5" me={me} agentEnabled />, "/agent/sessions/5");
/** What the user started it with: its first message. */
const first = message(1, { text: "keep off m1 at night" });

test("shows who said what, from where, and which question waits for a reply; the reply is sent, and new messages appear", async () => {
  const sent = vi.fn();
  const said = [first, message(2, { token: "my agent" }), message(3, { author: null, runId: 9, question: true, text: "Which night?" })];
  const routes: Parameters<typeof fakeFetch>[0] = {
    [SESSION]: { body: session() },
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

  routes[POST] = { status: 201, body: message(4, {}) };
  await userEvent.click(screen.getByRole("button", { name: "Reply" }));
  await waitFor(() => expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe(""));
  expect(sent).toHaveBeenLastCalledWith({ text: "tonight" });

  routes[SESSION] = { body: session({ awaitingReply: false, status: "lasting", resolution: "Done so." }) };
  routes[MESSAGES] = { body: [...said, message(4, { text: "tonight" }), message(5, { author: null, text: "Kept off." })] };
  await queryClient.invalidateQueries();
  expect(await screen.findByText("Kept off.")).toBeTruthy();
  expect(await screen.findByText("in force")).toBeTruthy();
  expect(screen.getByText("Done so.")).toBeTruthy();
  expect(screen.getByText("question")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Withdraw session 5" })).toBeTruthy();
});

test("takes no typing while a message is being sent, as the field is cleared after it", async () => {
  let done = () => {};
  const sending = new Promise<void>((resolve) => (done = resolve));
  const answer = fakeFetch({ [SESSION]: { body: session() }, [MESSAGES]: { body: [first] }, [POST]: { status: 201, body: message(3, {}) } });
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
  const routes: Parameters<typeof fakeFetch>[0] = { [SESSION]: { body: session() }, [MESSAGES]: { body: [first] } };
  vi.stubGlobal("fetch", fakeFetch(routes));
  const bob = open(user("bob"));
  expect(await screen.findByText("keep off m1 at night")).toBeTruthy();
  expect(screen.queryByLabelText("Message")).toBeNull();
  bob.unmount();
  const admin = open(user("root", true));
  expect(await screen.findByLabelText("Message")).toBeTruthy();
  admin.unmount();
  routes[SESSION] = { body: session({ status: "withdrawn", awaitingReply: false, endedAt: 1_800_000_000_000, endReason: "withdrawn by alice" }) };
  open(user("alice"));
  expect(await screen.findByText(/^This session is over/)).toBeTruthy();
  expect(screen.getByText(/: withdrawn by alice$/)).toBeTruthy();
  expect(screen.queryByLabelText("Message")).toBeNull();
});

test("a job's session is shown on the job's page", async () => {
  vi.stubGlobal("fetch", fakeFetch({ [SESSION]: { body: session({ jobId: 7, status: null }) } }));
  renderApp(<><Route path="/agent/sessions/:id">{({ id }) => <SessionDetail id={id} me={user("alice")} agentEnabled />}</Route><Route path="/jobs/:id">{({ id }) => <p>job {id}</p>}</Route></>, "/agent/sessions/5");
  expect(await screen.findByText("job 7")).toBeTruthy();
});
