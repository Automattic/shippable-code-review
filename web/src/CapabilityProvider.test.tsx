// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, renderHook, screen } from "@testing-library/react";
import { useEffect, type ReactNode } from "react";
import {
  CapabilityProvider,
  WhenCapable,
  useApplyCapabilityEvent,
  useCapability,
  useSetCapabilityScope,
} from "./CapabilityProvider";
import type { Capabilities } from "./primitives/capability";

afterEach(cleanup);

const BASE: Capabilities = {
  "lsp.typescript": { available: true },
  "lsp.php": { available: false, reason: "No PHP language server discovered." },
  "ai.mcp": { available: false, reason: "no worktree loaded" },
  "picker.directory": { available: true },
};

/** Puts the provider in a worktree scope so ai.mcp isn't narrowed off. */
function InWorktree({ path, children }: { path: string | null; children: ReactNode }) {
  const setScope = useSetCapabilityScope();
  useEffect(() => setScope({ worktreePath: path }), [setScope, path]);
  return <>{children}</>;
}

function wrapper(base: Capabilities | null, path: string | null = "/wt/a") {
  return ({ children }: { children: ReactNode }) => (
    <CapabilityProvider base={base}>
      <InWorktree path={path}>{children}</InWorktree>
    </CapabilityProvider>
  );
}

describe("CapabilityProvider", () => {
  it("useCapability reads the effective set: base ∩ scope", () => {
    const { result } = renderHook(
      () => ({
        ts: useCapability("lsp.typescript"),
        picker: useCapability("picker.directory"),
        ai: useCapability("ai.mcp"),
      }),
      { wrapper: wrapper(BASE) },
    );
    expect(result.current.ts).toEqual({ available: true });
    expect(result.current.picker).toEqual({ available: true });
    expect(result.current.ai.available).toBe(false);
  });

  it("a stream event flips ai.mcp, and a scope change to another worktree resets it", () => {
    let path: string | null = "/wt/a";
    const { result, rerender } = renderHook(
      () => ({ ai: useCapability("ai.mcp"), apply: useApplyCapabilityEvent() }),
      {
        wrapper: ({ children }) => (
          <CapabilityProvider base={BASE}>
            <InWorktree path={path}>{children}</InWorktree>
          </CapabilityProvider>
        ),
      },
    );
    act(() => result.current.apply("ai.mcp", { available: true }));
    expect(result.current.ai).toEqual({ available: true });

    path = "/wt/b";
    rerender();
    // The new worktree's stream re-seeds presence; until then the base
    // placeholder holds — a stale "watching" from /wt/a must not leak.
    expect(result.current.ai.available).toBe(false);
  });

  it("without a worktree the stream's ai.mcp cannot turn the capability on", () => {
    const { result } = renderHook(
      () => ({ ai: useCapability("ai.mcp"), apply: useApplyCapabilityEvent() }),
      { wrapper: wrapper(BASE, null) },
    );
    act(() => result.current.apply("ai.mcp", { available: true }));
    expect(result.current.ai.available).toBe(false);
  });

  it("WhenCapable mounts its children only while available and unmounts on flip-off", () => {
    const onUnmount = vi.fn();
    function Dialog() {
      useEffect(() => onUnmount, []);
      return <div data-testid="dialog">open</div>;
    }
    function Probe() {
      const apply = useApplyCapabilityEvent();
      return (
        <>
          <button onClick={() => apply("ai.mcp", { available: true })}>on</button>
          <button
            onClick={() => apply("ai.mcp", { available: false, reason: "agent left" })}
          >
            off
          </button>
          <WhenCapable capability="ai.mcp">
            <Dialog />
          </WhenCapable>
        </>
      );
    }
    render(<Probe />, { wrapper: wrapper(BASE) });
    expect(screen.queryByTestId("dialog")).toBeNull();
    act(() => screen.getByText("on").click());
    expect(screen.getByTestId("dialog")).toBeTruthy();
    act(() => screen.getByText("off").click());
    expect(screen.queryByTestId("dialog")).toBeNull();
    expect(onUnmount).toHaveBeenCalledTimes(1);
  });

  it("before the base arrives everything reads as checking, so nothing mounts", () => {
    const { result } = renderHook(() => useCapability("picker.directory"), {
      wrapper: wrapper(null),
    });
    expect(result.current.available).toBe(false);
  });
});
