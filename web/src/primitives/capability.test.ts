import { describe, expect, it } from "vitest";
import { CAPABILITY_KEYS, type Capabilities, type Capability } from "./capability";

describe("Capability", () => {
  it("an unavailable capability carries a reason", () => {
    const cap: Capability = { available: false, reason: "no agent is watching this worktree" };
    expect(cap.available === false && cap.reason.length > 0).toBe(true);
  });

  it("an unavailable capability may carry setup hints", () => {
    const cap: Capability = {
      available: false,
      reason: "No PHP language server discovered.",
      setup: [{ label: "npm (global)", command: "npm i -g intelephense" }],
    };
    expect(cap.available === false && cap.setup?.[0].command).toBe("npm i -g intelephense");
  });

  it("an available capability has no reason field", () => {
    const cap: Capability = { available: true };
    // @ts-expect-error — reason exists only on the unavailable variant
    void cap.reason;
    expect(cap.available).toBe(true);
  });

  it("the key list is exactly what the server can compute", () => {
    expect([...CAPABILITY_KEYS].sort()).toEqual(
      ["ai.mcp", "lsp.php", "lsp.typescript", "picker.directory"].sort(),
    );
    const caps: Partial<Capabilities> = { "ai.mcp": { available: false, reason: "no watcher" } };
    expect(caps["ai.mcp"]?.available).toBe(false);
  });
});
