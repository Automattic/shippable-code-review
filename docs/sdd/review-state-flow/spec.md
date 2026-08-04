# Review state flow — action → expected outcome

Status: **desired state.** Describes what the app should do, not what it currently
does. Where the two disagree, this document wins and the code is wrong.

## Vocabulary

| Term | Means |
|---|---|
| **review** | The durable object. One per source. Spans revisions and holds coverage, sign-offs, comments, verdicts. |
| **revision** | One ingest of the source. New commits produce a new revision under the same review. |
| **coverage** | Lines the cursor has passed over. Accumulates automatically, shown on the rail. |
| **file sign-off** | The deliberate "I'm done with this file" gesture. |
| **verdict** | `approve` or `request changes`. One value at a time, per review, per person. |
| **stale** | Recorded against content that has since changed or moved. |
| **parked** | A review whose reviewer has said they are done for this revision. Remaining unsigned files stop counting as outstanding work. |

## Three invariants

1. Coverage and sign-off are independent. Neither implies the other, neither cascades into the other.
2. Nothing is silently revoked. Change marks things stale; only the reviewer clears staleness.
3. `approve` is the only gated action. Everything else is available at any point.

## Starting

| Action | Outcome |
|---|---|
| Open a worktree or GitHub PR for the first time | Review created; revision 1 ingested |
| Open a source with an existing review, unchanged | That review resumes; no new revision |
| Paste or upload a diff | Scratch view — coverage and sign-off work for the session, no verdict, nothing survives a reload |
| Open a source a teammate is also reviewing | Your own review; no trace of theirs anywhere |

## Moving through it

| Action | Outcome |
|---|---|
| Cursor passes a changed (`+`/`-`) line | That line is covered |
| Cursor passes a context line | Nothing recorded — context never counts toward coverage |
| Scroll with the mouse | Nothing covered |
| Cursor passes the file's last uncovered changed line | File is at full coverage; app offers sign-off |

## Signing off files

| Action | Outcome |
|---|---|
| Sign off a file | Recorded for you, against the current revision |
| Sign off at partial coverage | Allowed, recorded identically — coverage is not a precondition |
| Reach full coverage | Sign-off offered, never applied silently |
| Un-sign a file | Sign-off removed; coverage untouched |
| Open a file with no changed lines (rename, mode change, binary) | Full coverage is vacuously true; sign-off available immediately |

## Comments

| Action | Outcome |
|---|---|
| Leave a comment | Anchored to its line and revision; gates nothing |
| Open the verdict control with comments present | App pre-selects `request changes`; with none, `approve`. Always overridable |

## Recording the verdict

| Action | Outcome |
|---|---|
| Record `request changes` at any point | Stored; no preconditions, no matter how much is unread |
| Recording `request changes` | App asks whether that is all from you or more is coming. The answer sets whether the review reads as parked or still in progress |
| Attempt `approve` with any file unsigned or any sign-off stale | Blocked; app names what is outstanding |
| Attempt `approve` with every file signed off and nothing stale | Allowed |
| Record a verdict | Stored on the review, for you, against the current revision, appended to the verdict history |
| Change a recorded verdict | New value becomes current; the prior one is kept in the history |
| Source merged, closed or deleted | Review freezes read-only; coverage, sign-offs, comments and verdict history preserved |

## A new revision arrives

| Action | Outcome |
|---|---|
| New commits on the source | New revision under the same review |
| File byte-identical at the same path | Coverage and sign-off carry untouched |
| File byte-identical at a new path (rename or move) | Coverage and sign-off carry untouched; the file is flagged *moved* so you are told it happened without being asked to re-read it |
| File changed anywhere in it | Sign-off marked stale |
| Hunk unchanged, sitting at its expected offset | Coverage remaps to the new positions and survives |
| Hunk unchanged, sitting anywhere else | Coverage drops — the code moved, not just the line numbers |
| Hunk content changed | Coverage for that hunk drops |
| Comment on a line that moved or changed | Re-anchors to the code it was about and stays visible |
| File new in this revision | No coverage, no sign-off |
| File deleted in this revision | Drops out of the review's approve requirements |
| Any new revision at all | Verdict marked stale; a parked review un-parks |

### Expected offset

Walk a file top to bottom. Every change contributes a net line delta — a two-line
addition is `+2`, a three-line deletion is `-3`. An untouched hunk's expected start
is its old start plus the accumulated delta of everything above it.

Land on the expected line: the hunk moved because something above it grew or shrank,
which changes nothing about what the code means. Coverage survives.

Land anywhere else: the code itself was moved, and reading it where it used to be
isn't the same as reading it where it is now. Coverage drops.

This needs no symbol data and no tuning constants. It also handles cut-and-paste
for free — code cut from line 30 and pasted at line 200 appears in the new diff as a
deletion plus an addition, so the pasted copy is added lines and starts uncovered.
Code moved *between* files reads as deleted from one and added to the other, so it
is re-read; conservative, and preferred over a heuristic.

## Coming back

| Action | Outcome |
|---|---|
| Reopen a review with a new revision | Revision summary first — what changed, what went stale, what moved, what's new, your prior verdict |
| Reopen a review with no new revision | Straight back into the diff |
| Open a staled file | Rail shows surviving coverage; dropped hunks read as uncovered |
| Cover the dropped hunks and sign off again | That file's staleness clears |
| Clear the last stale sign-off | `approve` becomes available again — the stale verdict does not un-stale itself |

## Other people

Everything above is per person. Several people can review the same source on the
same server; coverage, sign-offs, comments and verdicts are theirs alone and
invisible to each other.

## Open questions

1. **What keys a review to a source.** "Open a source with an existing review"
   assumes the app can tell it is the same source. Worktree path plus branch is the
   obvious key, but it has to survive a branch switch, a detached HEAD, and a
   force-push that rewrites history. Undefined here.
2. **How the app learns a source is gone.** Freezing a review read-only on merge,
   close or delete requires noticing that happened — polling the PR, or checking
   whether the branch still exists. Undefined here.
