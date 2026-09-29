// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { ServerHealthGate } from "./ServerHealthGate";
import { CredentialsProvider } from "../auth/useCredentials";
import { useCapability } from "../CapabilityProvider";

vi.mock("../auth/client", () => ({
  authList: vi.fn(),
  authSet: vi.fn().mockResolvedValue(undefined),
  authClear: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../keychain", () => ({
  isTauri: vi.fn(() => false),
  keychainGet: vi.fn().mockResolvedValue(null),
  keychainSet: vi.fn().mockResolvedValue(undefined),
  keychainRemove: vi.fn().mockResolvedValue(undefined),
}));

const waitForSidecarReadyMock = vi.fn();
vi.mock("../apiUrl", () => ({
  apiUrl: async (path: string) => path,
  waitForSidecarReady: () => waitForSidecarReadyMock(),
}));

import * as client from "../auth/client";

const originalFetch = global.fetch;

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(client.authList).mockResolvedValue([]);
  waitForSidecarReadyMock.mockReset().mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

const CAPS = {
  "lsp.typescript": { available: true },
  "lsp.php": { available: false, reason: "No PHP language server discovered." },
  "ai.mcp": { available: false, reason: "no worktree loaded" },
  "picker.directory": { available: true },
};

function response(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : "Service Unavailable",
    json: () => Promise.resolve(body),
  } as Response;
}

/** `/api/health` answers with `status`/`body`; `/api/capabilities` is
 *  always healthy — the two are separate requests (step 9). */
function stubFetch(status: number, body: unknown) {
  global.fetch = vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes("/api/capabilities")
      ? response(200, CAPS)
      : response(status, body),
  ) as typeof fetch;
}

/** Health answers in order from `sequence` (the last one repeats);
 *  capabilities always healthy. Returns the health call count. */
function stubHealthSequence(sequence: Response[]): () => number {
  let healthCalls = 0;
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes("/api/capabilities")) return response(200, CAPS);
    const res = sequence[Math.min(healthCalls, sequence.length - 1)];
    healthCalls += 1;
    return res;
  }) as typeof fetch;
  return () => healthCalls;
}

describe("ServerHealthGate", () => {
  it("fetches the base capability set before mounting children, who read it from context", async () => {
    // URL-aware stub: health and capabilities are separate requests (step
    // 9 decision), so a one-body stub would hand the gate a health body
    // where it expects capabilities.
    const caps = {
      "lsp.typescript": { available: true },
      "lsp.php": { available: false, reason: "No PHP language server discovered." },
      "ai.mcp": { available: false, reason: "no worktree loaded" },
      "picker.directory": { available: true },
    };
    global.fetch = vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes("/api/capabilities")
        ? response(200, caps)
        : response(200, { ok: true }),
    ) as typeof fetch;
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);

    // Only picker.directory is readable outside a worktree scope (lsp.*
    // and ai.mcp narrow off until the workspace sets one), so it is the
    // key that tells "real base" apart from the "checking" placeholder.
    function Probe() {
      const picker = useCapability("picker.directory");
      return <span data-testid="content">{picker.available ? "picker" : "no-picker"}</span>;
    }
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <Probe />
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    // The very first paint of children already has the real values — no
    // "checking" frame where a hidden button would pop in a beat later.
    await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());
    expect(screen.getByTestId("content").textContent).toBe("picker");
  });

  it("renders children when anthropic is configured", async () => {
    stubFetch(200, { ok: true });
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());
  });

  it("renders the boot CredentialsPanel when anthropic is missing and not skipped", async () => {
    stubFetch(200, { ok: true });
    vi.mocked(client.authList).mockResolvedValue([]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByPlaceholderText(/sk-ant-/i)).toBeTruthy(),
    );
    expect(screen.queryByTestId("content")).toBeNull();
  });

  it("falls through to children when anthropic is missing but skipped", async () => {
    window.localStorage.setItem("shippable:anthropic:skip", "true");
    stubFetch(200, { ok: true });
    vi.mocked(client.authList).mockResolvedValue([]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());
  });

  it("renders Server unreachable when /api/health fails", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      json: () => Promise.resolve({}),
    } as Response);
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText(/server unreachable/i)).toBeTruthy(),
    );
  });

  it("awaits waitForSidecarReady before probing /api/health", async () => {
    stubFetch(200, { ok: true });
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() => expect(waitForSidecarReadyMock).toHaveBeenCalled());
  });

  it("falls through to children when /api/health returns db.status ok", async () => {
    stubFetch(200, { ok: true, db: { status: "ok" } });
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());
  });

  it("renders database error screen when /api/health returns db.status error", async () => {
    stubFetch(200, {
      ok: true,
      db: { status: "error", error: "no app-data directory available: set HOME" },
    });
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText(/database unavailable/i)).toBeTruthy(),
    );
    expect(
      screen.getByText(/no app-data directory available: set HOME/i),
    ).toBeTruthy();
    expect(screen.queryByTestId("content")).toBeNull();
  });

  it("falls through when /api/health body has no db field (old server)", async () => {
    stubFetch(200, { ok: true });
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);
    render(
      <CredentialsProvider>
        <ServerHealthGate>
          <span data-testid="content">app</span>
        </ServerHealthGate>
      </CredentialsProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());
  });

  it("re-engages the unreachable panel after two consecutive heartbeat failures", async () => {
    // First call is the boot probe. After that, the 30s heartbeat fires; a
    // single failure isn't enough to flip state (transient blips happen),
    // but two consecutive failures should surface the unreachable panel
    // even though the gate had previously fallen through.
    const okResponse = {
      ok: true,
      status: 200,
      statusText: "OK",
      json: () => Promise.resolve({ ok: true }),
    } as Response;
    const failResponse = {
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      json: () => Promise.resolve({}),
    } as Response;
    // boot probe ok; 1st heartbeat fails (no flip); 2nd heartbeat flips
    stubHealthSequence([okResponse, failResponse, failResponse]);
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(
        <CredentialsProvider>
          <ServerHealthGate>
            <span data-testid="content">app</span>
          </ServerHealthGate>
        </CredentialsProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());

      // First heartbeat: still healthy from the gate's perspective.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(screen.getByTestId("content")).toBeTruthy();

      // Second heartbeat (consecutive failure): gate re-engages.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await waitFor(() =>
        expect(screen.getByText(/server unreachable/i)).toBeTruthy(),
      );
      expect(screen.queryByTestId("content")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers across a transient heartbeat blip without flipping state", async () => {
    // One failure followed by a success: counter resets, gate stays on
    // children. Otherwise a single TCP RST from a sleeping laptop would
    // unmount the workspace.
    const okResponse = () =>
      ({
        ok: true,
        status: 200,
        statusText: "OK",
        json: () => Promise.resolve({ ok: true }),
      }) as Response;
    const failResponse = {
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      json: () => Promise.resolve({}),
    } as Response;
    // boot ok; 1st heartbeat fails; 2nd heartbeat recovers
    const healthCalls = stubHealthSequence([okResponse(), failResponse, okResponse()]);
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(
        <CredentialsProvider>
          <ServerHealthGate>
            <span data-testid="content">app</span>
          </ServerHealthGate>
        </CredentialsProvider>,
      );
      await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());

      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });

      // Both heartbeats fired (3 health probes: boot + 2 heartbeats), and
      // the gate is still on children — the lone failure didn't flip.
      expect(healthCalls()).toBe(3);
      expect(screen.getByTestId("content")).toBeTruthy();
      expect(screen.queryByText(/server unreachable/i)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not re-show the boot panel if the anthropic credential is cleared mid-session", async () => {
    // First render: anthropic present → gate renders children.
    stubFetch(200, { ok: true });
    vi.mocked(client.authList).mockResolvedValue([{ kind: "anthropic" }]);

    function Harness() {
      return (
        <CredentialsProvider>
          <ServerHealthGate>
            <span data-testid="content">app</span>
          </ServerHealthGate>
        </CredentialsProvider>
      );
    }
    const { rerender } = render(<Harness />);
    await waitFor(() => expect(screen.getByTestId("content")).toBeTruthy());

    // Now mock authList returning an empty list (simulating a clear) and
    // force a re-render with that fresh state. The gate should stay on
    // children — Settings is the right surface for credential management
    // once we've passed the initial onboarding.
    vi.mocked(client.authList).mockResolvedValue([]);
    rerender(<Harness />);
    // Children stay mounted; no boot panel.
    expect(screen.getByTestId("content")).toBeTruthy();
    expect(screen.queryByPlaceholderText(/sk-ant-/i)).toBeNull();
  });
});
