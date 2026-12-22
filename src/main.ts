#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createSlaim, type Slaim } from "./app.ts";
import { configPath, loadConfig, type Config } from "./config.ts";
import { SchemaVersionError } from "./db.ts";
import { SshExecutor } from "./executor/ssh.ts";
import { ensureHeadKey } from "./keys.ts";

// The data directory holds config.json, the database, the head's SSH key and the users' files.
const dataDir = resolve(process.argv[2] ?? ".");
if (!existsSync(configPath(dataDir))) {
  console.error(`No config.json in ${dataDir}. Usage: slaim [data-directory] (default: the current directory; see config.example.json)`);
  process.exit(1);
}
let config: Config;
try {
  config = loadConfig(dataDir);
} catch (e) {
  console.error(`${configPath(dataDir)} is not valid:\n${(e as Error).message}`);
  process.exit(1);
}
const key = ensureHeadKey(dataDir);

if (config.auth.devMode) console.warn("Dev mode is on: anyone who can reach this server can log in as any user.");
if (config.auth.admins.length === 0) console.warn("auth.admins is empty: nobody can administer this cluster.");

const webDir = fileURLToPath(new URL("../web/dist", import.meta.url));
let slaim: Slaim;
try {
  slaim = createSlaim(config, {
    dataDir,
    // The settings live in the database, which `createSlaim` opens; no ssh command runs before that.
    executor: new SshExecutor({
      keyPath: key.keyPath,
      hostKeysDir: join(dataDir, "host_keys"),
      extraArgs: () => slaim.settings.get("ssh").extraArgs,
    }),
    headPublicKey: key.publicKey,
    webDir: existsSync(webDir) ? webDir : undefined,
  });
} catch (e) {
  if (!(e instanceof SchemaVersionError)) throw e;
  console.error(e.message);
  process.exit(1);
}
if (!slaim.policy.enabled) console.warn("The policy agent is not set up: it is off, and requests will stay open. Set it up in the Admin console.");

const server = serve({ fetch: slaim.app.fetch, hostname: config.listen.host, port: config.listen.port }, (info) => {
  console.log(`slaim listens on http://${info.address}:${info.port} (public URL ${config.publicUrl}), data in ${dataDir}`);
});
slaim.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Tasks on the workers keep running; the next start picks them up. No
    // task is started from here on: it could not fetch its inputs from a
    // head that no longer answers.
    slaim.closing();
    server.close(() => void slaim.stop().finally(() => process.exit(0)));
  });
}
