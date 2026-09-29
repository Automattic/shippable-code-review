import { LANGUAGES } from "./languages/index.ts";
import type {
  Capabilities,
  Capability,
  CapabilityKey,
} from "../../web/src/primitives/capability.ts";

// The server's base capability set (v1-architecture §1.4), served by
// GET /api/capabilities. Static facts about this process and host only:
// `ai.mcp` is per worktree channel and rides the changeset stream as
// `capability.changed`, so here it is a placeholder the client narrows or
// the stream overrides.

/** Language module id → capability key. Explicit rather than derived so
 *  the key union stays closed; capabilities.test.ts asserts both
 *  directions cover each other. */
export const LSP_KEY_BY_LANGUAGE_ID: Record<string, CapabilityKey> = {
  ts: "lsp.typescript",
  php: "lsp.php",
};

export function getCapabilities(
  opts: { platform?: NodeJS.Platform } = {},
): Capabilities {
  const platform = opts.platform ?? process.platform;
  const caps: Partial<Record<CapabilityKey, Capability>> = {};

  for (const module of LANGUAGES) {
    const key = LSP_KEY_BY_LANGUAGE_ID[module.id];
    if (!key) throw new Error(`no capability key for language module ${module.id}`);
    caps[key] = module.discover()
      ? { available: true }
      : {
          available: false,
          // The install commands ride `setup` alone; lspClient's
          // unavailableReason folds them into its message, which would
          // show each one twice wherever reason and setup are rendered.
          reason: `No ${module.id.toUpperCase()} language server discovered.`,
          setup: module.recommendedSetup.map((r) => ({ ...r })),
        };
  }

  caps["picker.directory"] =
    platform === "darwin"
      ? { available: true }
      : { available: false, reason: "directory chooser is only wired up on macOS right now" };

  caps["ai.mcp"] = { available: false, reason: "no worktree loaded" };

  return caps as Capabilities;
}
