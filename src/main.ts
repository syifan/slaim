#!/usr/bin/env node
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createOpenAI } from "@ai-sdk/openai";
import { serve } from "@hono/node-server";
import { createSlaim } from "./app.ts";
import { loadConfig } from "./config.ts";
import { SshExecutor } from "./executor/ssh.ts";
import { ensureHeadKey } from "./keys.ts";

const configPath = process.argv[2] ?? process.env.SLAIM_CONFIG ?? "slaim.config.json";
if (!existsSync(configPath)) {
  console.error(`Config file ${configPath} not found. Usage: slaim <config.json> (see config.example.json)`);
  process.exit(1);
}
const config = loadConfig(configPath);
mkdirSync(config.dataDir, { recursive: true });
const key = ensureHeadKey(config.dataDir);

const apiKey = config.agent.apiKey ?? process.env.OPENAI_API_KEY;
if (!apiKey) console.warn("No agent.apiKey or OPENAI_API_KEY: the policy agent is off; requests will stay open.");
if (config.auth.devMode) console.warn("Dev mode is on: anyone who can reach this server can log in as any user.");
if (config.auth.admins.length === 0) console.warn("auth.admins is empty: nobody can administer this cluster.");

const webDir = fileURLToPath(new URL("../web/dist", import.meta.url));
const slaim = createSlaim(config, {
  executor: new SshExecutor({
    keyPath: key.keyPath,
    workDir: config.ssh.workDir,
    controlDir: config.ssh.controlDir,
    extraArgs: config.ssh.extraArgs,
  }),
  model: apiKey ? createOpenAI({ apiKey, baseURL: config.agent.baseURL })(config.agent.model) : null,
  headPublicKey: key.publicKey,
  webDir: existsSync(webDir) ? webDir : undefined,
});

const server = serve({ fetch: slaim.app.fetch, hostname: config.listen.host, port: config.listen.port }, (info) => {
  console.log(`slaim listens on http://${info.address}:${info.port} (public URL ${config.publicUrl})`);
});
slaim.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Tasks on the workers keep running; the next start picks them up.
    server.close();
    void slaim.stop().finally(() => process.exit(0));
  });
}
