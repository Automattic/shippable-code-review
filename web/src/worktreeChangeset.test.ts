// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { fetchWorktreeChangeset } from "./worktreeChangeset";

vi.mock("./apiUrl", () => ({
  apiUrl: (path: string) => Promise.resolve(path),
}));

// fetchWorktreeChangeset also warms the LSP-backed code graph; stub it out
// so these tests only exercise the changeset fetch + id adoption.
vi.mock("./codeGraphClient", () => ({
  fetchDiffCodeGraph: vi.fn().mockResolvedValue(null),
}));

const DIFF = [
  "diff --git a/foo.ts b/foo.ts",
  "new file mode 100644",
  "--- /dev/null",
  "+++ b/foo.ts",
  "@@ -0,0 +1,1 @@",
  "+hello",
].join("\n");

function makeFetch(body: unknown) {
  return vi.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  });
}

function makeResponseBody(overrides: Record<string, unknown> = {}) {
  return {
    diff: DIFF,
    sha: "abcdef0123456789",
    subject: "test commit",
    author: "tester",
    date: "2026-01-01T00:00:00.000Z",
    branch: "main",
    changesetId: "wt-abcdef012345",
    ...overrides,
  };
}

describe("fetchWorktreeChangeset", () => {
  it("omits parentChangesetId from the body when not passed", async () => {
    const stub = makeFetch(makeResponseBody());
    vi.stubGlobal("fetch", stub);

    await fetchWorktreeChangeset({ path: "/tmp/wt", branch: "main" });

    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    const sentBody = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sentBody).not.toHaveProperty("parentChangesetId");
  });

  it("carries parentChangesetId in the body when passed", async () => {
    const stub = makeFetch(makeResponseBody());
    vi.stubGlobal("fetch", stub);

    await fetchWorktreeChangeset(
      { path: "/tmp/wt", branch: "main" },
      undefined,
      "wt-old-parent",
    );

    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    const sentBody = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(sentBody.parentChangesetId).toBe("wt-old-parent");
  });

  it("uses the server-returned changesetId as the ChangeSet id", async () => {
    vi.stubGlobal(
      "fetch",
      makeFetch(makeResponseBody({ changesetId: "wt-server-minted-id" })),
    );

    const cs = await fetchWorktreeChangeset({ path: "/tmp/wt", branch: "main" });

    expect(cs.id).toBe("wt-server-minted-id");
  });
});
