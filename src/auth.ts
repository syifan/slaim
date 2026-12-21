import { createHash, randomBytes } from "node:crypto";
import { GITHUB_CLIENT_ID } from "./config.ts";
import type { Store, User } from "./db.ts";

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

/** A fresh random secret, e.g. `slaim_pat_…`. */
export const newSecret = (kind: string) => `slaim_${kind}_${randomBytes(24).toString("base64url")}`;

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Seconds to wait between polls. */
  interval: number;
  expiresIn: number;
}

export type LoginResult =
  | { status: "ok"; token: string; login: string }
  /** The user has not entered the code yet; keep polling. */
  | { status: "pending"; interval?: number }
  /** The code expired, or the user refused. */
  | { status: "failed"; error: string }
  /** GitHub login worked, but the user is not a member of this cluster. */
  | { status: "not_allowed"; login: string };

/**
 * Identity: GitHub's OAuth Device Flow proves who somebody is, the users
 * table says who is allowed in, and bearer tokens (only their hashes are
 * stored) carry the identity afterwards.
 */
export class Auth {
  private store: Store;
  private options: { devMode: boolean };
  private fetch: typeof globalThis.fetch;

  constructor(store: Store, options: { devMode: boolean }, fetch: typeof globalThis.fetch = globalThis.fetch) {
    this.store = store;
    this.options = options;
    this.fetch = fetch;
  }

  /** Whose token it is, and which. */
  authenticate(token: string): ReturnType<Store["useToken"]> {
    return this.store.useToken(hashToken(token));
  }

  /** Creates a token for the user and returns the secret, which is not stored. */
  issueToken(user: string, name: string, kind: "api" | "session"): { id: number; token: string } {
    const token = newSecret(kind === "api" ? "pat" : "ses");
    return { id: this.store.addToken(user, name, kind, hashToken(token)), token };
  }

  private login(githubLogin: string): LoginResult {
    const user = this.store.getUser(githubLogin);
    if (!user) return { status: "not_allowed", login: githubLogin };
    return { status: "ok", login: user.login, token: this.issueToken(user.login, "website login", "session").token };
  }

  /** Dev mode only: logs in as a known user without asking GitHub. */
  devLogin(login: string): LoginResult {
    if (!this.options.devMode) return { status: "failed", error: "dev mode is off" };
    return this.login(login);
  }

  private async github(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
    const res = await this.fetch(url, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: GITHUB_CLIENT_ID, ...body }),
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
    return (await res.json()) as Record<string, unknown>;
  }

  async startDeviceFlow(): Promise<DeviceCode> {
    const r = await this.github("https://github.com/login/device/code", {});
    if (typeof r.device_code !== "string") throw new Error(`GitHub refused the device flow: ${r.error ?? "no device code"}`);
    return {
      deviceCode: r.device_code,
      userCode: String(r.user_code),
      verificationUri: String(r.verification_uri),
      interval: Number(r.interval ?? 5),
      expiresIn: Number(r.expires_in ?? 900),
    };
  }

  /** One poll of the device flow. GitHub's access token is used once, to read the login, and dropped. */
  async pollDeviceFlow(deviceCode: string): Promise<LoginResult> {
    const r = await this.github("https://github.com/login/oauth/access_token", {
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (r.error === "authorization_pending") return { status: "pending" };
    if (r.error === "slow_down") return { status: "pending", interval: Number(r.interval ?? 10) };
    if (typeof r.access_token !== "string") return { status: "failed", error: String(r.error ?? "no access token") };
    const res = await this.fetch("https://api.github.com/user", {
      headers: { accept: "application/vnd.github+json", authorization: `Bearer ${r.access_token}`, "user-agent": "slaim" },
    });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} for /user`);
    const { login } = (await res.json()) as { login?: unknown };
    if (typeof login !== "string") throw new Error("GitHub returned no login");
    return this.login(login);
  }
}
