import { useState } from "react";
import { postJson } from "./apiClient";
import {
  EmptyDiffError,
  fetchWorktreeChangeset,
  fetchWorktreeCommits,
} from "./worktreeChangeset";
import type { LoadOpts } from "./worktreeChangeset";
import { warmCodeGraph } from "./codeGraphClient";
import type { ChangeSet } from "./types";
import type { RecentSource } from "./recents";

const WORKTREES_DIR_KEY = "shippable.worktreesDir";

export interface Worktree {
  path: string;
  branch: string | null;
  head: string;
  isMain: boolean;
}

/** "current" (default): deliver to the active window via onLoad as normal.
 *  "new-window": caller wants the result handed off to a fresh window
 *  instead — onLoad gets the same args plus this hint and decides what
 *  to do. */
export type LoadTarget = "current" | "new-window";

interface Props {
  onLoad: (cs: ChangeSet, source: RecentSource, target: LoadTarget) => void;
}

export function useWorktreeLoader({ onLoad }: Props) {
  const [err, setErr] = useState<string | null>(null);
  const [wtDir, setWtDir] = useState(
    () => localStorage.getItem(WORKTREES_DIR_KEY) ?? "",
  );
  const [wtBusy, setWtBusy] = useState(false);
  const [wtPickerBusy, setWtPickerBusy] = useState(false);
  const [wtList, setWtList] = useState<Worktree[] | null>(null);
  const [wtLoadingPath, setWtLoadingPath] = useState<string | null>(null);
  const [showManualPath, setShowManualPath] = useState(false);
  const [wtEmpty, setWtEmpty] = useState<{
    path: string;
    message: string;
  } | null>(null);

  async function scanWorktrees(dirOverride?: string) {
    const dir = (dirOverride ?? wtDir).trim();
    if (!dir) return;
    setErr(null);
    setWtBusy(true);
    setWtList(null);
    try {
      const { worktrees } = await postJson<{ worktrees: Worktree[] }>(
        "/api/worktrees/list",
        { dir },
      );
      localStorage.setItem(WORKTREES_DIR_KEY, dir);
      setWtDir(dir);
      setWtList(worktrees);
      if (worktrees.length === 0) {
        setErr(`No worktrees found in ${dir}.`);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setErr(`Scan failed: ${msg}`);
    } finally {
      setWtBusy(false);
    }
  }

  async function pickDirectory() {
    setErr(null);
    setWtPickerBusy(true);
    try {
      const json = await postJson<
        { path: string } | { cancelled: true }
      >("/api/worktrees/pick-directory", {
        startPath: wtDir.trim() || undefined,
      });
      if ("cancelled" in json) return;
      setShowManualPath(false);
      await scanWorktrees(json.path);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setShowManualPath(true);
      setErr(`Choose folder failed: ${msg}`);
    } finally {
      setWtPickerBusy(false);
    }
  }

  async function loadFromWorktree(
    wt: Worktree,
    opts?: LoadOpts,
    target: LoadTarget = "current",
  ) {
    setErr(null);
    setWtLoadingPath(wt.path);
    try {
      // Warm the LSP index before the diff fetch so the first diagram
      // render isn't where the indexer wait lands. Fire and forget — the
      // diff path doesn't block on it; intelephense services concurrent
      // requests once initialize resolves.
      void warmCodeGraph(wt.path, "HEAD");
      const cs = await fetchWorktreeChangeset(wt, opts);
      setWtEmpty(null);
      onLoad(
        cs,
        { kind: "worktree", path: wt.path, branch: wt.branch },
        target,
      );
    } catch (e) {
      if (e instanceof EmptyDiffError) {
        // Don't pre-clear before the fetch — repeat-clicks on a row already
        // in the empty state would otherwise close-and-reopen the picker
        // with no visible change, looking like "nothing happened".
        setWtEmpty({ path: wt.path, message: e.summary });
      } else {
        setWtEmpty(null);
        const msg = e instanceof Error ? e.message : String(e);
        setErr(`Load failed: ${msg}`);
      }
    } finally {
      setWtLoadingPath(null);
    }
  }

  return {
    err,
    fetchCommits: fetchWorktreeCommits,
    loadFromWorktree,
    pickDirectory,
    scanWorktrees,
    setShowManualPath,
    setWtDir,
    showManualPath,
    wtBusy,
    wtDir,
    wtEmpty,
    clearWtEmpty: () => setWtEmpty(null),
    wtList,
    wtLoadingPath,
    wtPickerBusy,
  };
}
