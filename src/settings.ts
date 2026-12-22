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

/**
 * Keys are blanked out of what is stored and shown. A shorter one would take
 * ordinary words with it, and one that JSON writes differently would be missed
 * in encoded text. All of it can stand in an HTTP header.
 */
const API_KEY = /^[!#-&(-[\]-~]{8,}$/;

/** Where a model of the policy agent is and how to reach it: the same fields for the main and the backup provider. */
const providerFields = {
  /** `chatgpt`: OpenAI's API, paid from the ChatGPT plan of whoever signed in (see policy/chatgpt.ts) instead of with a key. */
  provider: z.enum(["openai", "anthropic", "chatgpt"]).default("openai"),
  /** Defaults to gpt-6.2-sol; required for anthropic. */
  model: z.string().min(1).optional(),
  /** Another server that speaks the provider's API, e.g. an OpenAI-compatible one. */
  baseURL: z.url().optional(),
  /** Never sent back to a client: see `providerView`. */
  apiKey: z.string().regex(API_KEY, "an API key has at least 8 characters, all of them ASCII and none a space, a quote or a backslash").optional(),
};
const providerSection = <T extends z.ZodType<{ provider: string; model?: string | undefined; baseURL?: string | undefined; apiKey?: string | undefined }>>(schema: T) =>
  schema
    .refine((a) => a.provider !== "anthropic" || a.model !== undefined, { message: "a model is required for this provider", path: ["model"] })
    // Refused rather than ignored: a key that is of no use is not kept, and the plan's tokens go to OpenAI only.
    .refine((a) => a.provider !== "chatgpt" || (a.apiKey === undefined && a.baseURL === undefined), { message: "the ChatGPT plan takes no API key and no base URL", path: ["provider"] });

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
  /** The main provider: until it is set up the agent is off (see `isSetUp` in policy/model.ts). */
  agent: providerSection(z.strictObject({
    ...providerFields,
    maxSteps: z.number().int().positive().default(20),
    /** For what happens all the time, tasks that finish above all, a run begins no sooner than this after the last one began. */
    wakeMinutes: z.number().min(1).max(24 * 60).default(10),
  })),
  /** Tried when the main provider keeps failing. Until it is set up there is no backup. */
  agentBackup: providerSection(z.strictObject(providerFields)),
};

export type Section = keyof typeof schemas;
export type SettingsMap = { [K in Section]: z.infer<(typeof schemas)[K]> };
/** What both providers have. */
export type ProviderSettings = SettingsMap["agentBackup"];

/** The sections that hold a provider and its key. */
export const isProviderSection = (section: Section): section is "agent" | "agentBackup" => section === "agent" || section === "agentBackup";

export const isSection = (name: string): name is Section => Object.hasOwn(schemas, name);

/** An API key as it may be shown: its last four characters, if it is long enough for that to give nothing away. */
export const maskKey = (key: string) => `****${key.length >= 12 ? key.slice(-4) : ""}`;

/** A provider's settings as the API returns them: the key is write-only. */
export interface ProviderView {
  provider: ProviderSettings["provider"];
  model?: string | undefined;
  baseURL?: string | undefined;
  apiKeySet: boolean;
  apiKeyHint: string | null;
}

function providerView<T extends ProviderSettings>({ apiKey, ...rest }: T) {
  return { ...rest, apiKeySet: apiKey !== undefined, apiKeyHint: apiKey === undefined ? null : maskKey(apiKey) };
}

/** All settings, as `GET /api/admin/settings` returns them. */
export interface SettingsView {
  ssh: SettingsMap["ssh"];
  monitor: SettingsMap["monitor"];
  agent: ProviderView & { maxSteps: number; wakeMinutes: number };
  agentBackup: ProviderView;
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
    return { ssh: this.get("ssh"), monitor: this.get("monitor"), agent: providerView(this.get("agent")), agentBackup: providerView(this.get("agentBackup")) };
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
