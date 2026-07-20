import { parseDiff } from "../../web/src/parseDiff.ts";
import { getChangeset, insertChangeset } from "./db/changeset-store.ts";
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
  if (fromRef && toRef) {
    return `wt-range-${fromRef.slice(0, 7)}-${sha.slice(0, 7)}${includeDirty ? "-d" : ""}`;
  }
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

  insertChangeset(
    {
      id,
      parentChangesetId: linkedParentId,
      sourceType: "worktree",
      source,
      ingestedAt: new Date().toISOString(),
    },
    files,
  );

  return id;
}
