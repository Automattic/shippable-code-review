import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { getDb, resetForTests } from "./db/index.ts";
import { getChangeset, listDiffFiles } from "./db/changeset-store.ts";
import { getInteractionsByChangeset } from "./db/interaction-store.ts";
import { startTestServer, type TestServer } from "./test-helpers.ts";

const execFileAsync = promisify(execFile);

// End-to-end proof that a worktree load persists a changeset + diff_files
// row, that the returned changesetId is the same id an interaction lines up
// against, and that refreshes chain through parent_changeset_id (dropped
// server-side when the reviewed checkout switched branches). Mirrors
// identity-flow.test.ts's convention (startTestServer, throwaway git repo,
// default tier); unlike that file, the scenarios are one continuous story —
// each step depends on git/DB state the previous step left — so setup lives
// in beforeAll/afterAll rather than beforeEach, matching index.test.ts's
// range-changeset describe block.

let ts: TestServer;
let baseUrl: string;
let worktreePath: string;
let firstChangesetId: string;
let secondChangesetId: string;

async function postJson(
  url: string,
  body: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe("changeset persistence flow: worktree load -> changesets/diff_files -> interactions line-up -> parent chain", () => {
  beforeAll(async () => {
    ts = await startTestServer();
    baseUrl = ts.baseUrl;
    worktreePath = await fs.mkdtemp(
      path.join(os.tmpdir(), "shippable-changeset-flow-"),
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
  });

  afterAll(async () => {
    await ts.close();
    resetForTests();
    await fs.rm(worktreePath, { recursive: true, force: true });
  });

  it("(1)+(5): a branch-view load with no parentChangesetId persists a changesets row + matching diff_files, and the response carries changesetId alongside every classic field", async () => {
    // Untracked file — the branch view (main == HEAD, no upstream) only has
    // content in its diff via dirty/untracked work; see worktrees.ts's
    // branchChangeset base-resolution comment.
    await fs.writeFile(path.join(worktreePath, "b.txt"), "beta\n");

    const r = await postJson(`${baseUrl}/api/worktrees/changeset`, {
      path: worktreePath,
    });
    expect(r.status).toBe(200);

    // Classic fields (today's contract) are all still present — the only
    // wire delta this step adds is `changesetId`.
    for (const field of [
      "diff",
      "sha",
      "subject",
      "author",
      "date",
      "branch",
      "state",
      "parentSha",
      "fileContents",
    ]) {
      expect(r.body).toHaveProperty(field);
    }
    expect(typeof r.body.changesetId).toBe("string");
    expect(r.body.diff).toContain("+++ b/b.txt");
    firstChangesetId = r.body.changesetId;

    const stored = getChangeset(firstChangesetId);
    expect(stored).toBeDefined();
    expect(stored?.sourceType).toBe("worktree");
    expect(stored?.parentChangesetId).toBeNull();
    expect(stored?.source).toEqual({
      workdir: worktreePath,
      branch: "main",
      identifier: r.body.sha,
      dirty: r.body.state.dirty,
    });

    const files = listDiffFiles(firstChangesetId);
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe("b.txt");
    expect(files[0].status).toBe("added");
  });

  it("(2): POST /api/interactions with that changesetId lines up against the persisted changesets row", async () => {
    const up = await postJson(`${baseUrl}/api/interactions`, {
      id: "ix-flow-1",
      changesetId: firstChangesetId,
      target: "line",
      intent: "comment",
      author: "romina",
      authorRole: "human",
      body: "looks good",
    });
    expect(up.status).toBe(200);

    const rows = getInteractionsByChangeset(firstChangesetId);
    const row = rows.find((r) => r.id === "ix-flow-1");
    expect(row).toBeDefined();
    expect(row?.changesetId).toBe(firstChangesetId);
    // The line-up proof: the interaction's changeset_id resolves to a real
    // persisted changesets row, not just a matching string.
    expect(getChangeset(row!.changesetId!)).toBeDefined();
  });

  it("(3): committing a new change and reloading with parentChangesetId links the second row to the first", async () => {
    await execFileAsync("git", ["add", "b.txt"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "second"], {
      cwd: worktreePath,
    });
    // A fresh untracked file so the branch view still has diff content —
    // b.txt is now committed and matches main's own tip.
    await fs.writeFile(path.join(worktreePath, "c.txt"), "gamma\n");

    const r = await postJson(`${baseUrl}/api/worktrees/changeset`, {
      path: worktreePath,
      parentChangesetId: firstChangesetId,
    });
    expect(r.status).toBe(200);
    secondChangesetId = r.body.changesetId;
    expect(secondChangesetId).not.toBe(firstChangesetId);

    const stored = getChangeset(secondChangesetId);
    expect(stored?.parentChangesetId).toBe(firstChangesetId);

    const files = listDiffFiles(secondChangesetId);
    expect(files.map((f) => f.path)).toEqual(["c.txt"]);
  });

  it("(4): reloading the same state again is idempotent — still exactly one row per snapshot", async () => {
    const countBefore = (
      getDb().prepare("SELECT COUNT(*) as c FROM changesets").get() as {
        c: number;
      }
    ).c;

    const r = await postJson(`${baseUrl}/api/worktrees/changeset`, {
      path: worktreePath,
      parentChangesetId: secondChangesetId,
    });
    expect(r.status).toBe(200);
    expect(r.body.changesetId).toBe(secondChangesetId);

    const countAfter = (
      getDb().prepare("SELECT COUNT(*) as c FROM changesets").get() as {
        c: number;
      }
    ).c;
    expect(countAfter).toBe(countBefore);
    expect(listDiffFiles(secondChangesetId)).toHaveLength(1);
    expect(getChangeset(secondChangesetId)?.parentChangesetId).toBe(
      firstChangesetId,
    );
  });

  it("branch-switch guard: a parentChangesetId naming a changeset from a different branch persists with a null parent", async () => {
    await execFileAsync("git", ["checkout", "-b", "feature-branch"], {
      cwd: worktreePath,
    });
    await fs.writeFile(path.join(worktreePath, "d.txt"), "delta\n");
    await execFileAsync("git", ["add", "d.txt"], { cwd: worktreePath });
    await execFileAsync("git", ["commit", "-m", "third"], {
      cwd: worktreePath,
    });

    const r = await postJson(`${baseUrl}/api/worktrees/changeset`, {
      path: worktreePath,
      parentChangesetId: secondChangesetId,
    });
    expect(r.status).toBe(200);
    expect(r.body.branch).toBe("feature-branch");
    const thirdChangesetId = r.body.changesetId;
    expect(thirdChangesetId).not.toBe(secondChangesetId);

    expect(getChangeset(secondChangesetId)?.source.branch).toBe("main");
    expect(getChangeset(thirdChangesetId)?.parentChangesetId).toBeNull();
  });
});
