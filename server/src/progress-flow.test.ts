import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { resetForTests } from "./db/index.ts";
import { startTestServer, type TestServer } from "./test-helpers.ts";

const execFileAsync = promisify(execFile);

// End-to-end proof of step 2's progress persistence: ingest → identified
// progress writes → GET round-trip; carry-forward at re-ingest for
// byte-identical files (parent-linked AND the no-parent fallback); the
// identity gate; per-user isolation; and the prefs round-trip. Mirrors
// changeset-persist-flow.test.ts's convention — one continuous story over a
// throwaway git repo, so setup lives in beforeAll/afterAll. Socket test:
// runs in the default tier, verified out-of-sandbox before merge.

const USER_A = "uuid-progress-a";
const USER_B = "uuid-progress-b";

let ts: TestServer;
let baseUrl: string;
let worktreePath: string;
let firstChangesetId: string;
let secondChangesetId: string;

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function getJson(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { headers });
  return { status: res.status, body: await res.json() };
}

const asA = { "X-Shippable-User-Id": USER_A };
const asB = { "X-Shippable-User-Id": USER_B };

async function ingest(parentChangesetId?: string): Promise<string> {
  const r = await postJson(`${baseUrl}/api/worktrees/changeset`, {
    path: worktreePath,
    ...(parentChangesetId ? { parentChangesetId } : {}),
  });
  expect(r.status).toBe(200);
  return r.body.changesetId as string;
}

describe("progress persistence flow: ingest -> writes -> GET -> carry-forward -> isolation -> prefs", () => {
  beforeAll(async () => {
    ts = await startTestServer();
    baseUrl = ts.baseUrl;
    worktreePath = await fs.mkdtemp(
      path.join(os.tmpdir(), "shippable-progress-flow-"),
    );
    await execFileAsync("git", ["init", "--initial-branch=main"], {
      cwd: worktreePath,
    });
    await execFileAsync("git", ["config", "user.email", "t@t"], {
      cwd: worktreePath,
    });
    await execFileAsync("git", ["config", "user.name", "t"], {
      cwd: worktreePath,
    });
    await fs.writeFile(path.join(worktreePath, "a.txt"), "alpha\n");
    await execFileAsync("git", ["add", "."], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "first"], {
      cwd: worktreePath,
    });
    // Two untracked files give the branch view a two-file diff: `stable.txt`
    // stays byte-identical across the story (the carry-forward subject),
    // `churn.txt` changes at every step (the carry-forward control).
    await fs.writeFile(path.join(worktreePath, "stable.txt"), "stable\n");
    await fs.writeFile(path.join(worktreePath, "churn.txt"), "one\n");
  });

  afterAll(async () => {
    await ts.close();
    resetForTests();
    await fs.rm(worktreePath, { recursive: true, force: true });
  });

  it("(1) identified writes round-trip through GET /api/progress", async () => {
    firstChangesetId = await ingest();

    const rl = await postJson(
      `${baseUrl}/api/progress/read-lines`,
      {
        changesetId: firstChangesetId,
        files: [
          { path: "stable.txt", newRanges: [[1, 1]], oldRanges: [] },
          { path: "churn.txt", newRanges: [[1, 1]], oldRanges: [] },
        ],
      },
      asA,
    );
    expect(rl.status).toBe(200);

    const fso = await postJson(
      `${baseUrl}/api/progress/file-sign-off`,
      { changesetId: firstChangesetId, path: "stable.txt", signedOff: true },
      asA,
    );
    expect(fso.status).toBe(200);

    const cso = await postJson(
      `${baseUrl}/api/progress/changeset-sign-off`,
      {
        changesetId: firstChangesetId,
        reviewToken: "wt:sha1:-",
        signedOff: true,
      },
      asA,
    );
    expect(cso.status).toBe(200);

    const got = await getJson(
      `${baseUrl}/api/progress?changesetId=${firstChangesetId}`,
      asA,
    );
    expect(got.status).toBe(200);
    expect(got.body.readLines).toEqual(
      expect.arrayContaining([
        { path: "stable.txt", newRanges: [[1, 1]], oldRanges: [] },
        { path: "churn.txt", newRanges: [[1, 1]], oldRanges: [] },
      ]),
    );
    expect(got.body.fileSignOffs).toEqual(["stable.txt"]);
    expect(got.body.reviewedTokens).toEqual(["wt:sha1:-"]);
  });

  it("(4) identity-less progress requests are rejected with 400", async () => {
    const got = await getJson(
      `${baseUrl}/api/progress?changesetId=${firstChangesetId}`,
    );
    expect(got.status).toBe(400);

    const posted = await postJson(`${baseUrl}/api/progress/read-lines`, {
      changesetId: firstChangesetId,
      files: [],
    });
    expect(posted.status).toBe(400);
  });

  it("(5) a second user sees none of user one's progress", async () => {
    const got = await getJson(
      `${baseUrl}/api/progress?changesetId=${firstChangesetId}`,
      asB,
    );
    expect(got.status).toBe(200);
    expect(got.body).toEqual({
      readLines: [],
      fileSignOffs: [],
      reviewedTokens: [],
      quizResponses: [],
    });
  });

  it("(2) re-ingest with parent carries the unchanged file's rows, not the changed file's, never the changeset sign-off", async () => {
    // The branch-view id is wt-<HEAD sha> — dirty-content edits alone keep
    // the same id (rows keep accruing under it; nothing to carry). Carry
    // exercises id churn, so move HEAD with a bump commit like a real
    // mid-review commit would, and change churn.txt as the control.
    await fs.writeFile(path.join(worktreePath, "bump1.txt"), "bump\n");
    await execFileAsync("git", ["add", "bump1.txt"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "bump1"], {
      cwd: worktreePath,
    });
    await fs.writeFile(path.join(worktreePath, "churn.txt"), "two\n");
    secondChangesetId = await ingest(firstChangesetId);
    expect(secondChangesetId).not.toBe(firstChangesetId);

    const got = await getJson(
      `${baseUrl}/api/progress?changesetId=${secondChangesetId}`,
      asA,
    );
    expect(got.status).toBe(200);
    expect(got.body.readLines).toEqual([
      { path: "stable.txt", newRanges: [[1, 1]], oldRanges: [] },
    ]);
    expect(got.body.fileSignOffs).toEqual(["stable.txt"]);
    expect(got.body.reviewedTokens).toEqual([]);
  });

  it("(3) fresh ingest with no parent falls back to the latest same-workdir+branch changeset as carry source", async () => {
    await fs.writeFile(path.join(worktreePath, "bump2.txt"), "bump\n");
    await execFileAsync("git", ["add", "bump2.txt"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "bump2"], {
      cwd: worktreePath,
    });
    await fs.writeFile(path.join(worktreePath, "churn.txt"), "three\n");
    const thirdChangesetId = await ingest();
    expect(thirdChangesetId).not.toBe(secondChangesetId);

    const got = await getJson(
      `${baseUrl}/api/progress?changesetId=${thirdChangesetId}`,
      asA,
    );
    expect(got.status).toBe(200);
    expect(got.body.readLines).toEqual([
      { path: "stable.txt", newRanges: [[1, 1]], oldRanges: [] },
    ]);
    expect(got.body.fileSignOffs).toEqual(["stable.txt"]);
    expect(got.body.reviewedTokens).toEqual([]);
  });

  it("(6) prefs round-trip: set, read back, delete on null, per-user isolation", async () => {
    const set = await postJson(
      `${baseUrl}/api/prefs`,
      { key: "theme", value: "dollhouse" },
      asA,
    );
    expect(set.status).toBe(200);

    const gotA = await getJson(`${baseUrl}/api/prefs`, asA);
    expect(gotA.status).toBe(200);
    expect(gotA.body.prefs).toEqual({ theme: "dollhouse" });

    const gotB = await getJson(`${baseUrl}/api/prefs`, asB);
    expect(gotB.body.prefs).toEqual({});

    const noIdentity = await getJson(`${baseUrl}/api/prefs`);
    expect(noIdentity.status).toBe(400);

    const del = await postJson(
      `${baseUrl}/api/prefs`,
      { key: "theme", value: null },
      asA,
    );
    expect(del.status).toBe(200);
    const afterDelete = await getJson(`${baseUrl}/api/prefs`, asA);
    expect(afterDelete.body.prefs).toEqual({});
  });
});
