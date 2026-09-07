import "./StatusBar.css";
import type { StatusBarViewModel } from "../view";

/** The active changeset's live review job, from agent_queue stream
 *  events. Null (or a done job) renders no chip. */
export interface ReviewJobChip {
  status: "pending" | "in_progress" | "failed";
  errorMsg: string | null;
}

interface Props {
  viewModel: StatusBarViewModel;
  transientHint?: string | null;
  reviewJob?: ReviewJobChip | null;
}

const REVIEW_CHIP_LABEL: Record<ReviewJobChip["status"], string> = {
  pending: "◌ review queued",
  in_progress: "⟳ agent reviewing…",
  failed: "⚠ review failed",
};

export function StatusBar({ viewModel, transientHint, reviewJob }: Props) {
  return (
    <footer className="statusbar">
      <span className="statusbar__cell">{viewModel.lineDisplay}</span>
      <span className="statusbar__cell">{viewModel.hunkDisplay}</span>
      <span className="statusbar__cell">{viewModel.fileDisplay}</span>
      <span
        className="statusbar__cell statusbar__cell--read"
        title="cursor visits — auto-tracked"
      >
        {viewModel.readDisplay}
      </span>
      <span
        className="statusbar__cell statusbar__cell--cov"
        title="files signed off via Shift+M"
      >
        {viewModel.filesDisplay}
      </span>
      {viewModel.changesetSignOffDisplay !== null && (
        <span
          className={
            "statusbar__cell statusbar__cell--changeset" +
            (viewModel.changesetSignedOff
              ? " statusbar__cell--changeset-on"
              : "")
          }
          title={
            viewModel.changesetSignedOff
              ? "changeset signed off at this revision · Shift+S to toggle"
              : "changeset not signed off at this revision · Shift+S to toggle"
          }
        >
          {viewModel.changesetSignOffDisplay}
        </span>
      )}
      {reviewJob && (
        <span
          className={
            "statusbar__cell statusbar__cell--job" +
            (reviewJob.status === "failed" ? " statusbar__cell--job-failed" : "")
          }
          title={
            reviewJob.status === "failed"
              ? `review job failed: ${reviewJob.errorMsg ?? "no error reported"}`
              : "AI review job for this changeset — findings land as comments"
          }
        >
          {REVIEW_CHIP_LABEL[reviewJob.status]}
        </span>
      )}
      {viewModel.unresolvedDisplay !== null && (
        <span
          className="statusbar__cell statusbar__cell--unresolved"
          title="threads still waiting on a verdict or an answer · n/N to walk them"
        >
          {viewModel.unresolvedDisplay}
        </span>
      )}
      <span className="statusbar__spacer" />
      {transientHint ? (
        <span className="statusbar__hint statusbar__hint--tip">
          {transientHint}
        </span>
      ) : viewModel.selectionHint ? (
        <span className="statusbar__hint statusbar__hint--selection">
          {viewModel.selectionHint}
        </span>
      ) : (
        <span className="statusbar__hint">{viewModel.defaultHint}</span>
      )}
    </footer>
  );
}
