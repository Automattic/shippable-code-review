// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { getProgress, postReadLines, postFileSignOff, postChangesetSignOff } from "./progressClient";
import { ApiError } from "./apiClient";

vi.mock("./apiUrl", () => ({
  apiUrl: (path: string) => Promise.resolve(path),
}));

function makeFetch(ok: boolean, status: number, body: unknown) {
  return vi.fn().mockResolvedValue({
    ok,
    status,
    json: () => Promise.resolve(body),
  });
}

describe("getProgress", () => {
  it("GETs /api/progress with the changesetId query-encoded", async () => {
    const snapshot = {
      readLines: [{ path: "a.ts", newRanges: [[1, 3]], oldRanges: [] }],
      fileSignOffs: ["a.ts"],
      reviewedTokens: ["wt:sha:-"],
    };
    const stub = makeFetch(true, 200, snapshot);
    vi.stubGlobal("fetch", stub);

    const result = await getProgress("wt-abc/../weird");

    expect(stub).toHaveBeenCalledOnce();
    const [url] = stub.mock.calls[0] as [string];
    expect(url).toBe("/api/progress?changesetId=wt-abc%2F..%2Fweird");
    expect(result).toEqual(snapshot);
  });

  it("throws ApiError on a non-2xx response", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 400, { error: "identity required" }));
    await expect(getProgress("cs-1")).rejects.toThrow(ApiError);
  });
});

describe("postReadLines", () => {
  it("POSTs changesetId and files to /api/progress/read-lines", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await postReadLines("cs-1", [
      { path: "a.ts", newRanges: [[1, 3]], oldRanges: [] },
    ]);

    expect(stub).toHaveBeenCalledOnce();
    const [url, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/progress/read-lines");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body as string)).toEqual({
      changesetId: "cs-1",
      files: [{ path: "a.ts", newRanges: [[1, 3]], oldRanges: [] }],
    });
  });

  it("throws ApiError on a non-2xx response", async () => {
    vi.stubGlobal("fetch", makeFetch(false, 400, { error: "files must have 500 entries or fewer" }));
    await expect(postReadLines("cs-1", [])).rejects.toThrow(ApiError);
  });
});

describe("postFileSignOff", () => {
  it("POSTs changesetId, path, signedOff to /api/progress/file-sign-off", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await postFileSignOff("cs-1", "src/foo.ts", true);

    const [url, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/progress/file-sign-off");
    expect(JSON.parse(init.body as string)).toEqual({
      changesetId: "cs-1",
      path: "src/foo.ts",
      signedOff: true,
    });
  });

  it("sends signedOff:false for toggle-off", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await postFileSignOff("cs-1", "src/foo.ts", false);

    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string).signedOff).toBe(false);
  });
});

describe("postChangesetSignOff", () => {
  it("POSTs changesetId, reviewToken, signedOff to /api/progress/changeset-sign-off", async () => {
    const stub = makeFetch(true, 200, { ok: true });
    vi.stubGlobal("fetch", stub);

    await postChangesetSignOff("cs-1", "wt:sha1:-", true);

    const [url, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/progress/changeset-sign-off");
    expect(JSON.parse(init.body as string)).toEqual({
      changesetId: "cs-1",
      reviewToken: "wt:sha1:-",
      signedOff: true,
    });
  });
});
