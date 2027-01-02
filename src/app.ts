import { join } from "node:path";
import type { LanguageModel } from "ai";
import { targetFor } from "./accounts.ts";
import { createApi, type ApiContext } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { Store, USAGE_SAMPLE_MS } from "./db.ts";
import { Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import { InputDelivery } from "./inputs.ts";
import { UserKeys } from "./keys.ts";
import { Monitor } from "./monitor.ts";
import { Notifier } from "./notifier.ts";
import { Partitions } from "./partitions.ts";
import { runAgent } from "./policy/agent.ts";
import { ChatGPT } from "./policy/chatgpt.ts";
import { Briefer, runBriefing, type BriefingRunner } from "./policy/briefer.ts";
import { PolicyEngine, SOON_MS, type AgentRunner, type Gaps } from "./policy/engine.ts";
import { agentModel, briefingModel, modelName, type ModelUse } from "./policy/model.ts";
import { costOf, pricesOf } from "./policy/prices.ts";
import { redactor, type Redact } from "./policy/redact.ts";
import { Settings, type ModelSettings } from "./settings.ts";
import { Sources } from "./sources.ts";
import { TaskPolls } from "./taskpolls.ts";
import { machineUse } from "./views.ts";

export interface Dependencies {
  /** Holds config.json, the database, the head's SSH key and the users' files. It must exist. */
  dataDir: string;
  executor: Executor;
  headPublicKey: string;
  webDir?: string;
  /** Makes a model for the policy agent from its settings; tests pass a fake. */
  agentModel?: (settings: ModelSettings, use?: ModelUse) => LanguageModel;
  /** In place of the engine's `PAUSES_MS`; tests pass short ones. */
  agentPausesMs?: number[];
  /** How long after the last run's begin events that are not urgent start another; tests pass none. */
  agentGaps?: () => Gaps;
  /** The pauses before a transfer of an input file that failed is tried again, from a task source or to a machine; tests pass short ones. */
  inputPausesMs?: number[];
  /** For talking to GitHub, and to OpenAI with a ChatGPT subscription; tests pass a fake. */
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
  briefer: Briefer;
  sources: Sources;
  notifier: Notifier;
  /** Starts the monitor; its first tick reconciles the database with the workers. */
  start(): void;
  /** Call before the HTTP server is closed: no task is started or fetched from here on, and nobody is kept waiting for messages. */
  closing(): void;
  stop(): Promise<void>;
}

/** Wires the parts of the head together. Nothing runs until `start`. */
export function createSlaim(config: Config, deps: Dependencies): Slaim {
  const store = new Store(join(deps.dataDir, "slaim.db"));
  for (const login of config.auth.admins) store.upsertUser(login, true);
  const settings = new Settings(store);
  const { executor } = deps;
  for (const c of store.clusters()) executor.setTransferLimit(c.name, c.transferLimit, c.registration);

  const userKeys = new UserKeys(deps.dataDir);
  const target: ApiContext["target"] = (machine, user) => targetFor(store, userKeys, machine, user);
  // A failed transfer check must not turn an unrelated directory into a source
  // of downloads or results. Control operations still need access to running jobs.
  const fileTarget: ApiContext["target"] = (machine, user) => {
    if (machine.cluster && store.getCluster(machine.cluster)?.transfer && !store.transferVerified(user, machine.cluster)) {
      throw new Error("File transfer is not verified for this account. Check the cluster on the Account page.");
    }
    return target(machine, user);
  };
  const inputs = new InputDelivery(deps.dataDir, executor, deps.inputPausesMs);
  const dispatcher = new Dispatcher(store, executor, inputs, target, config.publicUrl, (e) => policy.emit(e), () => void monitor.requestSchedule());
  const chatgpt = new ChatGPT(store, deps.fetch ?? fetch);
  const model: ApiContext["agentModel"] = deps.agentModel ?? ((settings, use) => agentModel(settings, chatgpt, deps.fetch, use));
  const apiKeys = () => [...settings.agentModels().map((m) => ("apiKey" in m ? m.apiKey : undefined)), ...chatgpt.secrets()];
  /** Takes out the API keys of this moment, also once they have been replaced, and those there are when it is used. */
  const currentRedactor = (): Redact => {
    const atStart = apiKeys();
    return (value) => redactor([...atStart, ...apiKeys()])(value);
  };
  const unusable = (m: ModelSettings) => m.provider === "chatgpt" && chatgpt.account(m.account).unavailable !== null;
  /** The agent with each of its models, in their order. */
  const runners = (): AgentRunner[] => {
    const { maxSteps, wakeMinutes } = settings.get("agent");
    const redact = currentRedactor();
    return settings.agentModels().map((m) => {
      const languageModel = model(m);
      const prices = pricesOf(m);
      const run: AgentRunner = (events, signal) =>
        runAgent(store, events, {
          model: languageModel, provider: m.provider, modelName: modelName(m), cost: (usage) => costOf(usage, prices), maxSteps, wakeMinutes, redact, signal,
          hooks: {
            emit: (e) => policy.emit(e),
            queuesChanged: () => void monitor.requestSchedule(),
            killsWaiting: () => void monitor.requestTick().catch((e) => console.error("monitor tick failed:", e)),
          },
        });
      run.unusable = unusable(m);
      return run;
    });
  };
  /** What writes the briefings: the small model of each of the agent's models. Not those themselves, where they are others: with thousands of tasks there are hundreds of briefings to write, and the agent can do without. */
  const briefers = (): BriefingRunner[] => {
    const redact = currentRedactor();
    return settings.agentModels().map(briefingModel).map((m) => {
      const prices = pricesOf(m);
      const languageModel = model(m, { briefing: true });
      const run: BriefingRunner = (batch, signal) =>
        runBriefing(store, batch, {
          model: languageModel, provider: m.provider, modelName: modelName(m), cost: (usage) => costOf(usage, prices), redact, signal,
          emit: (e) => policy.emit(e),
        });
      run.unusable = unusable(m);
      return run;
    });
  };
  const policy = new PolicyEngine(store, runners, {
    redact: (value) => currentRedactor()(value),
    pausesMs: deps.agentPausesMs,
    gaps: deps.agentGaps ?? (() => ({ soon: SOON_MS, routine: settings.get("agent").wakeMinutes * 60_000 })),
  });
  const briefer = new Briefer(store, briefers, (e) => policy.emit(e));
  const monitorOptions = () => settings.get("monitor");
  const taskPolls = new TaskPolls(store, executor, dispatcher, (e) => policy.emit(e), monitorOptions);
  const partitions = new Partitions(store, executor, taskPolls, target, (e) => policy.emit(e), monitorOptions);
  const monitor = new Monitor(store, executor, dispatcher, taskPolls, partitions, (e) => policy.emit(e), monitorOptions);
  const sources = new Sources({
    dataDir: deps.dataDir, store, executor, target: fileTarget, policy,
    publicUrl: config.publicUrl,
    anywhere: config.auth.devMode,
    killsWaiting: () => void monitor.requestTick().catch((e) => console.error("monitor tick failed:", e)),
    fetchPausesMs: deps.inputPausesMs,
  });
  const notifier = new Notifier({ store, settings, publicUrl: config.publicUrl, anywhere: config.auth.devMode });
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
    target: fileTarget,
    userKeys,
    dispatcher,
    partitions,
    monitor,
    policy,
    briefer,
    sources,
    notifier,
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
    briefer,
    sources,
    notifier,
    start() {
      dispatcher.putBackUnsent();
      policy.start();
      briefer.start();
      monitor.start();
      sources.start();
      notifier.start();
      sample();
      sampler = setInterval(sample, USAGE_SAMPLE_MS);
    },
    closing() {
      dispatcher.pause();
      sources.closing();
      notifier.closing();
      void briefer.stop();
      closing.abort();
    },
    /** Call after the HTTP server has closed, so that no request starts new work. */
    async stop() {
      if (sampler) clearInterval(sampler);
      this.closing();
      await briefer.stop();
      await sources.stop();
      await monitor.stop();
      await policy.stop();
      await notifier.stop();
      // The start commands that were sent are waited for.
      await dispatcher.settled();
      await executor.close();
      store.close();
    },
  };
}
