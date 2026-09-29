import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";
import { CAPABILITY_KEYS } from "../../web/src/primitives/capability.ts";

// GET /api/capabilities (step 9, §4.1): the server's base capability set,
// fetched by ServerHealthGate at boot and on its heartbeat. Real createApp
// routing through the inject harness; the values themselves are covered in
// capabilities.test.ts.

let app: InjectedApp;
const ORIGINAL_PATH = process.env.PATH;

beforeEach(async () => {
  app = await startInjectedApp();
});

afterEach(() => {
  app.close();
  process.env.PATH = ORIGINAL_PATH;
});

describe("GET /api/capabilities", () => {
  it("returns one entry per capability key", async () => {
    process.env.PATH = "/dev/null";
    const res = await app.inject({ method: "GET", url: "/api/capabilities" });
    expect(res.status).toBe(200);
    const body = res.body as Record<string, { available: boolean; reason?: string }>;
    expect(Object.keys(body).sort()).toEqual([...CAPABILITY_KEYS].sort());
    expect(body["lsp.typescript"].available).toBe(false);
    expect(body["lsp.typescript"].reason).toBeTruthy();
    expect(body["ai.mcp"]).toEqual({ available: false, reason: "no worktree loaded" });
  });
});
