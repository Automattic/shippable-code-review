// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { StatusBar } from "./StatusBar";

afterEach(cleanup);

const BASE_VIEW_MODEL = {
  lineDisplay: "line 1/10",
  hunkDisplay: "hunk 1/2",
  fileDisplay: "file 1/3",
  readDisplay: "read 10%",
  filesDisplay: "reviewed 0/3",
  changesetSignOffDisplay: null,
  changesetSignedOff: false,
  unresolvedDisplay: null,
  selectionHint: null,
  defaultHint: "j/k line · ]/[ file · ? help",
};

describe("StatusBar review-job chip", () => {
  it("shows queued and reviewing states while a review job is live", () => {
    const { rerender } = render(
      <StatusBar
        viewModel={BASE_VIEW_MODEL}
        reviewJob={{ status: "pending", errorMsg: null }}
      />,
    );
    expect(screen.getByText("◌ review queued")).toBeTruthy();
    rerender(
      <StatusBar
        viewModel={BASE_VIEW_MODEL}
        reviewJob={{ status: "in_progress", errorMsg: null }}
      />,
    );
    expect(screen.getByText("⟳ agent reviewing…")).toBeTruthy();
  });

  it("shows a failed review job with its error in the title", () => {
    render(
      <StatusBar
        viewModel={BASE_VIEW_MODEL}
        reviewJob={{ status: "failed", errorMsg: "model refused" }}
      />,
    );
    const chip = screen.getByText("⚠ review failed");
    expect(chip.getAttribute("title")).toContain("model refused");
  });

  it("renders no chip without a review job", () => {
    render(<StatusBar viewModel={BASE_VIEW_MODEL} />);
    expect(screen.queryByText(/review queued|agent reviewing|review failed/)).toBeNull();
  });
});

describe("StatusBar", () => {
  it("prefers a transient tip over the default or selection hint", () => {
    render(
      <StatusBar
        transientHint="tip: next time press ⇧R for the free code runner"
        viewModel={{
          lineDisplay: "line 1/10",
          hunkDisplay: "hunk 1/2",
          fileDisplay: "file 1/3",
          readDisplay: "read 10%",
          filesDisplay: "reviewed 0/3",
          changesetSignOffDisplay: null,
          changesetSignedOff: false,
          unresolvedDisplay: null,
          selectionHint: "selection L10-L12 · c to comment",
          defaultHint: "j/k line · ]/[ file · ? help",
        }}
      />,
    );

    expect(
      screen.getByText("tip: next time press ⇧R for the free code runner"),
    ).toBeTruthy();
    expect(screen.queryByText("selection L10-L12 · c to comment")).toBeNull();
    expect(screen.queryByText("j/k line · ]/[ file · ? help")).toBeNull();
  });

  it("renders the revision-scoped changeset sign-off cell when available", () => {
    render(
      <StatusBar
        viewModel={{
          lineDisplay: "line 1/10",
          hunkDisplay: "hunk 1/2",
          fileDisplay: "file 1/3",
          readDisplay: "read 10%",
          filesDisplay: "reviewed 0/3",
          changesetSignOffDisplay: "changeset ✓",
          changesetSignedOff: true,
          unresolvedDisplay: null,
          selectionHint: null,
          defaultHint: "j/k line · ]/[ file · ? help",
        }}
      />,
    );

    const cell = screen.getByText("changeset ✓");
    expect(cell.getAttribute("title")).toBe(
      "changeset signed off at this revision · Shift+S to toggle",
    );
    expect(cell.className).toContain("statusbar__cell--changeset-on");
  });

  it("renders the changeset sign-off cell as unsigned with a state-matching tooltip", () => {
    render(
      <StatusBar
        viewModel={{
          lineDisplay: "line 1/10",
          hunkDisplay: "hunk 1/2",
          fileDisplay: "file 1/3",
          readDisplay: "read 10%",
          filesDisplay: "reviewed 0/3",
          changesetSignOffDisplay: "changeset",
          changesetSignedOff: false,
          unresolvedDisplay: null,
          selectionHint: null,
          defaultHint: "j/k line · ]/[ file · ? help",
        }}
      />,
    );

    const cell = screen.getByText("changeset");
    expect(cell.getAttribute("title")).toBe(
      "changeset not signed off at this revision · Shift+S to toggle",
    );
    expect(cell.className).not.toContain("statusbar__cell--changeset-on");
  });

  it("hides the changeset sign-off cell when the changeset has no stable token", () => {
    render(
      <StatusBar
        viewModel={{
          lineDisplay: "line 1/10",
          hunkDisplay: "hunk 1/2",
          fileDisplay: "file 1/3",
          readDisplay: "read 10%",
          filesDisplay: "reviewed 0/3",
          changesetSignOffDisplay: null,
          changesetSignedOff: false,
          unresolvedDisplay: null,
          selectionHint: null,
          defaultHint: "j/k line · ]/[ file · ? help",
        }}
      />,
    );

    expect(screen.queryByText(/^changeset/)).toBeNull();
  });

  it("renders the unresolved-thread cell while threads await resolution", () => {
    render(
      <StatusBar
        viewModel={{
          lineDisplay: "line 1/10",
          hunkDisplay: "hunk 1/2",
          fileDisplay: "file 1/3",
          readDisplay: "read 10%",
          filesDisplay: "reviewed 0/3",
          changesetSignOffDisplay: null,
          changesetSignedOff: false,
          unresolvedDisplay: "3 unresolved",
          selectionHint: null,
          defaultHint: "j/k line",
        }}
      />,
    );
    expect(screen.getByText("3 unresolved")).toBeTruthy();
  });
});
