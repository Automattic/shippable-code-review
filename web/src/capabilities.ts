// Effective capability = the server's base set ∩ the ChangeSet source's
// narrowing (v1-architecture §1.4), with the stream's per-channel `ai.mcp`
// layered in. Pure: the provider in CapabilityProvider.tsx is a thin React
// shell over this, and the def chip's language→key table lives here too.

import { getJson } from "./apiClient";
import {
  CAPABILITY_KEYS,
  type Capabilities,
  type Capability,
  type CapabilityKey,
} from "./primitives/capability";

export interface CapabilityScope {
  /** The active changeset's worktree path; null for a pasted diff, a PR
   *  with no worktree overlay, or no changeset at all. */
  worktreePath: string | null;
}

/** Every key before the base set has arrived. The gate fetches before
 *  children mount, so consumers see this only in tests. */
export const CHECKING: Capability = {
  available: false,
  reason: "checking capabilities",
};

const NEEDS_WORKTREE: Record<CapabilityKey, string | null> = {
  "lsp.typescript": "Load this diff from a local worktree before asking the server for definitions.",
  "lsp.php": "Load this diff from a local worktree before asking the server for definitions.",
  "ai.mcp": "AI via MCP needs a worktree changeset — its comments queue on the worktree channel.",
  "picker.directory": null,
};

export function effectiveCapabilities(
  base: Capabilities | null,
  scope: CapabilityScope,
  streamed: Partial<Record<CapabilityKey, Capability>>,
): Capabilities {
  const out = {} as Capabilities;
  for (const key of CAPABILITY_KEYS) {
    if (!base) {
      out[key] = CHECKING;
      continue;
    }
    const narrow = NEEDS_WORKTREE[key];
    if (narrow !== null && scope.worktreePath === null) {
      out[key] = { available: false, reason: narrow };
      continue;
    }
    out[key] = streamed[key] ?? base[key];
  }
  return out;
}

const LSP_KEY_BY_FILE_LANGUAGE: Record<string, CapabilityKey> = {
  ts: "lsp.typescript",
  tsx: "lsp.typescript",
  typescript: "lsp.typescript",
  js: "lsp.typescript",
  jsx: "lsp.typescript",
  javascript: "lsp.typescript",
  php: "lsp.php",
};

/** Which `lsp.*` key serves a file's language; null when no language
 *  module claims it (markdown, json, python, …). Mirrors the server
 *  modules' `languageIds`. */
export function lspKeyForLanguage(language: string): CapabilityKey | null {
  return LSP_KEY_BY_FILE_LANGUAGE[language.trim().toLowerCase()] ?? null;
}

/** What to tell the user about an unavailable capability: the reason,
 *  then each way to fix it on its own line. */
export function describeUnavailable(
  cap: Extract<Capability, { available: false }>,
): string {
  const setup = (cap.setup ?? []).map((s) => `${s.label}: ${s.command}`);
  return [cap.reason, ...setup].join("\n");
}

export function fetchCapabilities(): Promise<Capabilities> {
  return getJson<Capabilities>("/api/capabilities");
}
