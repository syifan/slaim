import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The head's SSH key pair, generated in the data directory on first start. */
export function ensureHeadKey(dataDir: string): { keyPath: string; publicKey: string } {
  const keyPath = join(dataDir, "id_ed25519");
  if (!existsSync(keyPath)) {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "slaim-head", "-f", keyPath]);
  }
  return { keyPath, publicKey: readFileSync(`${keyPath}.pub`, "utf8").trim() };
}
