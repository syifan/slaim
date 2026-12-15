import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Client ID of the slaim GitHub OAuth App (Device Flow enabled). It is public
 * by design: Device Flow uses no client secret. Override with
 * `auth.githubClientId` to use your own OAuth App.
 */
export const BUILTIN_GITHUB_CLIENT_ID = "Ov23liC8cSBuoNlZq1bH";

const configSchema = z.strictObject({
  /** Address and port the HTTP server binds to. */
  listen: z.strictObject({ host: z.string().default("127.0.0.1"), port: z.number().int().default(8420) }).prefault({}),
  /** URL at which workers and users reach this server; given to tasks as SLAIM_URL. */
  publicUrl: z.string().default("http://127.0.0.1:8420"),
  /** Directory for the SQLite database, uploaded inputs and the head's SSH key. */
  dataDir: z.string().default("./data"),
  /** How long job data is meant to be kept. Deleting expired data is not implemented yet. */
  retentionDays: z.number().positive().default(365),
  auth: z
    .strictObject({
      /** GitHub usernames made admins at every start-up. */
      admins: z.array(z.string()).default([]),
      githubClientId: z.string().default(BUILTIN_GITHUB_CLIENT_ID),
      /** Skip GitHub: anyone who can reach the server may log in as any known user. */
      devMode: z.boolean().default(false),
    })
    .prefault({}),
  ssh: z
    .strictObject({
      /** Default service account on workers. */
      user: z.string().regex(/^[a-z_][a-z0-9_-]*$/).default("slaim"),
      /** Task directory on workers, relative to the service account's home. */
      workDir: z
        .string()
        .regex(/^[\w.-]+(\/[\w.-]+)*$/)
        .refine((p) => p.split("/").every((s) => s !== "." && s !== ".."), { message: "must not contain . or .. segments" })
        .default("slaim"),
      /** Directory for ControlMaster sockets; keep the path short. */
      controlDir: z.string().optional(),
      /** Extra arguments for every ssh invocation, e.g. ["-o", "StrictHostKeyChecking=no"]. */
      extraArgs: z.array(z.string()).default([]),
    })
    .prefault({}),
  monitor: z
    .strictObject({
      pollIntervalSeconds: z.number().positive().default(10),
      /** Consecutive failed polls before a worker counts as unreachable and its tasks as lost. */
      unreachableAfterPolls: z.number().int().positive().default(3),
      /** A job with pending tasks and no task start for this long wakes the policy agent. */
      longWaitMinutes: z.number().positive().default(60),
      /** How often a machine on which a task start failed is probed again. */
      reprobeMinutes: z.number().positive().default(5),
    })
    .prefault({}),
  agent: z
    .strictObject({
      provider: z.enum(["openai", "anthropic"]).default("openai"),
      /** Defaults to gpt-6.2-sol for openai; required for anthropic. */
      model: z.string().optional(),
      /** Another server that speaks the provider's API, e.g. an OpenAI-compatible one. */
      baseURL: z.string().optional(),
      /** Falls back to OPENAI_API_KEY or ANTHROPIC_API_KEY in the environment. Without a key the agent is off. */
      apiKey: z.string().optional(),
      maxSteps: z.number().int().positive().default(20),
    })
    .prefault({})
    .refine((a) => a.provider === "openai" || a.model !== undefined, { message: "agent.model is required for this provider" }),
});

export type Config = z.infer<typeof configSchema>;

export function parseConfig(raw: unknown): Config {
  return configSchema.parse(raw);
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
