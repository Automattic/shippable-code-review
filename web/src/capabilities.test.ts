import { describe, expect, it } from "vitest";
import {
  CHECKING,
  effectiveCapabilities,
  lspKeyForLanguage,
  type CapabilityScope,
} from "./capabilities";
import type { Capabilities } from "./primitives/capability";

// Effective capability = server base ∩ ChangeSet-source narrowing (§1.4),
// as a pure function — the provider is a thin React shell over this.

const BASE: Capabilities = {
  "lsp.typescript": { available: true },
  "lsp.php": { available: false, reason: "No PHP language server discovered." },
  "ai.mcp": { available: false, reason: "no worktree loaded" },
  "picker.directory": { available: true },
};

const WORKTREE: CapabilityScope = { worktreePath: "/wt/a" };
const PASTE: CapabilityScope = { worktreePath: null };

describe("effectiveCapabilities", () => {
  it("with a worktree, the base set passes through and the stream's ai.mcp wins", () => {
    const eff = effectiveCapabilities(BASE, WORKTREE, { "ai.mcp": { available: true } });
    expect(eff["lsp.typescript"]).toEqual({ available: true });
    expect(eff["lsp.php"]).toEqual(BASE["lsp.php"]);
    expect(eff["ai.mcp"]).toEqual({ available: true });
    expect(eff["picker.directory"]).toEqual({ available: true });
  });

  it("without a worktree, lsp.* and ai.mcp narrow off with a reason; the picker is untouched", () => {
    const eff = effectiveCapabilities(BASE, PASTE, { "ai.mcp": { available: true } });
    expect(eff["lsp.typescript"].available).toBe(false);
    if (!eff["lsp.typescript"].available) expect(eff["lsp.typescript"].reason).toMatch(/worktree/);
    expect(eff["ai.mcp"].available).toBe(false);
    if (!eff["ai.mcp"].available) expect(eff["ai.mcp"].reason).toMatch(/worktree/);
    expect(eff["picker.directory"]).toEqual({ available: true });
  });

  it("narrowing never turns an unavailable base key on", () => {
    const eff = effectiveCapabilities(BASE, WORKTREE, {});
    expect(eff["lsp.php"].available).toBe(false);
  });

  it("before the base arrives every key reads as checking", () => {
    const eff = effectiveCapabilities(null, WORKTREE, { "ai.mcp": { available: true } });
    for (const cap of Object.values(eff)) expect(cap).toEqual(CHECKING);
  });
});

describe("lspKeyForLanguage", () => {
  it("maps the file languages the language modules accept", () => {
    for (const lang of ["ts", "tsx", "js", "jsx", "typescript", "javascript"]) {
      expect(lspKeyForLanguage(lang)).toBe("lsp.typescript");
    }
    expect(lspKeyForLanguage("php")).toBe("lsp.php");
    expect(lspKeyForLanguage("PHP")).toBe("lsp.php");
  });

  it("returns null for a language no module claims", () => {
    expect(lspKeyForLanguage("markdown")).toBeNull();
    expect(lspKeyForLanguage("python")).toBeNull();
  });
});
