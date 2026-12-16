import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/**
 * Client ID of the slaim GitHub OAuth App (Device Flow enabled). It is public
 * by design: Device Flow uses no client secret.
 */
export const GITHUB_CLIENT_ID = "Ov23liC8cSBuoNlZq1bH";

/** A GitHub username. Logins become directory names, so nothing else is let in. */
export const GITHUB_LOGIN = /^[A-Za-z0-9-]+$/;

/**
 * The start-up configuration: only what the head must know before it can
 * serve the website. Everything else is set by admins in the Admin console
 * and kept in the database (see settings.ts).
 */
const configSchema = z.strictObject({
  /** Address and port the HTTP server binds to. */
  listen: z.strictObject({ host: z.string().default("127.0.0.1"), port: z.number().int().default(8420) }).prefault({}),
  /** URL at which workers and users reach this server; given to tasks as SLAIM_URL. */
  publicUrl: z.string().default("http://127.0.0.1:8420"),
  auth: z
    .strictObject({
      /** GitHub usernames made admins at every start-up. */
      admins: z.array(z.string().regex(GITHUB_LOGIN, "not a GitHub username")).default([]),
      /** Skip GitHub: anyone who can reach the server may log in as any known user. */
      devMode: z.boolean().default(false),
    })
    .prefault({}),
});

export type Config = z.infer<typeof configSchema>;

const IN_CONSOLE = "it is set in the Admin console now";
/** Keys that earlier versions read from the config file, and what became of each. */
const REMOVED_KEYS: Record<string, string> = {
  dataDir: "the data directory is the directory slaim is started with (`slaim [dir]`), which also holds config.json",
  retentionDays: "there is no retention setting any more",
  "auth.githubClientId": "slaim always uses its built-in GitHub OAuth App",
  ssh: IN_CONSOLE,
  monitor: IN_CONSOLE,
  agent: IN_CONSOLE,
};

function removedKeys(raw: unknown): string[] {
  const has = (path: string) => path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), raw) !== undefined;
  return Object.keys(REMOVED_KEYS).filter(has);
}

export function parseConfig(raw: unknown): Config {
  const removed = removedKeys(raw);
  if (removed.length > 0) {
    throw new Error(removed.map((key) => `config key "${key}" is no longer supported: ${REMOVED_KEYS[key]}. Remove it from config.json.`).join("\n"));
  }
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) throw new Error(z.prettifyError(parsed.error));
  return parsed.data;
}

export const configPath = (dataDir: string) => join(dataDir, "config.json");

/** Reads `config.json` from the data directory. */
export function loadConfig(dataDir: string): Config {
  return parseConfig(JSON.parse(readFileSync(configPath(dataDir), "utf8")));
}
