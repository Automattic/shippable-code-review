// The flag system that decides what UI mounts (v1-architecture §1.4). Keys
// are only those the server can compute today — a key that cannot flip
// gates nothing (step-9 decision). Effective capability = the server's base
// set ∩ the ChangeSet source's narrowing; consumers hide, never disable.

export const CAPABILITY_KEYS = [
  "lsp.typescript",
  "lsp.php",
  "ai.mcp", // an agent is watching the active worktree channel
  "picker.directory", // host-native folder chooser (osascript, macOS)
] as const;

export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

/** How to make an unavailable capability available — the def chip's
 *  install hint. Same shape as a language module's recommendedSetup. */
export type CapabilitySetup = { label: string; command: string; notes?: string };

export type Capability =
  | { available: true }
  | { available: false; reason: string; setup?: CapabilitySetup[] };

export type Capabilities = Record<CapabilityKey, Capability>;
