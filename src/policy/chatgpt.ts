import { createHash, randomBytes, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { z } from "zod";
import type { Store } from "../db.ts";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const REVOKE_URL = `${ISSUER}/api/accounts/oauth/revoke`;
const KEYS_URL = new URL(`${ISSUER}/.well-known/jwks.json`);
/** What the access is for: OpenAI's public API, and nothing else. */
export const OPENAI_API = "https://api.openai.com/v1";

/** In place of a client ID in the first sign-in; OpenAI then issues one. */
const REGISTER = "dynamic_agent_client";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;

/**
 * OpenAI sends the browser back to an address on the computer it runs on,
 * and to no other. The head is usually elsewhere, so nothing answers there:
 * the admin copies the address, which holds the answer, into the website.
 */
const REDIRECT = new URL("http://127.0.0.1:18455/auth/callback");

const SIGN_IN_MS = 15 * 60_000;
const OAUTH_TIMEOUT_MS = 30_000;
/** After this pause OpenAI is told once more of a sign-out, if it could not be reached; the admin waits meanwhile. */
const TELL_AGAIN_MS = 1000;
/** An access token is valid for an hour; it is renewed this long before its end. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** OpenAI ends a session that was not renewed for so long. */
const SESSION_MS = 30 * 24 * 3600_000;
/** How long the subscription is left alone once OpenAI has said that it cannot be used, e.g. as its limit was reached. OpenAI does not say when it can be used again. */
export const REST_MS = 30 * 60_000;
/** Replaced tokens are still kept out of what is stored and shown for so long: a run may have used them. */
const REMEMBER_MS = 2 * 3600_000;

/** What OpenAI answers a renewal with when the session is over for good. */
const SESSION_OVER = ["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"];

/** The connection as stored, in the `params` table. */
interface Connection {
  /** Names this head to OpenAI; made once and kept for good. */
  hostId: string;
  /** What OpenAI registered slaim as for this account; kept through a sign-out, for the next sign-in. */
  clientId?: string | undefined;
  subject?: string | undefined;
  email?: string | undefined;
  /** When somebody signed in; not set while nobody is. */
  since?: number | undefined;
  /** The last sign-in did not give the permission to use the subscription: OpenAI must be told to ask for it again. */
  askAgain?: boolean | undefined;
  /** Not set either once OpenAI has ended the session. */
  tokens?: Tokens | undefined;
}

interface Tokens {
  access: string;
  refresh: string;
  accessUntil: number;
  renewedAt: number;
}

/** The connection as admins see it. */
export interface ChatGPTView {
  /** `expired`: OpenAI ended the session, and somebody must sign in again. */
  state: "none" | "connected" | "expired";
  /** Of the account; while nobody is signed in, of the last one. */
  email: string | null;
  since: number | null;
  /** Set while the subscription is left alone, as OpenAI has said that it cannot be used; `restReason` is a sentence that says why. */
  restsUntil: number | null;
  restReason: string | null;
}

/** A while in which the subscription is left alone. */
interface Rest {
  until: number;
  reason: string;
}

/** Why a sign-in did not work, for the admin who tried. */
export class SignInError extends Error {}

const INCOMPLETE = "OpenAI's answer is not complete. Start again.";
const BUSY = "A sign-in or sign-out is just being finished. Look again in a moment.";

/** OpenAI's sign-in server refused a request. The message has OpenAI's own text, which may repeat what was sent. */
class Refusal extends Error {
  code: string | undefined;
  /** The code or else the HTTP status: fit for a log. */
  what: string;

  constructor(status: number, body: unknown) {
    const { error, error_description } = (body ?? {}) as { error?: string | { code?: string; message?: string }; error_description?: string };
    const given = typeof error === "string" ? error : error?.code;
    const code = /^\w{1,60}$/.test(given ?? "") ? given : undefined;
    const text = typeof error === "string" ? error_description : error?.message;
    const what = code ?? `HTTP ${status}`;
    // Not cut short here: of a token cut in two, the redactor would not know the rest.
    super(`OpenAI refused: ${text ? `${text} (${what})` : what}`);
    this.code = code;
    this.what = what;
  }
}

const tokensSchema = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().positive() });
const signedInSchema = z.object({ id_token: z.string(), scope: z.string() });

const received = (t: z.infer<typeof tokensSchema>): Tokens => {
  const now = Date.now();
  return { access: t.access_token, refresh: t.refresh_token, accessUntil: now + t.expires_in * 1000, renewedAt: now };
};

interface Attempt {
  url: string;
  until: number;
  state: string;
  nonce: string;
  verifier: string;
  /** Null for an account that is not registered yet. */
  clientId: string | null;
}

/**
 * The ChatGPT account whose subscription the policy agent may use in place of an API
 * key ("Sign in with ChatGPT", https://developers.openai.com/siwc). There is
 * one per slaim. An admin signs in on the website, and the head keeps the
 * session going from then on. Its tokens leave this class only for requests
 * to OpenAI and as `secrets`.
 */
export class ChatGPT {
  private store: Store;
  private fetch: typeof globalThis.fetch;
  private keys: ReturnType<typeof createRemoteJWKSet>;
  /** The sign-ins under way, one per admin. */
  private attempts = new Map<string, Attempt>();
  /** Whether a sign-in is being finished, of whichever admin. */
  private finishing = false;
  private renewal: Promise<Tokens> | null = null;
  private resting: Rest | null = null;
  private replaced: { tokens: string[]; until: number }[] = [];

  constructor(store: Store, fetch: typeof globalThis.fetch) {
    this.store = store;
    this.fetch = fetch;
    this.keys = createRemoteJWKSet(KEYS_URL, { [customFetch]: (url, init) => fetch(url, init), timeoutDuration: OAUTH_TIMEOUT_MS });
  }

  view(): ChatGPTView {
    const { since, tokens, email } = this.connection;
    const live = tokens && Date.now() < tokens.renewedAt + SESSION_MS;
    const { rest } = this;
    return {
      state: since === undefined ? "none" : live ? "connected" : "expired",
      email: email ?? null,
      since: since ?? null,
      restsUntil: rest?.until ?? null,
      restReason: rest?.reason ?? null,
    };
  }

  /** Why the subscription cannot be used at the moment, for the record of a run; null if it can be. */
  get unavailable(): string | null {
    const { state } = this.view();
    const { rest } = this;
    if (state === "none") return "Nobody is signed in to ChatGPT.";
    if (state === "expired") return "The ChatGPT sign-in has ended: an admin must sign in again under Admin > Policy agent.";
    return rest && `${rest.reason} slaim leaves the subscription alone until ${new Date(rest.until).toISOString()}.`;
  }

  /** The tokens in use and those replaced lately: none may be stored or shown. */
  secrets(): string[] {
    this.replaced = this.replaced.filter((r) => r.until > Date.now());
    const { tokens } = this.connection;
    return [...(tokens ? [tokens.access, tokens.refresh] : []), ...this.replaced.flatMap((r) => r.tokens)];
  }

  // ---- signing in and out

  /**
   * Begins a sign-in and returns the page of OpenAI's to open. It replaces
   * one the same admin began before. With `newAccount` it is not about the
   * account that was signed in last.
   */
  startSignIn(admin: string, newAccount: boolean): string {
    this.refuseIfTaken();
    const connection = this.connection;
    // From now on the head has its ID.
    this.save(connection);
    const { hostId, clientId = null, email, askAgain } = newAccount ? { hostId: connection.hostId } : connection;
    const [state, nonce, verifier] = [random(), random(), random()];
    const url = `${AUTHORIZE_URL}?${new URLSearchParams({
      client_id: clientId ?? REGISTER,
      ...(clientId ? {} : { agent_name_hint: "slaim" }),
      ...(email ? { login_hint: email } : {}),
      ...(clientId && askAgain ? { prompt: "consent" } : {}),
      ext_agent_host_id: hostId,
      response_type: "code",
      redirect_uri: REDIRECT.href,
      scope: SCOPES,
      resource: OPENAI_API,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    })}`;
    this.attempts.set(admin, { url, until: Date.now() + SIGN_IN_MS, state, nonce, verifier, clientId });
    return url;
  }

  /** The page of the admin's sign-in under way, or null: the website can be closed and opened again meanwhile. */
  signInUrl(admin: string): string | null {
    const attempt = this.attempts.get(admin);
    return attempt && attempt.until > Date.now() ? attempt.url : null;
  }

  /**
   * Ends the admin's sign-in with the address that the browser was sent to.
   * What `signedIn` stores is stored together with the session, or neither
   * is. Throws a SignInError if that does not sign in.
   */
  async finishSignIn(admin: string, address: string, signedIn: () => void): Promise<void> {
    this.refuseIfTaken();
    this.finishing = true;
    try {
      await this.finish(admin, address, signedIn);
    } finally {
      this.finishing = false;
    }
  }

  private async finish(admin: string, address: string, signedIn: () => void): Promise<void> {
    const attempt = this.attempts.get(admin);
    if (!attempt || attempt.until <= Date.now()) throw new SignInError("This sign-in has expired, or the head was restarted. Start again.");
    const answer = parseAddress(address);
    if (answer.get("state") !== attempt.state) throw new SignInError("This address is from another sign-in. Copy the one of the page that you opened last, or start again.");
    if ((answer.get("iss") ?? ISSUER) !== ISSUER) throw new SignInError("This address does not come from OpenAI.");
    const refused = answer.get("error");
    if (refused) {
      this.attempts.delete(admin);
      if (refused === "access_denied") throw new SignInError("ChatGPT did not give slaim access. Start again, and allow it there.");
      throw new SignInError(`ChatGPT did not sign you in: ${[answer.get("error_description"), refused].filter(Boolean).join(" ")}`.slice(0, 300));
    }
    const code = answer.get("code");
    const clientId = answer.get("client_id") ?? attempt.clientId;
    if (!code || !clientId || clientId === REGISTER) throw new SignInError("The address is not complete. Copy all of it.");
    if (attempt.clientId && clientId !== attempt.clientId) throw new SignInError("OpenAI answered for another registration of slaim. Start again.");
    // Before the exchange, which may fail: a registration is not lost then.
    if (!this.connection.clientId) this.save({ ...this.connection, clientId });

    let body: unknown;
    try {
      body = await this.post(TOKEN_URL, { grant_type: "authorization_code", client_id: clientId, code, code_verifier: attempt.verifier, redirect_uri: REDIRECT.href, resource: OPENAI_API });
    } catch (e) {
      if (!(e instanceof Refusal)) throw new SignInError(`OpenAI could not be asked: ${(e as Error).message}. Try again with the same address.`);
      this.attempts.delete(admin);
      throw new SignInError(`${e.message.slice(0, 300)}. Start again.`);
    }
    // The code has been used.
    this.attempts.delete(admin);
    const given = signedInSchema.safeParse(body);
    if (!given.success) throw new SignInError(INCOMPLETE);
    const { payload } = await jwtVerify<{ nonce?: string; email?: string }>(given.data.id_token, this.keys, {
      issuer: ISSUER, audience: clientId, algorithms: ["RS256"], requiredClaims: ["sub", "exp", "nonce"], clockTolerance: 60,
    }).catch((e: Error) => {
      throw new SignInError(`OpenAI's proof of who signed in could not be checked: ${e.message}. Start again.`);
    });
    if (payload.nonce !== attempt.nonce) throw new SignInError("OpenAI's proof of who signed in belongs to another sign-in. Start again.");
    // Read again: something may have changed while OpenAI was asked.
    const connection = this.connection;
    if (attempt.clientId && connection.subject && payload.sub !== connection.subject) {
      throw new SignInError(`This is not the ChatGPT account ${connection.email ?? "that was signed in before"}. To change the account, choose "Use another account".`);
    }
    const account = { hostId: connection.hostId, clientId, subject: payload.sub, email: payload.email };
    if (!given.data.scope.split(" ").includes(PLAN_SCOPE)) {
      // The next sign-in is about this account. If the one before had ended, somebody still has to sign in: `since` keeps the agent on.
      this.save({ ...account, since: connection.since, askAgain: true });
      throw new SignInError("You are signed in, but did not allow slaim to use your ChatGPT subscription. Start again, and allow it.");
    }
    // Only now: without that permission OpenAI may leave out some of the tokens.
    const tokens = tokensSchema.safeParse(body);
    if (!tokens.success) throw new SignInError(INCOMPLETE);
    this.resting = null;
    this.store.transaction(() => {
      this.save({ ...account, since: Date.now(), tokens: received(tokens.data) });
      signedIn();
    });
  }

  /** There is one session at most: one that is replaced could not be ended any more. */
  private refuseIfTaken(): void {
    if (this.view().state === "connected") throw new SignInError("Somebody is signed in to ChatGPT already. To sign out, remove the models on the ChatGPT subscription.");
    // A renewal still under way is of the session before, and whoever uses the new one would be given its tokens.
    if (this.finishing || this.renewal) throw new SignInError(BUSY);
  }

  /**
   * Ends the session here at once and forgets its tokens, and calls
   * `signedOut` with what was before: what that stores is stored together with
   * it, or neither is. Only then tells OpenAI, which may take a minute; the
   * promise is whether OpenAI ended the session too. Throws a SignInError
   * while a sign-in is being finished, which would undo it.
   */
  signOut(signedOut: (before: ChatGPTView) => void): Promise<boolean> {
    if (this.finishing) throw new SignInError(BUSY);
    const before = this.view();
    const { hostId, clientId, subject, email, tokens } = this.connection;
    this.store.transaction(() => {
      this.save({ hostId, clientId, subject, email });
      signedOut(before);
    });
    this.resting = null;
    return tokens && clientId ? this.revoke(clientId, tokens) : Promise.resolve(true);
  }

  private async revoke(clientId: string, tokens: Tokens): Promise<boolean> {
    // A renewal under way replaces the token that ends the session.
    const { refresh } = (await this.renewal?.catch(() => null)) ?? tokens;
    const tell = () => this.post(REVOKE_URL, { token: refresh, token_type_hint: "refresh_token", client_id: clientId });
    try {
      await tell().catch(async (e: unknown) => {
        if (e instanceof Refusal) throw e;
        await sleep(TELL_AGAIN_MS);
        await tell();
      });
      return true;
    } catch (e) {
      console.error("OpenAI could not be told of the sign-out from ChatGPT:", e instanceof Refusal ? e.what : (e as Error).message);
      return false;
    }
  }

  // ---- using the subscription

  /** Throws if the session since `since` is not the present one: whoever began with it must not go on with another one. */
  refuseUnless(since: number | null): void {
    if (this.view().since !== since) throw new Error("Somebody signed out of ChatGPT, or in again, meanwhile.");
  }

  /**
   * A valid access token of the session since `since`; it is renewed if it
   * ends soon. Throws if there is another session or none, or if the subscription is
   * `unavailable`, but with `evenAtRest` not because it is left alone.
   */
  async accessToken(since: number | null, evenAtRest = false): Promise<string> {
    this.refuseUnless(since);
    const { unavailable } = this;
    if (unavailable && !(evenAtRest && this.view().state === "connected")) throw new Error(unavailable);
    const tokens = this.connection.tokens!;
    if (tokens.accessUntil - Date.now() > RENEW_BEFORE_MS) return tokens.access;
    // One at a time: each renewal also replaces the refresh token, and a second use of the same one ends the session.
    this.renewal ??= this.renew(tokens.refresh).finally(() => (this.renewal = null));
    const { access } = await this.renewal;
    this.refuseUnless(since);
    return access;
  }

  private async renew(refresh: string): Promise<Tokens> {
    const { clientId, since } = this.connection;
    let answer: unknown;
    try {
      answer = await this.post(TOKEN_URL, { grant_type: "refresh_token", client_id: clientId!, refresh_token: refresh, resource: OPENAI_API });
    } catch (e) {
      if (e instanceof Refusal && e.code && SESSION_OVER.includes(e.code)) {
        this.save({ ...this.connection, tokens: undefined });
        throw new Error(this.unavailable!);
      }
      throw new Error(`The access to the ChatGPT subscription could not be renewed: ${(e as Error).message}`);
    }
    const given = tokensSchema.safeParse(answer);
    if (!given.success) throw new Error("The access to the ChatGPT subscription could not be renewed: OpenAI's answer is not complete.");
    const tokens = received(given.data);
    // After a sign-out meanwhile they serve only to end the session, and are not stored again.
    if (this.connection.since === since) this.save({ ...this.connection, tokens });
    else this.remember(tokens);
    return tokens;
  }

  /** OpenAI did not accept this access token: the next request gets a new one, or learns that the session is over. */
  notAccepted(access: string): void {
    const { tokens } = this.connection;
    if (tokens?.access === access) this.save({ ...this.connection, tokens: { ...tokens, accessUntil: 0 } });
  }

  /** The while in which the subscription is left alone, if it is. */
  get rest(): Rest | null {
    return this.resting && this.resting.until > Date.now() ? this.resting : null;
  }

  /** OpenAI said, of the session since `since`, that its subscription cannot be used: it is left alone for a while. */
  leaveAlone(since: number | null, reason: string): void {
    // What was asked with a session that is gone says nothing about the present one.
    if (since === this.view().since) this.resting = { until: Date.now() + REST_MS, reason };
  }

  /** The subscription can be used again: ends this rest, unless another one or another session has taken its place. Returns whether it did. */
  endRest(rest: Rest | null): boolean {
    if (!rest || this.resting !== rest) return false;
    this.resting = null;
    return true;
  }

  // ----

  private get connection(): Connection {
    return (this.store.getParam("chatgpt") as Connection | undefined) ?? { hostId: `urn:uuid:${randomUUID()}` };
  }

  private save(next: Connection): void {
    const { tokens } = this.connection;
    if (tokens && tokens.access !== next.tokens?.access) this.remember(tokens);
    this.store.setParam("chatgpt", next);
  }

  /** Keeps tokens that are not in use any more among the `secrets` for a while. */
  private remember({ access, refresh }: Tokens): void {
    this.replaced.push({ tokens: [access, refresh], until: Date.now() + REMEMBER_MS });
  }

  /** Throws a Refusal if OpenAI refused, another error if it could not be asked or has trouble itself. */
  private async post(url: string, form: Record<string, string>): Promise<unknown> {
    const res = await this.fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    });
    const body: unknown = await res.json().catch(() => null);
    if (res.ok) return body;
    if (res.status >= 500 || res.status === 429) throw new Error(`OpenAI's sign-in server answered ${res.status}`);
    throw new Refusal(res.status, body);
  }
}

const random = () => randomBytes(32).toString("base64url");

/** The answer in the address that the admin copied; some browsers leave out the "http://". */
function parseAddress(address: string): URLSearchParams {
  const text = address.trim();
  const url = URL.parse(/^https?:/.test(text) ? text : `http://${text}`);
  if (url?.origin !== REDIRECT.origin || url.pathname !== REDIRECT.pathname) {
    throw new SignInError(`This is not the address of the page that ChatGPT sent you to. It begins with ${REDIRECT.href}`);
  }
  return url.searchParams;
}
