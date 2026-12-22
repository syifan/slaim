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

const modelName = z.string({ error: ({ input }) => (input === undefined ? "a model is required for this provider" : undefined) }).min(1);
/** What only a provider that is paid with a key has. */
const keyed = {
  /** Another server that speaks the provider's API, e.g. an OpenAI-compatible one. */
  baseURL: z.url().optional(),
  /** Never sent back to a client: see `modelView`. */
  apiKey: z
    .string({ error: ({ input }) => (input === undefined ? "an API key is needed, and again with every change of the provider or base URL" : undefined) })
    .regex(API_KEY, "an API key has at least 8 characters, all of them ASCII and none a space, a quote or a backslash"),
};
/** Where a model for the policy agent is and how to reach it. */
const modelSchema = z.discriminatedUnion("provider", [
  /** `model` defaults to gpt-6.2-sol. */
  z.strictObject({ provider: z.literal("openai"), model: modelName.optional(), ...keyed }),
  z.strictObject({ provider: z.literal("anthropic"), model: modelName, ...keyed }),
  /** OpenAI's API, paid from the subscription of a ChatGPT account that somebody signed in to: `account` is its ID (see policy/chatgpt.ts). Its tokens go to OpenAI only. */
  z.strictObject({ provider: z.literal("chatgpt"), model: modelName.optional(), account: z.string() }),
]);
export type ModelSettings = z.infer<typeof modelSchema>;
/** One of the policy agent's models. The `id` is not used again, so that a page from before a change never means another model. */
export type AgentModel = ModelSettings & { id: number };
/** The models as stored, in a row of `params` of their own, in the order they are tried in. */
interface ModelList {
  lastId: number;
  models: AgentModel[];
}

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
  /** The policy agent's runs; its models are a list of their own. */
  agent: z.strictObject({
    maxSteps: z.number().int().positive().default(20),
    /** For what happens all the time, tasks that finish above all, a run begins no sooner than this after the last one began. */
    wakeMinutes: z.number().min(1).max(24 * 60).default(10),
  }),
};

export type Section = keyof typeof schemas;
export type SettingsMap = { [K in Section]: z.infer<(typeof schemas)[K]> };

export const isSection = (name: string): name is Section => Object.hasOwn(schemas, name);

/** An API key as it may be shown: its last four characters, if it is long enough for that to give nothing away. */
export const maskKey = (key: string) => `****${key.length >= 12 ? key.slice(-4) : ""}`;

/** One of the agent's models as the API returns it: the key is write-only. */
export interface AgentModelView {
  id: number;
  provider: AgentModel["provider"];
  model?: string | undefined;
  baseURL?: string | undefined;
  /** The ID of its ChatGPT account, if it is on a subscription. */
  account?: string | undefined;
  /** Null for a ChatGPT subscription, which has no key; the others always have one. */
  apiKeyHint: string | null;
}

function modelView(model: AgentModel): AgentModelView {
  const { apiKey, ...rest } = { apiKey: undefined, ...model };
  return { ...rest, apiKeyHint: apiKey === undefined ? null : maskKey(apiKey) };
}

/** All settings, as `GET /api/admin/settings` returns them. */
export interface SettingsView extends SettingsMap {
  /** In the order the agent tries them in. */
  agentModels: AgentModelView[];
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

/** One of the agent's models in the audit log: which one it is, and all of it. */
const modelLabel = ({ id, provider, model }: AgentModel) => `${id} (${provider}${model ? ` ${model}` : ""})`;
const modelSummary = ({ id: _, ...model }: AgentModel) => JSON.stringify("apiKey" in model ? { ...model, apiKey: maskKey(model.apiKey) } : model);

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
    return { ssh: this.get("ssh"), monitor: this.get("monitor"), agent: this.get("agent"), agentModels: this.agentModels().map(modelView) };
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

  // ---- the policy agent's models; every change is one step on the list as it is then, and in the audit log

  /** In the order they are tried in. */
  agentModels(): AgentModel[] {
    return this.modelList().models;
  }

  private modelList(): ModelList {
    return (this.store.getParam("agentModels") as ModelList | undefined) ?? { lastId: 0, models: [] };
  }

  /** Adds a model at the end; a ZodError says what is wrong with it. */
  addModel(fields: unknown, user: string): void {
    const settings = modelSchema.parse(fields);
    this.store.transaction(() => {
      const { lastId, models } = this.modelList();
      const model = { id: lastId + 1, ...settings };
      this.store.setParam("agentModels", { lastId: model.id, models: [...models, model] });
      this.store.addAudit(user, `agentModels.${model.id}`, "(not set)", modelSummary(model));
    });
  }

  /**
   * Replaces all fields of a model. Without a ChatGPT account it keeps its
   * own; without an API key too, but only for the same provider and base URL:
   * a key must not be sent to another server than it was entered for. Returns
   * whether there is this model.
   */
  changeModel(id: number, fields: Record<string, unknown>, user: string): boolean {
    return this.replaceModel(id, (before) => {
      const sameServer = "apiKey" in before && fields.provider === before.provider && fields.baseURL === before.baseURL;
      const kept = sameServer ? { apiKey: before.apiKey } : before.provider === "chatgpt" ? { account: before.account } : {};
      const after = { id, ...modelSchema.parse({ ...kept, ...fields }) };
      auditChanges(this.store, user, `agentModels.${modelLabel(before)}`, before, after);
      return [after];
    });
  }

  /** Returns whether there was this model. */
  removeModel(id: number, user: string): boolean {
    return this.replaceModel(id, (before) => {
      this.store.addAudit(user, `agentModels.${id}`, modelSummary(before), "(not set)");
      return [];
    });
  }

  private replaceModel(id: number, by: (before: AgentModel) => AgentModel[]): boolean {
    return this.store.transaction(() => {
      const { lastId, models } = this.modelList();
      if (!models.some((m) => m.id === id)) return false;
      this.store.setParam("agentModels", { lastId, models: models.flatMap((m) => (m.id === id ? by(m) : [m])) });
      return true;
    });
  }

  /** Puts the models in this order. Returns false, and changes nothing, unless `ids` are those of all models there are now. */
  orderModels(ids: number[], user: string): boolean {
    return this.store.transaction(() => {
      const { lastId, models } = this.modelList();
      const ordered = ids.flatMap((id) => models.find((m) => m.id === id) ?? []);
      if (ids.length !== models.length || new Set(ordered).size !== models.length) return false;
      const [before, after] = [models, ordered].map((list) => list.map(modelLabel).join(", "));
      if (before !== after) {
        this.store.setParam("agentModels", { lastId, models: ordered });
        this.store.addAudit(user, "agentModels", before!, after!);
      }
      return true;
    });
  }
}
