import { join } from "node:path";
import type { LanguageModel } from "ai";
import { createApi, type ApiContext } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { Store, USAGE_SAMPLE_MS } from "./db.ts";
import { Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import { Monitor } from "./monitor.ts";
import { runAgent } from "./policy/agent.ts";
import { ChatGPT } from "./policy/chatgpt.ts";
import { PolicyEngine, SOON_MS, type AgentRunner, type Gaps, type RETRY } from "./policy/engine.ts";
import { agentModel, isSetUp, modelName } from "./policy/model.ts";
import { redactor, type Redact } from "./policy/redact.ts";
import { Settings, type ProviderSettings } from "./settings.ts";
import { machineUse } from "./views.ts";

export interface Dependencies {
  /** Holds config.json, the database, the head's SSH key and the users' files. It must exist. */
  dataDir: string;
  executor: Executor;
  headPublicKey: string;
  webDir?: string;
  /** Makes a model for the policy agent from a provider's settings; tests pass a fake. */
  agentModel?: (settings: ProviderSettings) => LanguageModel | null;
  /** The pauses between the agent's attempts; tests pass short ones. */
  agentRetry?: typeof RETRY;
  /** How long after the last run's begin events that are not urgent start another; tests pass none. */
  agentGaps?: () => Gaps;
  /** For talking to GitHub, and to OpenAI with a ChatGPT plan; tests pass a fake. */
  fetch?: typeof globalThis.fetch;
}

export interface Slaim {
  app: ReturnType<typeof createApi>;
  store: Store;
  settings: Settings;
  chatgpt: ChatGPT;
  dispatcher: Dispatcher;
  monitor: Monitor;
  policy: PolicyEngine;
  /** Starts the monitor; its first tick reconciles the database with the workers. */
  start(): void;
  /** Call before the HTTP server is closed: no task is started from here on, and nobody is kept waiting for messages. */
  closing(): void;
  stop(): Promise<void>;
}

/** Wires the parts of the head together. Nothing runs until `start`. */
export function createSlaim(config: Config, deps: Dependencies): Slaim {
  const store = new Store(join(deps.dataDir, "slaim.db"));
  for (const login of config.auth.admins) store.upsertUser(login, true);
  const settings = new Settings(store);
  const { executor } = deps;

  const dispatcher = new Dispatcher(store, executor, config.publicUrl, (e) => policy.emit(e));
  const chatgpt = new ChatGPT(store, deps.fetch ?? fetch);
  const model: ApiContext["agentModel"] = deps.agentModel ?? ((provider, evenAtRest) => agentModel(provider, chatgpt, deps.fetch, evenAtRest));
  const apiKeys = () => [settings.get("agent").apiKey, settings.get("agentBackup").apiKey, ...chatgpt.secrets()];
  /** Takes out the API keys of this moment, also once they have been replaced, and those there are when it is used. */
  const currentRedactor = (): Redact => {
    const atStart = apiKeys();
    return (value) => redactor([...atStart, ...apiKeys()])(value);
  };
  /** The agent with each provider that is set up, the main one first; none if that one is not. */
  const runners = (): AgentRunner[] => {
    const main = settings.get("agent");
    const backup = settings.get("agentBackup");
    if (!model(main)) return [];
    const redact = currentRedactor();
    return [main, ...(isSetUp(backup, chatgpt) ? [backup] : [])].map((p) => {
      const run: AgentRunner = (events, signal) =>
        runAgent(store, events, {
          model: model(p)!, provider: p.provider, modelName: modelName(p), maxSteps: main.maxSteps, wakeMinutes: main.wakeMinutes, redact, signal,
          hooks: {
            emit: (e) => policy.emit(e),
            queuesChanged: () => void monitor.requestSchedule(),
            killsWaiting: () => void monitor.requestTick().catch((e) => console.error("monitor tick failed:", e)),
          },
        });
      run.unusable = p.provider === "chatgpt" && chatgpt.unavailable !== null;
      return run;
    });
  };
  const policy = new PolicyEngine(store, runners, {
    redact: (value) => currentRedactor()(value),
    retry: deps.agentRetry,
    gaps: deps.agentGaps ?? (() => ({ soon: SOON_MS, routine: settings.get("agent").wakeMinutes * 60_000 })),
  });
  const monitor = new Monitor(store, executor, dispatcher, (e) => policy.emit(e), () => settings.get("monitor"));
  const closing = new AbortController();
  const auth = new Auth(store, config.auth, deps.fetch);
  // The use of the cluster and of each machine is recorded every few minutes, for the charts over time.
  let sampler: NodeJS.Timeout | null = null;
  const sample = () => {
    try {
      store.sampleUsage(machineUse(store));
    } catch (e) {
      console.error("recording the cluster's use failed:", e);
    }
  };
  const app = createApi({
    config,
    dataDir: deps.dataDir,
    store,
    settings,
    chatgpt,
    auth,
    executor,
    dispatcher,
    monitor,
    policy,
    agentModel: model,
    currentRedactor,
    headPublicKey: deps.headPublicKey,
    webDir: deps.webDir,
    closing: closing.signal,
  });

  return {
    app,
    store,
    settings,
    chatgpt,
    dispatcher,
    monitor,
    policy,
    start() {
      policy.start();
      monitor.start();
      sample();
      sampler = setInterval(sample, USAGE_SAMPLE_MS);
    },
    closing() {
      dispatcher.pause();
      closing.abort();
    },
    /** Call after the HTTP server has closed, so that no request starts new work. */
    async stop() {
      if (sampler) clearInterval(sampler);
      this.closing();
      await monitor.stop();
      await policy.stop();
      // The starts under way are waited for.
      await dispatcher.settled();
      await executor.close();
      store.close();
    },
  };
}
