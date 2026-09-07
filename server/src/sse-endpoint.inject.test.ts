import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";

// Socket-free coverage of GET /api/changesets/:id/stream: only the paths
// that terminate the response. The open-stream behavior (headers, replay,
// resync, live events) holds a socket and lives in sse-stream.test.ts.

let app: InjectedApp;

beforeEach(async () => {
  app = await startInjectedApp();
});

afterEach(() => {
  app.close();
});

describe("GET /api/changesets/:id/stream", () => {
  it("404s with a distinguishable error for an unknown changeset id", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/changesets/wt-nope/stream",
    });
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "unknown changeset" });
  });
});
