import { parseDiff } from "../../web/src/parseDiff.ts";
import { planReview } from "../../web/src/plan.ts";
import { remapFileRanges } from "../../web/src/readLineRanges.ts";
import type { DiffLine } from "../../web/src/types.ts";
import {
  findLatestChangesetByWorkdirAndBranch,
  getChangeset,
  insertChangeset,
  listDiffFileJson,
} from "./db/changeset-store.ts";
import {
  copyForwardProgress,
  copyForwardRemappedFile,
} from "./db/progress-store.ts";
import { insertPlan } from "./db/plan-store.ts";
import type { ChangesetResult } from "./worktrees.ts";

// Reproduces the changeset id the client mints in
// `web/src/worktreeChangeset.ts` so ids stay byte-identical once the server
// takes over minting them.

export interface ChangesetRequestOpts {
  fromRef?: string;
  toRef?: string;
  includeDirty?: boolean;
}

export function deriveChangesetId(opts: {
  fromRef?: string;
  toRef?: string;
  includeDirty?: boolean;
  sha: string;
}): string {
  const { fromRef, toRef, includeDirty, sha } = opts;
  // A dirty view's sha is `dirty:<contentHash>` (worktrees.ts stateFor) —
  // identity is content-addressed per §1.3, and the hash is the identity.
  const dirtyHash = sha.startsWith("dirty:") ? sha.slice("dirty:".length) : null;
  if (fromRef && toRef) {
    const base = dirtyHash ?? sha;
    return `wt-range-${fromRef.slice(0, 7)}-${base.slice(0, 7)}${includeDirty ? "-d" : ""}`;
  }
  if (dirtyHash) return `wt-dirty-${dirtyHash.slice(0, 12)}`;
  return `wt-${sha.slice(0, 12)}`;
}

/**
 * Parses `result.diff`, derives the changeset id, and persists a changeset +
 * diff_files row for each parsed file. Always returns the derived id, even
 * when nothing was written (empty diff). Throws on failure — the caller
 * (the HTTP handler) owns the best-effort catch.
 */
export function persistIngestedChangeset(args: {
  worktreePath: string;
  requestOpts?: ChangesetRequestOpts;
  parentChangesetId?: string | null;
  result: ChangesetResult;
}): string {
  const { worktreePath, requestOpts, result } = args;
  const parentChangesetId = args.parentChangesetId || null;

  const id = deriveChangesetId({
    fromRef: requestOpts?.fromRef,
    toRef: requestOpts?.toRef,
    includeDirty: requestOpts?.includeDirty,
    sha: result.sha,
  });

  const cs = parseDiff(result.diff, { id });
  if (cs.files.length === 0) return id;

  const files = cs.files.map((file) => ({
    path: file.path,
    status: file.status,
    file: {
      language: file.language,
      hunks: file.hunks.map((hunk) => ({
        header: hunk.header,
        oldStart: hunk.oldStart,
        oldCount: hunk.oldCount,
        newStart: hunk.newStart,
        newCount: hunk.newCount,
        lines: hunk.lines,
      })),
    },
  }));

  const source: Record<string, unknown> = {
    workdir: worktreePath,
    branch: result.branch,
    identifier: result.sha,
    dirty: result.state.dirty,
  };
  if (requestOpts?.fromRef && requestOpts.toRef) {
    source.range = {
      fromRef: requestOpts.fromRef,
      toRef: requestOpts.toRef,
      includeDirty: requestOpts.includeDirty,
    };
  }

  // A parent link means "new revision of the same work" — drop it if the
  // reviewed checkout switched branches between the parent's ingest and this
  // one (e.g. someone ran `git checkout` between load and refresh). No
  // parent row to compare against (bad id, or raced with the parent's own
  // insert) isn't evidence of a switch, so it's stored verbatim.
  const parent = parentChangesetId ? getChangeset(parentChangesetId) : undefined;
  const linkedParentId =
    parent && parent.source.branch !== result.branch ? null : parentChangesetId;

  // Carry-forward source: the surviving parent link, else (fresh load, or a
  // parent the branch-switch guard just dropped) the latest prior changeset
  // for this workdir+branch. This is carry-forward only — it never changes
  // linkedParentId, which insertChangeset stores as the real parent link. A
  // detached-HEAD checkout (result.branch === null) has no fallback: two
  // nulls don't mean "same branch".
  const carrySourceId =
    linkedParentId ??
    (result.branch
      ? (findLatestChangesetByWorkdirAndBranch(worktreePath, result.branch)?.id ?? null)
      : null);

  const sourceId = carrySourceId; // re-bind so the closure below narrows to `string`
  const onInserted = sourceId
    ? () => {
        const plan = carryPlan(files, sourceId);
        copyForwardProgress(id, sourceId, plan.verbatim);
        for (const s of plan.remapped) {
          copyForwardRemappedFile(id, sourceId, s.path, s.carrySignOff, (ranges) =>
            remapFileRanges(s.parentHunks, s.childHunks, ranges),
          );
        }
      }
    : undefined;

  insertChangeset(
    {
      id,
      parentChangesetId: linkedParentId,
      sourceType: "worktree",
      source,
      ingestedAt: new Date().toISOString(),
    },
    files,
    onInserted,
  );

  // The rule plan floor (§7 lifecycle 1, step 7): every ingest appends its
  // own source='rule' generation, no key or agent required. The generator is
  // the client's — one source of truth; the server already imports web
  // modules. Headline prefers the commit subject the git layer resolved
  // (parseDiff has no title to offer).
  const rulePlan = planReview(cs);
  insertPlan({
    changesetId: id,
    source: "rule",
    headline: result.subject || rulePlan.headline,
    structure: rulePlan.map,
    claims: rulePlan.intent,
    entryPoints: rulePlan.entryPoints,
  });

  return id;
}

interface StoredFileJson {
  hunks: Array<{ lines: DiffLine[] }>;
}

interface CarryPlan {
  /** file_json byte-identical — rows copy verbatim. Compared against the
   *  exact serialization insertChangeset stringifies and the source's raw
   *  stored TEXT, so neither side can drift from key-order differences. */
  verbatim: string[];
  /** At least one hunk's line content survives at a different position.
   *  Read-line ranges remap over the matched hunk pairs (parallel arrays);
   *  the file sign-off copies only when EVERY hunk matched in order — the
   *  same whole-file bar the client's re-key uses for the reviewed tick. */
  remapped: Array<{
    path: string;
    parentHunks: Array<{ lines: DiffLine[] }>;
    childHunks: Array<{ lines: DiffLine[] }>;
    carrySignOff: boolean;
  }>;
}

/**
 * Classifies the child's files against `sourceId`'s stored snapshot for
 * carry-forward. The bar is CONTENT identity, not byte identity, and it is
 * per HUNK — the same `kind|text` rule the client's v8 content keys used.
 * An edit touching one hunk resets only that hunk's read lines; a rebase
 * that only moves line numbers resets nothing.
 */
function carryPlan(
  files: Array<{ path: string; status: string; file: Record<string, unknown> }>,
  sourceId: string,
): CarryPlan {
  const sourceByPath = new Map(
    listDiffFileJson(sourceId).map((f) => [f.path, f.fileJson]),
  );
  const plan: CarryPlan = { verbatim: [], remapped: [] };
  for (const f of files) {
    const sourceJson = sourceByPath.get(f.path);
    if (sourceJson === undefined) continue;
    if (sourceJson === JSON.stringify(f.file)) {
      plan.verbatim.push(f.path);
      continue;
    }
    const parentHunks = (JSON.parse(sourceJson) as StoredFileJson).hunks;
    const childHunks = (f.file as unknown as StoredFileJson).hunks;
    const pairs = matchHunksByContent(parentHunks, childHunks);
    if (pairs.parentHunks.length === 0) continue;
    plan.remapped.push({
      path: f.path,
      ...pairs,
      carrySignOff: sameLineContent(parentHunks, childHunks),
    });
  }
  return plan;
}

function sameLineContent(
  a: Array<{ lines: DiffLine[] }>,
  b: Array<{ lines: DiffLine[] }>,
): boolean {
  if (a.length !== b.length) return false;
  return a.every((hunk, i) => {
    const other = b[i].lines;
    return (
      hunk.lines.length === other.length &&
      hunk.lines.every(
        (line, k) => line.kind === other[k].kind && line.text === other[k].text,
      )
    );
  });
}

/** Pairs parent hunks with content-identical child hunks (parallel arrays).
 *  Duplicate content pairs in order, each child hunk consumed once. */
function matchHunksByContent(
  parent: Array<{ lines: DiffLine[] }>,
  child: Array<{ lines: DiffLine[] }>,
): { parentHunks: Array<{ lines: DiffLine[] }>; childHunks: Array<{ lines: DiffLine[] }> } {
  const key = (h: { lines: DiffLine[] }) =>
    h.lines.map((l) => `${l.kind}|${l.text}`).join("\n");
  const unclaimed = new Map<string, Array<{ lines: DiffLine[] }>>();
  for (const hunk of child) {
    const k = key(hunk);
    const queue = unclaimed.get(k);
    if (queue) queue.push(hunk);
    else unclaimed.set(k, [hunk]);
  }
  const parentHunks: Array<{ lines: DiffLine[] }> = [];
  const childHunks: Array<{ lines: DiffLine[] }> = [];
  for (const hunk of parent) {
    const match = unclaimed.get(key(hunk))?.shift();
    if (!match) continue;
    parentHunks.push(hunk);
    childHunks.push(match);
  }
  return { parentHunks, childHunks };
}
