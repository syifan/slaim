import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { LanguageModel } from "ai";
import { createApi } from "./api.ts";
import { Auth } from "./auth.ts";
import type { Config } from "./config.ts";
import { Store } from "./db.ts";
import { Dispatcher } from "./dispatcher.ts";
import type { Executor } from "./executor/types.ts";
import { Monitor } from "./monitor.ts";
import { runAgent } from "./policy/agent.ts";
import { PolicyEngine } from "./policy/engine.ts";

export interface Dependencies {
  executor: Executor;
  /** The policy agent's model; null turns the agent off. */
  model: LanguageModel | null;
  headPublicKey: string;
  webDir?: string;
  /** For talking to GitHub; tests pass a fake. */
  fetch?: typeof globalThis.fetch;
}

export interface Slaim {
  app: ReturnType<typeof createApi>;
  store: Store;
  dispatcher: Dispatcher;
  monitor: Monitor;
  policy: PolicyEngine;
  /** Starts the monitor; its first tick reconciles the database with the workers. */
  start(): void;
  stop(): Promise<void>;
}

/** Wires the parts of the head together. Nothing runs until `start`. */
export function createSlaim(config: Config, deps: Dependencies): Slaim {
  mkdirSync(config.dataDir, { recursive: true });
  const store = new Store(join(config.dataDir, "slaim.db"));
  for (const login of config.auth.admins) store.upsertUser(login, true);

  const dispatcher = new Dispatcher(store, deps.executor, config.publicUrl);
  const { model } = deps;
  const policy = new PolicyEngine(
    model && ((events) => runAgent(store, model, events, config.agent.maxSteps)),
    () => dispatcher.schedule(),
  );
  const monitor = new Monitor(store, deps.executor, dispatcher, (e) => policy.emit(e), config.monitor);
  const auth = new Auth(store, config.auth, deps.fetch);
  const app = createApi({
    config,
    store,
    auth,
    executor: deps.executor,
    dispatcher,
    monitor,
    policy,
    headPublicKey: deps.headPublicKey,
    webDir: deps.webDir,
  });

  return {
    app,
    store,
    dispatcher,
    monitor,
    policy,
    start() {
      // Requests that were open when the head last stopped still need an answer.
      for (const r of store.listRequests({ status: "open", limit: 1000 })) {
        policy.emit({ type: "request_submitted", requestId: r.id, user: r.user, text: r.text });
      }
      monitor.start();
    },
    /** Call after the HTTP server has closed, so that no request starts new work. */
    async stop() {
      await monitor.stop();
      // An agent run ends with a scheduling pass, which may start tasks:
      // wait for the agent first, then for the starts.
      await policy.idle();
      await dispatcher.settled();
      await deps.executor.close();
      store.close();
    },
  };
}
