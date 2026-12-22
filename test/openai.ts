/** A stand-in for OpenAI: the sign-in with ChatGPT and the Responses API, as far as slaim uses them. */
import { createHash } from "node:crypto";
import { SignJWT, exportJWK, generateKeyPair } from "jose";

const AUTH = "https://auth.openai.com";
const ACCOUNTS = `${AUTH}/api/accounts`;
export const AUTHORIZE = `${ACCOUNTS}/authorize`;
export const TOKEN = `${ACCOUNTS}/oauth/token`;
export const REVOKE = `${ACCOUNTS}/oauth/revoke`;
export const RESPONSES = "https://api.openai.com/v1/responses";
const PLAN = "chatgpt.tokens.use.direct";

const signing = await generateKeyPair("RS256", { extractable: true });
export const otherKey = (await generateKeyPair("RS256")).privateKey;
const jwks = { keys: [{ ...(await exportJWK(signing.publicKey)), kid: "test", alg: "RS256", use: "sig" }] };

type Event = { type: string } & Record<string, unknown>;

/** What the model does in one answer: thinks, calls tools, says something. */
export const thought = (id: string, text: string, encrypted: string): Event[] => [
  { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id, encrypted_content: "not yet complete" } },
  { type: "response.reasoning_summary_part.added", item_id: id, summary_index: 0 },
  ...[text.slice(0, 5), text.slice(5)].map((delta) => ({ type: "response.reasoning_summary_text.delta", item_id: id, summary_index: 0, delta })),
  { type: "response.reasoning_summary_part.done", item_id: id, summary_index: 0 },
  { type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id, encrypted_content: encrypted } },
];
export const toolCall = (callId: string, name: string, input: unknown): Event[] => {
  const item = { type: "function_call", id: `fc_${callId}`, call_id: callId, name, namespace: "slaim" };
  return [
    { type: "response.output_item.added", output_index: 1, item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 1, delta: JSON.stringify(input) },
    { type: "response.output_item.done", output_index: 1, item: { ...item, arguments: JSON.stringify(input), status: "completed" } },
  ];
};
export const text = (id: string, said: string): Event[] => [
  { type: "response.output_item.added", output_index: 2, item: { type: "message", id } },
  ...[said.slice(0, 4), said.slice(4)].map((delta) => ({ type: "response.output_text.delta", item_id: id, delta })),
  { type: "response.output_item.done", output_index: 2, item: { type: "message", id } },
];
const usage = { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 10, output_tokens_details: { reasoning_tokens: 4 } };
const begin: Event = { type: "response.created", response: { id: "resp_1", created_at: 1_700_000_000, model: "gpt-6.2-sol" } };
export const completed: Event = { type: "response.completed", response: { usage } };
export const incomplete = (reason?: string): Event => ({ type: "response.incomplete", response: { incomplete_details: reason ? { reason } : null, usage } });
export const failed = (code: string, message: string): Event => ({ type: "response.failed", sequence_number: 9, response: { error: { code, message }, usage: null } });
/** A streamed answer of these events; without a last one such as `completed` it breaks off. */
export const stream = (...events: Event[]): Response =>
  new Response([begin, ...events].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
export const says = (said: string): Response => stream(...text("msg_1", said), completed);

export const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const limitReached = (): Response => json(429, { error: { message: "Usage limit exceeded.", type: "usage_limit", code: "subscription_sharing_usage_limit_exceeded", param: null } });

interface Grant {
  clientId: string;
  challenge: string;
  redirectUri: string;
  nonce: string;
  scope: string;
}

export class FakeOpenAI {
  /** The account that is signed in to ChatGPT in the browser. */
  account = { sub: "user-ada", email: "ada@example.com" };
  scope = `openid profile email offline_access resource.invoke ${PLAN}`;
  /** In seconds. */
  expiresIn = 3600;
  /** Changes the claims of the next ID tokens, or the key they are signed with. */
  idToken: { claims?: Record<string, unknown>; key?: CryptoKey } = {};
  /** Fields that the next answers to a code leave out. */
  leftOut: string[] = [];
  /** What the next requests get in place of the usual answer; an Error is thrown, as when OpenAI cannot be reached. */
  next: { url: string; answer: Response | Error | (() => Promise<Response>) }[] = [];
  /** The model's answers, in turn. */
  answers: Response[] = [];
  requests: { url: string; authorization: string | null; redirect: string | undefined; form: Record<string, string>; body: any }[] = [];

  private codes = new Map<string, Grant>();
  /** Refresh tokens and whether they can still be used. */
  private refreshTokens = new Map<string, boolean>();
  private accessTokens = new Set<string>();
  private issued = 0;

  to = (url: string) => this.requests.filter((r) => r.url === url);

  /** The admin agrees on OpenAI's page: returns the address that the browser is sent to. `over` changes its parameters; null leaves one out. */
  consent(authorizeUrl: string, over: Record<string, string | null> = {}): string {
    const asked = new URL(authorizeUrl).searchParams;
    const n = ++this.issued;
    const known = asked.get("client_id")!;
    const clientId = known === "dynamic_agent_client" ? `client-${n}` : known;
    this.codes.set(`code-${n}`, { clientId, challenge: asked.get("code_challenge")!, redirectUri: asked.get("redirect_uri")!, nonce: asked.get("nonce")!, scope: this.scope });
    const answer = new URL(asked.get("redirect_uri")!);
    for (const [name, value] of Object.entries({ code: `code-${n}`, state: asked.get("state"), scope: this.scope, client_id: clientId, iss: AUTH, ...over })) {
      if (value !== null) answer.searchParams.set(name, value);
    }
    return answer.href;
  }

  /** The person disconnects slaim in ChatGPT's settings. */
  disconnect(): void {
    for (const token of this.refreshTokens.keys()) this.refreshTokens.set(token, false);
    this.accessTokens.clear();
  }

  fetch = (async (input: string | URL, init: RequestInit = {}) => {
    const url = String(input);
    const sent = String(init.body ?? "");
    const isForm = url === TOKEN || url === REVOKE;
    const form = isForm ? Object.fromEntries(new URLSearchParams(sent)) : {};
    this.requests.push({ url, authorization: new Headers(init.headers).get("authorization"), redirect: init.redirect, form, body: isForm || !sent ? null : JSON.parse(sent) });
    const special = this.next.findIndex((n) => n.url === url);
    if (special >= 0) {
      const [{ answer }] = this.next.splice(special, 1) as [(typeof this.next)[number]];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer() : answer;
    }
    if (url === `${AUTH}/.well-known/jwks.json`) return json(200, jwks);
    if (url === TOKEN) return form.grant_type === "refresh_token" ? this.refresh(form) : this.exchange(form);
    if (url === REVOKE) return this.refreshTokens.set(form.token!, false), new Response(null, { status: 200 });
    if (url === RESPONSES) {
      const token = new Headers(init.headers).get("authorization")?.replace("Bearer ", "");
      if (!this.accessTokens.has(token!)) return json(401, { detail: "The token was not accepted." });
      return this.answers.shift() ?? says("OK");
    }
    throw new Error(`nothing is known of ${url}`);
  }) as typeof fetch;

  private async exchange(form: Record<string, string>): Promise<Response> {
    const grant = this.codes.get(form.code!);
    this.codes.delete(form.code!);
    const challenge = createHash("sha256").update(form.code_verifier ?? "").digest("base64url");
    if (!grant || grant.clientId !== form.client_id || grant.redirectUri !== form.redirect_uri || grant.challenge !== challenge || form.resource !== "https://api.openai.com/v1") {
      return json(400, { error: "invalid_grant", error_description: "The code is not valid." });
    }
    const id_token = await new SignJWT({ nonce: grant.nonce, email: this.account.email, sub: this.account.sub, iss: AUTH, aud: grant.clientId, ...this.idToken.claims })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(this.idToken.key ?? signing.privateKey);
    return json(200, { ...this.issue(), id_token, scope: grant.scope, ...Object.fromEntries(this.leftOut.map((field) => [field, undefined])) });
  }

  private refresh(form: Record<string, string>): Response {
    const usable = this.refreshTokens.get(form.refresh_token!);
    if (usable !== true) return json(400, { error: { code: usable === undefined ? "invalid_refresh_token" : "refresh_token_reused", message: "Sign in again." } });
    this.refreshTokens.set(form.refresh_token!, false);
    return json(200, this.issue());
  }

  private issue() {
    const n = ++this.issued;
    this.refreshTokens.set(`refresh-token-${n}`, true);
    this.accessTokens.add(`access-token-${n}`);
    return { access_token: `access-token-${n}`, refresh_token: `refresh-token-${n}`, token_type: "Bearer", expires_in: this.expiresIn };
  }
}
