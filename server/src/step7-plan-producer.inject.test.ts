import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import * as agentQueue from "./agent-queue.ts";
import { getDb, resetForTests } from "./db/index.ts";
import { setPref } from "./db/prefs-store.ts";
import { startInjectedApp, type InjectedApp } from "./test-helpers.ts";

const execFileAsync = promisify(execFile);

// The step-7 plan producer: a worktree ingest auto-enqueues a `plan` queue
// job — but only when an agent is watching the channel and the requester's
// autoQueuePlan pref allows it. Driven through the real createApp() request
// listener with a throwaway git repo.

let repo: string;

beforeAll(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "shippable-plan-producer-"));
  await execFileAsync("git", ["init", "--initial-branch=main"], { cwd: repo });
  await execFileAsync("git", ["config", "user.email", "t@t"], { cwd: repo });
  await execFileAsync("git", ["config", "user.name", "t"], { cwd: repo });
  await fs.writeFile(path.join(repo, "a.txt"), "alpha\n");
  await execFileAsync("git", ["add", "."], { cwd: repo });
  await execFileAsync("git", ["commit", "-m", "first"], { cwd: repo });
  // Untracked file so the branch view has diff content.
  await fs.writeFile(path.join(repo, "b.txt"), "beta\n");
});

afterAll(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

let app: InjectedApp;

beforeEach(async () => {
  app = await startInjectedApp();
});

afterEach(() => {
  app.close();
  agentQueue.resetForTests();
  resetForTests();
});

async function ingest(headers: Record<string, string> = {}) {
  return app.inject({
    method: "POST",
    url: "/api/worktrees/changeset",
    headers,
    body: { path: repo },
  });
}

function planJobs(): Array<Record<string, unknown>> {
  return getDb()
    .prepare("SELECT * FROM agent_queue WHERE request_type = 'plan'")
    .all() as Array<Record<string, unknown>>;
}

describe("plan-job auto-enqueue at ingest", () => {
  it("enqueues a pending plan job when a watcher is present", async () => {
    agentQueue.markWatchPoll(repo);
    const r = await ingest({ "x-shippable-user-id": "u-romina" });
    expect(r.status).toBe(200);
    const jobs = planJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].status).toBe("pending");
    expect(jobs[0].channel_path).toBe(repo);
    expect(jobs[0].changeset_id).toBe(r.body.changesetId);
    expect(jobs[0].requested_by).toBe("u-romina");
  });

  it("does not enqueue when no watcher is present", async () => {
    const r = await ingest({ "x-shippable-user-id": "u-romina" });
    expect(r.status).toBe(200);
    expect(planJobs()).toHaveLength(0);
  });

  it("does not enqueue when the requester turned autoQueuePlan off", async () => {
    agentQueue.markWatchPoll(repo);
    setPref("u-romina", "autoQueuePlan", JSON.stringify(false));
    const r = await ingest({ "x-shippable-user-id": "u-romina" });
    expect(r.status).toBe(200);
    expect(planJobs()).toHaveLength(0);
  });

  it("does not stack a second pending plan job on re-ingest", async () => {
    agentQueue.markWatchPoll(repo);
    await ingest({ "x-shippable-user-id": "u-romina" });
    await ingest({ "x-shippable-user-id": "u-romina" });
    expect(planJobs().filter((j) => j.status === "pending")).toHaveLength(1);
  });
});
