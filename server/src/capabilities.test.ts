import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getCapabilities, LSP_KEY_BY_LANGUAGE_ID } from "./capabilities.ts";
import { LANGUAGES } from "./languages/index.ts";
import { CAPABILITY_KEYS } from "../../web/src/primitives/capability.ts";

// The server's base capability set (step 9, §1.4). Discovery is driven the
// same way definitions.test.ts drives it — PATH and the SHIPPABLE_*_LSP
// overrides — so these run against the real language modules.

let tmpRoot: string;
const ORIGINAL_PATH = process.env.PATH;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "shippable-caps-"));
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  process.env.PATH = ORIGINAL_PATH;
  delete process.env.SHIPPABLE_TYPESCRIPT_LSP;
  delete process.env.SHIPPABLE_PHP_LSP;
});

describe("getCapabilities", () => {
  it("reports every key, and nothing else", () => {
    const caps = getCapabilities({ platform: "darwin" });
    expect(Object.keys(caps).sort()).toEqual([...CAPABILITY_KEYS].sort());
  });

  it("maps every language module to an lsp.* key", () => {
    for (const module of LANGUAGES) {
      expect(LSP_KEY_BY_LANGUAGE_ID[module.id], module.id).toMatch(/^lsp\./);
    }
    // ...and every lsp.* key back to a module — a key with nothing to
    // compute it is exactly what the trimmed key set forbids.
    const lspKeys = CAPABILITY_KEYS.filter((k) => k.startsWith("lsp."));
    expect(Object.values(LSP_KEY_BY_LANGUAGE_ID).sort()).toEqual(lspKeys.sort());
  });

  it("an undiscovered language server is unavailable with the module's reason and setup", () => {
    process.env.PATH = "/dev/null";
    const caps = getCapabilities({ platform: "darwin" });
    const php = caps["lsp.php"];
    expect(php.available).toBe(false);
    if (php.available) return;
    expect(php.reason).toBe("No PHP language server discovered.");
    expect(php.setup?.length).toBeGreaterThan(0);
    expect(php.setup?.every((s) => s.label && s.command)).toBe(true);
    // The commands live in `setup` only — a reason that repeats them shows
    // every install line twice wherever both are rendered.
    for (const s of php.setup ?? []) expect(php.reason).not.toContain(s.command);
  });

  it("a discovered language server is available with no reason", () => {
    const binDir = path.join(tmpRoot, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "intelephense"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    process.env.PATH = binDir;
    expect(getCapabilities({ platform: "darwin" })["lsp.php"]).toEqual({ available: true });
  });

  it("the directory picker exists only on macOS", () => {
    expect(getCapabilities({ platform: "darwin" })["picker.directory"]).toEqual({ available: true });
    const linux = getCapabilities({ platform: "linux" })["picker.directory"];
    expect(linux.available).toBe(false);
    if (!linux.available) expect(linux.reason).toMatch(/macOS/);
  });

  it("ai.mcp in the base set is a placeholder — presence rides the stream", () => {
    const cap = getCapabilities({ platform: "darwin" })["ai.mcp"];
    expect(cap.available).toBe(false);
    if (!cap.available) expect(cap.reason).toBe("no worktree loaded");
  });
});
