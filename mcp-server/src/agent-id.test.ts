import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { loadOrMintAgentId } from "./agent-id.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function tempIdPath(): string {
  return join(mkdtempSync(join(tmpdir(), "shippable-agent-id-")), "agent-id");
}

describe("loadOrMintAgentId", () => {
  it("mints a UUID and persists it on first call", () => {
    const path = tempIdPath();
    const id = loadOrMintAgentId({ path });
    expect(id).toMatch(UUID_RE);
    expect(readFileSync(path, "utf8").trim()).toBe(id);
  });

  it("returns the stored id on a later call instead of minting", () => {
    const path = tempIdPath();
    const first = loadOrMintAgentId({ path });
    const second = loadOrMintAgentId({ path });
    expect(second).toBe(first);
  });

  it("re-mints over a file that does not hold a UUID", () => {
    const path = tempIdPath();
    writeFileSync(path, "not-a-uuid\n");
    const id = loadOrMintAgentId({ path });
    expect(id).toMatch(UUID_RE);
    expect(readFileSync(path, "utf8").trim()).toBe(id);
  });

  it("creates missing parent directories", () => {
    const path = join(
      mkdtempSync(join(tmpdir(), "shippable-agent-id-")),
      "nested",
      "deeper",
      "agent-id",
    );
    const id = loadOrMintAgentId({ path });
    expect(readFileSync(path, "utf8").trim()).toBe(id);
  });

  it("falls back to an in-memory id when no path is resolvable", () => {
    const id = loadOrMintAgentId({ path: null });
    expect(id).toMatch(UUID_RE);
  });
});
