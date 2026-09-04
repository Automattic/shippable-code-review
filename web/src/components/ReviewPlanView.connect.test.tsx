// @vitest-environment jsdom
// The connect-an-agent chip in the plan header: when no agent is watching,
// clicking it routes the user to the Agent context panel (via onConnectAgent)
// instead of leaving a passive label with hover-only guidance.

import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";

afterEach(cleanup);
import { ReviewPlanView } from "./ReviewPlanView";
import type { ReviewPlan } from "../types";

const PLAN: ReviewPlan = {
  headline: "t",
  intent: [],
  map: { files: [], symbols: [] },
  entryPoints: [],
};

describe("connect-an-agent chip", () => {
  it("clicking the chip calls onConnectAgent when no agent is watching", () => {
    const onConnectAgent = vi.fn();
    const { getByRole } = render(
      <ReviewPlanView plan={PLAN} watching={false} onConnectAgent={onConnectAgent} />,
    );
    fireEvent.click(
      getByRole("button", { name: /connect an agent for ai plans/i }),
    );
    expect(onConnectAgent).toHaveBeenCalledTimes(1);
  });

  it("stays a passive label when no handler is provided", () => {
    const { queryByRole, getByText } = render(
      <ReviewPlanView plan={PLAN} watching={false} />,
    );
    expect(
      queryByRole("button", { name: /connect an agent for ai plans/i }),
    ).toBeNull();
    expect(getByText(/connect an agent for ai plans/i)).toBeTruthy();
  });

  it("does not render the chip while an agent is watching", () => {
    const { queryByText } = render(
      <ReviewPlanView plan={PLAN} watching onConnectAgent={() => {}} />,
    );
    expect(queryByText(/connect an agent for ai plans/i)).toBeNull();
  });
});
