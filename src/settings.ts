import { z } from "zod";
import type { Store } from "./db.ts";

/**
 * The settings admins edit in the Admin console. They live in the database
 * (the `params` table, one row per section) and are read where they are
 * used, so a change applies without a restart.
 */

/** An account name on a worker. */
export const sshUserSchema = z.string().regex(/^[a-z_][a-z0-9_-]*$/, "not an account name");

/** A directory on a worker, relative to the SSH user's home. */
export const workDirSchema = z
  .string()
  .regex(/^[\w.-]+(\/[\w.-]+)*$/, "must be a relative path of letters, digits, '.', '_' and '-'")
  .refine((p) => p.split("/").every((s) => s !== "." && s !== ".."), { message: "must not contain . or .. segments" });

const schemas = {
  ssh: z.strictObject({
    /** Service account of newly added machines; also what the join script creates. */
    user: sshUserSchema.default("slaim"),
    /** Work directory of newly added machines. */
    workDir: workDirSchema.default("slaim"),
    /** Extra arguments for every ssh invocation, e.g. ["-o", "StrictHostKeyChecking=no"]. */
    extraArgs: z.array(z.string().min(1)).default([]),
  }),
  monitor: z.strictObject({
    pollIntervalSeconds: z.number().positive().default(10),
    /** Consecutive failed polls before a worker counts as unreachable and its tasks as lost. */
    unreachableAfterPolls: z.number().int().positive().default(3),
    /** A job with pending tasks and no task start for this long wakes the policy agent. */
    longWaitMinutes: z.number().positive().default(60),
    /** How often a machine on which a task start failed is probed again. */
    reprobeMinutes: z.number().positive().default(5),
  }),
  agent: z
    .strictObject({
      provider: z.enum(["openai", "anthropic"]).default("openai"),
      /** Defaults to gpt-6.2-sol for openai; required for anthropic. */
      model: z.string().min(1).optional(),
      /** Another server that speaks the provider's API, e.g. an OpenAI-compatible one. */
      baseURL: z.url().optional(),
      /** Without a key the agent is off. Never sent back to a client: see `agentView`. */
      apiKey: z.string().min(1).optional(),
      maxSteps: z.number().int().positive().default(20),
    })
    .refine((a) => a.provider === "openai" || a.model !== undefined, { message: "a model is required for this provider", path: ["model"] }),
};

export type Section = keyof typeof schemas;
export type SettingsMap = { [K in Section]: z.infer<(typeof schemas)[K]> };
export type AgentSettings = SettingsMap["agent"];

export const isSection = (name: string): name is Section => Object.hasOwn(schemas, name);

/** An API key as it may be shown: its last four characters, if it is long enough for that to give nothing away. */
export const maskKey = (key: string) => `****${key.length >= 12 ? key.slice(-4) : ""}`;

/** The agent's settings as the API returns them: the key is write-only. */
export function agentView({ apiKey, ...rest }: AgentSettings) {
  return { ...rest, apiKeySet: apiKey !== undefined, apiKeyHint: apiKey === undefined ? null : maskKey(apiKey) };
}

/** All settings, as `GET /api/admin/settings` returns them. */
export interface SettingsView {
  ssh: SettingsMap["ssh"];
  monitor: SettingsMap["monitor"];
  agent: ReturnType<typeof agentView>;
}

const shown = (key: string, value: unknown): string =>
  value === undefined ? "(not set)" : key === "apiKey" ? maskKey(String(value)) : JSON.stringify(value);

/**
 * Writes one audit entry per field that differs between `before` and
 * `after`; the entry's key is `<prefix>.<field>`.
 */
export function auditChanges(store: Store, user: string, prefix: string, before: Record<string, unknown>, after: Record<string, unknown>): void {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    store.addAudit(user, `${prefix}.${key}`, shown(key, before[key]), shown(key, after[key]));
  }
}

export class Settings {
  private store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** A section as stored, with defaults for what was never set. */
  get<K extends Section>(section: K): SettingsMap[K] {
    return schemas[section].parse(this.store.getParam(section) ?? {}) as SettingsMap[K];
  }

  view(): SettingsView {
    return { ssh: this.get("ssh"), monitor: this.get("monitor"), agent: agentView(this.get("agent")) };
  }

  /**
   * Changes the given fields of a section; null unsets a field. The result
   * is validated as a whole (a ZodError says what is wrong), stored, and
   * every changed field is recorded in the audit log under `user`.
   */
  update<K extends Section>(section: K, changes: Record<string, unknown>, user: string): SettingsMap[K] {
    const before = this.get(section);
    const merged = Object.fromEntries(Object.entries({ ...before, ...changes }).filter(([, v]) => v !== null));
    const after = schemas[section].parse(merged) as SettingsMap[K];
    this.store.transaction(() => {
      this.store.setParam(section, after);
      auditChanges(this.store, user, section, before, after);
    });
    return after;
  }
}
