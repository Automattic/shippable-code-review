import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { dataDirPath } from "./port-discovery.js";

// The subprocess's persisted identity (step-6 plan, amending spec §13's
// in-memory-only rule): one agent id per machine instead of one per process,
// so `users` stops growing a row per restart and the queue's claimed_by /
// presence survive restarts.

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function agentIdFilePath(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const dir = dataDirPath(env);
  return dir ? join(dir, "agent-id") : null;
}

/**
 * Returns the persisted agent id, minting and writing one when the file is
 * absent or does not hold a UUID. A `null` path (no resolvable home
 * directory) or an unwritable disk degrades to a per-process id — identity
 * beats crashing the bridge, and the server tolerates fresh ids by design.
 */
export function loadOrMintAgentId(
  opts: { path?: string | null } = {},
): string {
  const path = opts.path === undefined ? agentIdFilePath() : opts.path;
  if (!path) return randomUUID();
  try {
    const stored = readFileSync(path, "utf8").trim();
    if (UUID_RE.test(stored)) return stored;
  } catch {
    // Missing or unreadable file — the normal first-run case; mint below.
  }
  const id = randomUUID();
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${id}\n`, { mode: 0o600 });
  } catch (err) {
    console.error(
      `[shippable-mcp] could not persist agent id, using per-process id: ${String(err)}`,
    );
  }
  return id;
}
