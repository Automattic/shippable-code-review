import { getJson, postJson } from "./apiClient";
import type { ReviewPlan } from "./types";

// The step-7 plan channel: plans are read from the server (rule floor at
// ingest, AI generations posted by an agent through the queue), and
// user-initiated plan/review jobs are queued rather than calling a model
// from the server. Field names differ on the wire — the plans table stores
// §7's names (structure/claims), the client renders ReviewPlan (map/intent)
// — and serverPlanToReviewPlan is the one place that mapping lives.

export interface ServerPlan {
  id: string;
  changesetId: string;
  source: "rule" | "ai";
  headline: string;
  structure: ReviewPlan["map"];
  claims: ReviewPlan["intent"];
  entryPoints: ReviewPlan["entryPoints"];
  generatedBy: string | null;
  createdAt: string;
}

export async function fetchLatestPlan(
  changesetId: string,
): Promise<ServerPlan | null> {
  const body = await getJson<{ plan: ServerPlan | null }>(
    `/api/plans?changesetId=${encodeURIComponent(changesetId)}`,
  );
  return body.plan;
}

export function serverPlanToReviewPlan(p: ServerPlan): ReviewPlan {
  return {
    headline: p.headline,
    intent: p.claims,
    map: p.structure,
    entryPoints: p.entryPoints,
  };
}

/** Mirror of the server's AgentQueueItem — the wire shape queue rows ride
 *  in `agent_queue.created` / `agent_queue.updated` stream events. */
export interface AgentQueueItemWire {
  id: string;
  requestType: "plan" | "review" | "interaction" | "prompt";
  channelPath: string;
  changesetId: string | null;
  status: "pending" | "in_progress" | "done" | "failed";
  requestedAt: string;
  requestedBy: string | null;
  claimedAt: string | null;
  claimedBy: string | null;
  completedAt: string | null;
  resultId: string | null;
  errorMsg: string | null;
}

/** Queues a user-initiated plan/review job. Throws with the server's
 *  message when it refuses (e.g. no agent watching the channel). */
export async function queueAgentJob(
  type: "plan" | "review",
  changesetId: string,
  worktreePath: string,
): Promise<{ id: string }> {
  return postJson<{ id: string }>("/api/agent-queue/jobs", {
    type,
    changesetId,
    worktreePath,
  });
}
