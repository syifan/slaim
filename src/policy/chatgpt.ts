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

/** An account as stored. It is kept through a sign-out, as OpenAI asks for, for the next sign-in. */
interface StoredAccount {
  /**
   * The client ID that OpenAI issued to slaim for this account, which names it
   * here too. A person who uses ChatGPT in two workspaces has two: neither
   * `subject` nor `email` tells them apart.
   */
  id: string;
  subject: string;
  email?: string | undefined;
  /** When somebody signed in; not set while nobody is. */
  since?: number | undefined;
  /** The last sign-in did not give the permission to use the subscription: OpenAI must be told to ask for it again. */
  askAgain?: boolean | undefined;
  /** Not set either once OpenAI has ended the session. */
  tokens?: Tokens | undefined;
}

/** What is stored, in the `params` table. */
interface Stored {
  /** Names this head to OpenAI; made once and kept for good. */
  hostId: string;
  accounts: StoredAccount[];
}

interface Tokens {
  access: string;
  refresh: string;
  accessUntil: number;
  renewedAt: number;
}

/** An account as admins see it. */
export interface ChatGPTAccountView {
  id: string;
  /** `none`: signed out, and known from before. `expired`: OpenAI ended the session, and somebody must sign in again. */
  state: "none" | "connected" | "expired";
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
  /** Null for an account that slaim does not know yet. */
  account: string | null;
}

/** The accounts as stored, and the tokens that must not get out. */
class Accounts {
  private store: Store;
  private replaced: { tokens: string[]; until: number }[] = [];

  constructor(store: Store) {
    this.store = store;
  }

  private get stored(): Stored | undefined {
    return this.store.getParam("chatgpt") as Stored | undefined;
  }

  /** The head's ID, which it gets the first time this is asked for. */
  hostId(): string {
    const { stored } = this;
    if (stored) return stored.hostId;
    const hostId = `urn:uuid:${randomUUID()}`;
    this.store.setParam("chatgpt", { hostId, accounts: [] } satisfies Stored);
    return hostId;
  }

  list(): StoredAccount[] {
    return this.stored?.accounts ?? [];
  }

  get(id: string): StoredAccount | undefined {
    return this.list().find((a) => a.id === id);
  }

  /** With `instead` it takes the place of what was kept of this person's other accounts that nobody is signed in to. */
  save(next: StoredAccount, instead = false): void {
    const before = this.get(next.id)?.tokens;
    if (before && before.access !== next.tokens?.access) this.remember(before);
    const others = this.list().filter((a) => a.id !== next.id && !(instead && a.since === undefined && a.subject === next.subject));
    this.store.setParam("chatgpt", { hostId: this.hostId(), accounts: [...others, next] } satisfies Stored);
  }

  transaction<T>(fn: () => T): T {
    return this.store.transaction(fn);
  }

  /** Keeps tokens that are not in use any more among the `secrets` for a while. */
  remember({ access, refresh }: Tokens): void {
    this.replaced.push({ tokens: [access, refresh], until: Date.now() + REMEMBER_MS });
  }

  /** The tokens in use and those replaced lately: none may be stored or shown. */
  secrets(): string[] {
    this.replaced = this.replaced.filter((r) => r.until > Date.now());
    return [...this.list().flatMap(({ tokens }) => (tokens ? [tokens.access, tokens.refresh] : [])), ...this.replaced.flatMap((r) => r.tokens)];
  }
}

/** Sends a form to OpenAI's sign-in server. Throws a Refusal if OpenAI refused, another error if it could not be asked or has trouble itself. */
type Post = (url: string, form: Record<string, string>) => Promise<unknown>;
const poster = (fetch: typeof globalThis.fetch): Post => async (url, form) => {
  const res = await fetch(url, {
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
};

type Who = Pick<ChatGPTAccountView, "id" | "state" | "email">;
/** What is stored along with a sign-in or sign-out: all of it is, or none. It is given the account as it was and as it is now. */
export type Along = (before: Who, after: Who) => void;

/**
 * One ChatGPT account whose subscription the policy agent may use in place of
 * an API key, and its session, which the head keeps going once an admin has
 * signed in. Its tokens leave this file only for requests to OpenAI and as
 * `ChatGPT.secrets`.
 */
export class ChatGPTAccount {
  readonly id: string;
  private accounts: Accounts;
  private post: Post;
  private renewal: Promise<Tokens> | null = null;
  private resting: Rest | null = null;

  constructor(id: string, accounts: Accounts, post: Post) {
    this.id = id;
    this.accounts = accounts;
    this.post = post;
  }

  private get stored(): StoredAccount | undefined {
    return this.accounts.get(this.id);
  }

  view(): ChatGPTAccountView {
    const { since, tokens, email } = this.stored ?? ({} as Partial<StoredAccount>);
    const live = tokens && Date.now() < tokens.renewedAt + SESSION_MS;
    const { rest } = this;
    return {
      id: this.id,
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
    if (state === "none") return "Nobody is signed in to this ChatGPT account.";
    if (state === "expired") return "The ChatGPT sign-in has ended: an admin must sign in again under Admin > Policy agent.";
    return rest && `${rest.reason} slaim leaves the subscription alone until ${new Date(rest.until).toISOString()}.`;
  }

  // ---- signing in and out

  /** There is one session of an account at most: one that is replaced could not be ended any more. */
  refuseIfTaken(): void {
    const { state, email } = this.view();
    if (state === "connected") throw new SignInError(`Somebody is signed in to ${email ?? "this ChatGPT account"} already: it is in the list of models.`);
    // A renewal still under way is of the session before, and whoever uses the new one would be given its tokens.
    if (this.renewal) throw new SignInError(BUSY);
  }

  signIn(account: Pick<StoredAccount, "subject" | "email">, tokens: Tokens, along: Along): void {
    const before = this.view();
    this.accounts.transaction(() => {
      this.accounts.save({ id: this.id, ...account, since: Date.now(), tokens }, true);
      along(before, this.view());
    });
    this.resting = null;
  }

  /**
   * Ends the session here at once and forgets its tokens, together with what
   * is stored `along`. Only then tells OpenAI, which may take a minute; the
   * promise is whether OpenAI ended the session too.
   */
  signOut(along: Along): Promise<boolean> {
    const before = this.view();
    const { stored } = this;
    this.accounts.transaction(() => {
      if (stored) this.accounts.save({ ...stored, since: undefined, tokens: undefined }, true);
      along(before, this.view());
    });
    this.resting = null;
    return stored?.tokens ? this.revoke(stored.tokens) : Promise.resolve(true);
  }

  private async revoke(tokens: Tokens): Promise<boolean> {
    // A renewal under way replaces the token that ends the session.
    const { refresh } = (await this.renewal?.catch(() => null)) ?? tokens;
    const tell = () => this.post(REVOKE_URL, { token: refresh, token_type_hint: "refresh_token", client_id: this.id });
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
    const tokens = this.stored!.tokens!;
    if (tokens.accessUntil - Date.now() > RENEW_BEFORE_MS) return tokens.access;
    // One at a time: each renewal also replaces the refresh token, and a second use of the same one ends the session.
    this.renewal ??= this.renew(tokens.refresh).finally(() => (this.renewal = null));
    const { access } = await this.renewal;
    this.refuseUnless(since);
    return access;
  }

  private async renew(refresh: string): Promise<Tokens> {
    const { since } = this.stored!;
    /** Changes the session, unless somebody has signed out meanwhile, since when the account may even be forgotten. */
    const change = (tokens: Tokens | undefined) => {
      const { stored } = this;
      if (stored && stored.since === since) this.accounts.save({ ...stored, tokens });
      // They serve only to end the session then, and are not stored again.
      else if (tokens) this.accounts.remember(tokens);
    };
    let answer: unknown;
    try {
      answer = await this.post(TOKEN_URL, { grant_type: "refresh_token", client_id: this.id, refresh_token: refresh, resource: OPENAI_API });
    } catch (e) {
      if (e instanceof Refusal && e.code && SESSION_OVER.includes(e.code)) {
        change(undefined);
        throw new Error(this.unavailable!);
      }
      throw new Error(`The access to the ChatGPT subscription could not be renewed: ${(e as Error).message}`);
    }
    const given = tokensSchema.safeParse(answer);
    if (!given.success) throw new Error("The access to the ChatGPT subscription could not be renewed: OpenAI's answer is not complete.");
    const tokens = received(given.data);
    change(tokens);
    return tokens;
  }

  /** OpenAI did not accept this access token: the next request gets a new one, or learns that the session is over. */
  notAccepted(access: string): void {
    const { stored } = this;
    if (stored?.tokens?.access === access) this.accounts.save({ ...stored, tokens: { ...stored.tokens, accessUntil: 0 } });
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
}

/**
 * The ChatGPT accounts that slaim knows ("Sign in with ChatGPT",
 * https://developers.openai.com/siwc), and signing in to them: admins do so
 * on the website. A model on a ChatGPT subscription names its account.
 */
export class ChatGPT {
  private accounts: Accounts;
  private post: Post;
  private keys: ReturnType<typeof createRemoteJWKSet>;
  private known = new Map<string, ChatGPTAccount>();
  /** The sign-ins under way, one per admin. */
  private attempts = new Map<string, Attempt>();
  /** Whether a sign-in is being finished, of whichever admin and account. */
  private finishing = false;

  constructor(store: Store, fetch: typeof globalThis.fetch) {
    this.accounts = new Accounts(store);
    this.post = poster(fetch);
    this.keys = createRemoteJWKSet(KEYS_URL, { [customFetch]: (url, init) => fetch(url, init), timeoutDuration: OAUTH_TIMEOUT_MS });
  }

  account(id: string): ChatGPTAccount {
    let account = this.known.get(id);
    if (!account) this.known.set(id, (account = new ChatGPTAccount(id, this.accounts, this.post)));
    return account;
  }

  /** All accounts: those of models, and those that were signed out. */
  views(): ChatGPTAccountView[] {
    return this.accounts.list().map(({ id }) => this.account(id).view());
  }

  /** The tokens in use and those replaced lately: none may be stored or shown. */
  secrets(): string[] {
    return this.accounts.secrets();
  }

  /**
   * Begins a sign-in and returns the page of OpenAI's to open. It replaces
   * one the same admin began before. `id` is that of an account that slaim
   * knows; without one, OpenAI lets the admin choose.
   */
  startSignIn(admin: string, id: string | null): string {
    if (this.finishing) throw new SignInError(BUSY);
    const account = id === null ? null : this.accounts.get(id);
    if (account === undefined) throw new SignInError("slaim does not know this ChatGPT account any more: look at the page again.");
    if (account) this.account(account.id).refuseIfTaken();
    const [state, nonce, verifier] = [random(), random(), random()];
    const url = `${AUTHORIZE_URL}?${new URLSearchParams({
      ...(account ? { client_id: account.id } : { client_id: REGISTER, agent_name_hint: "slaim" }),
      ...(account?.email ? { login_hint: account.email } : {}),
      ...(account?.askAgain ? { prompt: "consent" } : {}),
      ext_agent_host_id: this.accounts.hostId(),
      response_type: "code",
      redirect_uri: REDIRECT.href,
      scope: SCOPES,
      resource: OPENAI_API,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    })}`;
    this.attempts.set(admin, { url, until: Date.now() + SIGN_IN_MS, state, nonce, verifier, account: id });
    return url;
  }

  /** The admin's sign-in under way, or null: the website can be closed and opened again meanwhile. */
  signInUnderWay(admin: string): { url: string; account: string | null } | null {
    const attempt = this.attempts.get(admin);
    return attempt && attempt.until > Date.now() ? { url: attempt.url, account: attempt.account } : null;
  }

  /**
   * Ends the admin's sign-in with the address that the browser was sent to.
   * What is stored `along` is stored together with the session, or neither
   * is. Throws a SignInError if that does not sign in.
   */
  async finishSignIn(admin: string, address: string, along: Along): Promise<void> {
    if (this.finishing) throw new SignInError(BUSY);
    this.finishing = true;
    try {
      await this.finish(admin, address, along);
    } finally {
      this.finishing = false;
    }
  }

  private async finish(admin: string, address: string, along: Along): Promise<void> {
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
    const id = answer.get("client_id") ?? attempt.account;
    if (!code || !id || id === REGISTER) throw new SignInError("The address is not complete. Copy all of it.");
    if (attempt.account && id !== attempt.account) throw new SignInError("OpenAI answered for another registration of slaim. Start again.");
    const account = this.account(id);
    // Before the code is used, which would begin a session.
    account.refuseIfTaken();

    let body: unknown;
    try {
      body = await this.post(TOKEN_URL, { grant_type: "authorization_code", client_id: id, code, code_verifier: attempt.verifier, redirect_uri: REDIRECT.href, resource: OPENAI_API });
    } catch (e) {
      if (!(e instanceof Refusal)) throw new SignInError(`OpenAI could not be asked: ${(e as Error).message}. Try again with the same address.`);
      this.attempts.delete(admin);
      throw new SignInError(`${e.message.slice(0, 300)}. Start again.`);
    }
    // The code has been used.
    this.attempts.delete(admin);
    const given = signedInSchema.safeParse(body);
    if (!given.success) throw new SignInError(INCOMPLETE);
    const { payload } = await jwtVerify<{ sub: string; nonce?: string; email?: string }>(given.data.id_token, this.keys, {
      issuer: ISSUER, audience: id, algorithms: ["RS256"], requiredClaims: ["sub", "exp", "nonce"], clockTolerance: 60,
    }).catch((e: Error) => {
      throw new SignInError(`OpenAI's proof of who signed in could not be checked: ${e.message}. Start again.`);
    });
    if (payload.nonce !== attempt.nonce) throw new SignInError("OpenAI's proof of who signed in belongs to another sign-in. Start again.");
    const before = this.accounts.get(id);
    if (before && payload.sub !== before.subject) {
      throw new SignInError(`This is not the ChatGPT account ${before.email ?? "that was signed in before"}. To use another one, add it as a model of its own.`);
    }
    const { sub: subject, email } = payload;
    if (!given.data.scope.split(" ").includes(PLAN_SCOPE)) {
      // The next sign-in is about this account. If its session had ended, somebody still has to sign in: `since` stays.
      this.accounts.save({ id, subject, email, since: before?.since, askAgain: true }, true);
      throw new SignInError("You are signed in, but did not allow slaim to use your ChatGPT subscription. Start again, and allow it.");
    }
    // Only now: without that permission OpenAI may leave out some of the tokens.
    const tokens = tokensSchema.safeParse(body);
    if (!tokens.success) throw new SignInError(INCOMPLETE);
    account.signIn({ subject, email }, received(tokens.data), along);
  }

  /** Signs out of an account; see there. Throws a SignInError while a sign-in is being finished, which might undo it. */
  signOut(id: string, along: Along): Promise<boolean> {
    if (this.finishing) throw new SignInError(BUSY);
    return this.account(id).signOut(along);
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
