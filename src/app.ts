import { join } from "node:path";
import type { LanguageModel } from "ai";
import { createApi } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { Store, USAGE_SAMPLE_MS } from "./db.ts";
import { Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import { Monitor } from "./monitor.ts";
import { runAgent } from "./policy/agent.ts";
import { emitOpenRequests, PolicyEngine } from "./policy/engine.ts";
import { agentModel } from "./policy/model.ts";
import { Settings, type AgentSettings } from "./settings.ts";

export interface Dependencies {
  /** Holds config.json, the database, the head's SSH key and the users' files. It must exist. */
  dataDir: string;
  executor: Executor;
  headPublicKey: string;
  webDir?: string;
  /** Makes the policy agent's model from its settings; tests pass a fake. */
  agentModel?: (settings: AgentSettings) => LanguageModel | null;
  /** For talking to GitHub; tests pass a fake. */
  fetch?: typeof globalThis.fetch;
}

export interface Slaim {
  app: ReturnType<typeof createApi>;
  store: Store;
  settings: Settings;
  dispatcher: Dispatcher;
  monitor: Monitor;
  policy: PolicyEngine;
  /** Starts the monitor; its first tick reconciles the database with the workers. */
  start(): void;
  stop(): Promise<void>;
}

/** Wires the parts of the head together. Nothing runs until `start`. */
export function createSlaim(config: Config, deps: Dependencies): Slaim {
  const store = new Store(join(deps.dataDir, "slaim.db"));
  for (const login of config.auth.admins) store.upsertUser(login, true);
  const settings = new Settings(store);
  const { executor } = deps;

  const dispatcher = new Dispatcher(store, executor, config.publicUrl);
  const model = (agent: AgentSettings) => (deps.agentModel ?? agentModel)(agent);
  const policy = new PolicyEngine(
    () => {
      const agent = settings.get("agent");
      const m = model(agent);
      return m && ((events) => runAgent(store, m, events, agent));
    },
    () => dispatcher.schedule(),
  );
  const monitor = new Monitor(store, executor, dispatcher, (e) => policy.emit(e), () => settings.get("monitor"));
  const auth = new Auth(store, config.auth, deps.fetch);
  // The cluster's use is recorded every few minutes, for the history on the Cluster page.
  let sampler: NodeJS.Timeout | null = null;
  const sample = () => {
    try {
      store.sampleUsage();
    } catch (e) {
      console.error("recording the cluster's use failed:", e);
    }
  };
  const app = createApi({
    config,
    dataDir: deps.dataDir,
    store,
    settings,
    auth,
    executor,
    dispatcher,
    monitor,
    policy,
    agentModel: model,
    headPublicKey: deps.headPublicKey,
    webDir: deps.webDir,
  });

  return {
    app,
    store,
    settings,
    dispatcher,
    monitor,
    policy,
    start() {
      // Requests that were open when the head last stopped still need an answer.
      emitOpenRequests(store, policy);
      monitor.start();
      sample();
      sampler = setInterval(sample, USAGE_SAMPLE_MS);
    },
    /** Call after the HTTP server has closed, so that no request starts new work. */
    async stop() {
      if (sampler) clearInterval(sampler);
      dispatcher.pause();
      await monitor.stop();
      // The agent may still change things; the starts under way are waited for.
      await policy.idle();
      await dispatcher.settled();
      await executor.close();
      store.close();
    },
  };
}
