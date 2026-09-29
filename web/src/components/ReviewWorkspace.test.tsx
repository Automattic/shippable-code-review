// @vitest-environment jsdom
import { Fragment, useReducer, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Dispatch } from "react";
import { ReviewWorkspace } from "./ReviewWorkspace";
import { getPref, resetPrefsForTests, setPref } from "../prefs";
import type { Action } from "../state";
import type { ChangeSet, PrSource, ReviewState } from "../types";
import { parseReplyKey } from "../types";
import { initialState, reducer } from "../state";
import { CredentialsProvider } from "../auth/useCredentials";
import { CapabilityProvider } from "../CapabilityProvider";
import type { Capabilities } from "../primitives/capability";
import type { DraftComment } from "../persist";

const {
  fetchDefinitionMock,
} = vi.hoisted(() => ({
  fetchDefinitionMock: vi.fn(),
}));

const { loadGithubPrMock } = vi.hoisted(() => ({
  loadGithubPrMock: vi.fn(),
}));


// Every server-side capability lit: the workspace tests exercise review
// behavior, not gating. Gating has its own tests in CapabilityProvider.test.tsx.
const ALL_CAPABLE: Capabilities = {
  "lsp.typescript": { available: true },
  "lsp.php": { available: true },
  "ai.mcp": { available: false, reason: "no worktree loaded" },
  "picker.directory": { available: true },
};

function Providers({
  children,
  capabilities = ALL_CAPABLE,
}: {
  children: React.ReactNode;
  capabilities?: Capabilities;
}) {
  return (
    <CredentialsProvider>
      <CapabilityProvider base={capabilities}>{children}</CapabilityProvider>
    </CredentialsProvider>
  );
}

vi.mock("../githubPrClient", () => ({
  loadGithubPr: loadGithubPrMock,
  GithubFetchError: class GithubFetchError extends Error {
    discriminator: string;
    host?: string;
    hint?: string;
    constructor(discriminator: string, message: string, host?: string, hint?: string) {
      super(message);
      this.name = "GithubFetchError";
      this.discriminator = discriminator;
      this.host = host;
      this.hint = hint;
    }
  },
}));

vi.mock("../highlight", () => ({
  highlightLines: vi.fn(
    async (
      lines: string[],
      language?: string,
      _colorMode?: unknown,
      options?: { clickableSymbols?: Iterable<string>; allowAnyIdentifier?: boolean },
    ) => {
      const clickable = new Set(options?.clickableSymbols ?? []);
      return {
        language: language ?? "text",
        lines: lines.map((line, lineIdx) => {
          const candidates = options?.allowAnyIdentifier
            ? line.match(/[A-Za-z_$][\w$]*/g) ?? []
            : [...clickable];
          const symbol = candidates.find((candidate) => line.includes(`${candidate}(`))
            ?? candidates.find((candidate) => line.includes(candidate));
          if (!symbol) return line;
          const idx = line.indexOf(symbol);
          return (
            <Fragment key={lineIdx}>
              {line.slice(0, idx)}
              <span
                className="shiki-token shiki-token--symbol"
                data-symbol={symbol}
                data-token-col={7}
                role="button"
                tabIndex={0}
              >
                {symbol}
              </span>
              {line.slice(idx + symbol.length)}
            </Fragment>
          );
        }),
      };
    },
  ),
}));

vi.mock("../usePlan", () => ({
  usePlan: () => ({
    plan: { entryPoints: [] },
    questions: [],
    quizPlanId: null,
    status: "idle",
    error: undefined,
    generate: () => undefined,
    regenerate: () => undefined,
  }),
}));

vi.mock("../definitionNav", () => ({
  fetchDefinition: fetchDefinitionMock,
  isProgrammingLanguage: (language: string) =>
    [
      "js", "jsx", "ts", "tsx", "javascript", "typescript",
      "php", "phtml",
    ].includes(language),
}));

vi.mock("./Sidebar", () => ({
  Sidebar: () => null,
}));

vi.mock("./StatusBar", () => ({
  StatusBar: () => null,
}));

vi.mock("./GuidePrompt", () => ({
  GuidePrompt: () => null,
}));

vi.mock("./HelpOverlay", () => ({
  HelpOverlay: () => null,
}));

vi.mock("./Inspector", () => ({
  Inspector: ({ interactionsShownInline }: { interactionsShownInline: boolean }) => (
    <aside aria-label="inspector">
      {interactionsShownInline
        ? <p>Comments are shown inline in the diff.</p>
        : <section className="notes-body">thread body</section>}
    </aside>
  ),
}));

vi.mock("./LoadModal", () => ({
  LoadModal: () => null,
}));

vi.mock("./ReviewPlanView", () => ({
  ReviewPlanView: () => null,
}));

vi.mock("./CodeRunner", () => ({
  CodeRunner: () => null,
}));

vi.mock("./ThemePicker", () => ({
  ThemePicker: () => null,
}));

vi.mock("./PromptPicker", () => ({
  PromptPicker: () => null,
}));

const { isTauriMock, keychainGetMock } = vi.hoisted(() => ({
  isTauriMock: vi.fn(() => false),
  keychainGetMock: vi.fn<() => Promise<string | null>>().mockResolvedValue(null),
}));

vi.mock("../keychain", () => ({
  isTauri: isTauriMock,
  keychainGet: keychainGetMock,
  keychainSet: vi.fn().mockResolvedValue(undefined),
  keychainRemove: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../auth/client", () => ({
  authList: vi.fn().mockResolvedValue([]),
  authSet: vi.fn().mockResolvedValue(undefined),
  authClear: vi.fn().mockResolvedValue(undefined),
  AuthClientError: class AuthClientError extends Error {},
}));

// ReviewWorkspace's detach plumbing reaches into multiWindow, which in turn
// pulls in @tauri-apps/api/webviewWindow when isTauri() returns true. The
// jsdom tests force isTauri true for some PR-refresh paths; without this
// mock, those tests leak an unhandled rejection from getCurrentWindow().
vi.mock("../multiWindow", () => ({
  currentWindowLabel: vi.fn().mockResolvedValue(null),
  openDetachedWindow: vi.fn().mockResolvedValue(undefined),
  listDetachedChildren: vi.fn().mockResolvedValue([]),
  closeDetachedChildOf: vi.fn().mockResolvedValue(undefined),
  closeDetachedChildrenOf: vi.fn().mockResolvedValue(undefined),
  focusIfDuplicate: vi.fn().mockResolvedValue(false),
  openChangesetInWindow: vi.fn().mockResolvedValue("not-tauri"),
  setWindowChangeset: vi.fn().mockResolvedValue(undefined),
  setWindowTitle: vi.fn().mockResolvedValue(undefined),
  onToastEvent: vi.fn().mockReturnValue(() => {}),
}));

// Detach bridge + menu listener both call `listen` from the Tauri event
// API once isTauri() flips on. jsdom can't satisfy that import — stub so
// the listener registers cleanly and never fires.
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
  emit: vi.fn().mockResolvedValue(undefined),
}));

afterEach(cleanup);
afterEach(() => {
  fetchDefinitionMock.mockReset();
  isTauriMock.mockReturnValue(false);
  keychainGetMock.mockResolvedValue(null);
  window.localStorage.clear();
  resetPrefsForTests();
});

window.HTMLElement.prototype.scrollIntoView = vi.fn();

describe("ReviewWorkspace def chip", () => {
  const NO_TS: Capabilities = {
    ...ALL_CAPABLE,
    "lsp.typescript": {
      available: false,
      reason: "No TS language server discovered.",
      setup: [{ label: "npm (global)", command: "npm i -g typescript-language-server" }],
    },
  };

  function renderChip(capabilities: Capabilities) {
    const changeset = fixtureServerDefinitionChangeset();
    const state = initialState([changeset]);
    const dispatch = vi.fn();
    return render(
      <Providers capabilities={capabilities}>
        <ReviewWorkspace
          state={state}
          dispatch={dispatch}
          rawDispatch={dispatch}
          drafts={{}}
          setDrafts={() => ({})}
          themeId="light"
          setThemeId={() => undefined}
          onLoadChangeset={() => undefined}
          currentSource={{ kind: "worktree", path: "/repo", branch: "feat/nav" }}
        />
      </Providers>,
    );
  }

  it("reads 'TS LSP' from the capability context when lsp.typescript is available", async () => {
    renderChip(ALL_CAPABLE);
    expect(await screen.findByText("def: TS LSP")).toBeTruthy();
  });

  it("the unavailable chip opens a dialog where the install command can be copied", async () => {
    renderChip(NO_TS);
    const chip = await screen.findByRole("button", { name: "def: TS unavailable" });
    expect(screen.queryByRole("dialog", { name: "Set up TS definitions" })).toBeNull();
    fireEvent.click(chip);
    const dialog = await screen.findByRole("dialog", { name: "Set up TS definitions" });
    expect(dialog.textContent).toContain("No TS language server discovered.");
    expect(dialog.textContent).toContain("npm i -g typescript-language-server");
  });

  it("an unavailable capability with nothing to set up stays a plain chip — no empty dialog to open", async () => {
    renderChip({
      ...ALL_CAPABLE,
      "lsp.typescript": { available: false, reason: "language server crashed" },
    });
    const chip = await screen.findByText("def: TS unavailable");
    expect(chip.tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: "def: TS unavailable" })).toBeNull();
  });

  it("explains an unavailable language server with its reason and setup command in the tooltip", async () => {
    renderChip(NO_TS);
    const chip = await screen.findByText("def: TS unavailable");
    expect(chip.getAttribute("title")).toBe(
      "No TS language server discovered.\nnpm (global): npm i -g typescript-language-server" +
        "\n\nClick for copyable commands.",
    );
  });
});

describe("ReviewWorkspace symbol navigation", () => {
  it("falls through to the server definition endpoint for worktree-backed TS diffs", async () => {
    fetchDefinitionMock.mockResolvedValue({
      status: "ok",
      definitions: [
        {
          uri: "file:///repo/src/prefs.ts",
          file: "src/prefs.ts",
          workspaceRelativePath: "src/prefs.ts",
          line: 0,
          col: 16,
          endLine: 0,
          endCol: 25,
          preview: "1: export function loadPrefs() {}",
          resolver: "typescript-language-server",
        },
      ],
    });
    const changeset = fixtureServerDefinitionChangeset();
    const state = initialState([changeset]);
    const dispatch = vi.fn();

    render(
      <Providers>
        <ReviewWorkspace
          state={state}
          dispatch={dispatch}
          rawDispatch={dispatch}
          drafts={{}}
          setDrafts={() => ({})}
          themeId="light"
          setThemeId={() => undefined}
          onLoadChangeset={() => undefined}
          currentSource={{ kind: "worktree", path: "/repo", branch: "feat/nav" }}
        />
      </Providers>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "loadPrefs" }));

    await waitFor(() =>
      expect(fetchDefinitionMock).toHaveBeenCalledWith({
        file: "src/caller.ts",
        language: "ts",
        line: 0,
        col: 7,
        workspaceRoot: "/repo",
      }),
    );
    expect(dispatch).toHaveBeenCalledWith({
      type: "SET_CURSOR",
      cursor: {
        changesetId: "cs-server-nav",
        fileId: "defs",
        hunkId: "defs-hunk",
        lineIdx: 0,
      },
    });
  });
});

function fixturePrSource(): PrSource {
  return {
    host: "github.com",
    owner: "owner",
    repo: "repo",
    number: 1,
    htmlUrl: "https://github.com/owner/repo/pull/1",
    headSha: "abc123",
    baseSha: "def456",
    state: "open",
    title: "My PR Title",
    body: "PR body",
    baseRef: "main",
    headRef: "feat/branch",
    lastFetchedAt: "2026-05-07T12:00:00.000Z",
  };
}

function fixturePrChangeset(): ChangeSet {
  return {
    id: "pr:github.com:owner:repo:1",
    title: "My PR Title",
    author: "octocat",
    branch: "feat/branch",
    base: "main",
    createdAt: "2026-05-01T00:00:00.000Z",
    description: "",
    prSource: fixturePrSource(),
    files: [
      {
        id: "file1",
        path: "src/foo.ts",
        language: "ts",
        status: "modified",
        hunks: [
          {
            id: "hunk1",
            header: "@@ -1,1 +1,1 @@",
            oldStart: 1,
            oldCount: 1,
            newStart: 1,
            newCount: 1,
            lines: [{ kind: "context", text: "const x = 1;", newNo: 1, oldNo: 1 }],
          },
        ],
      },
    ],
  };
}

function renderPrWorkspace(over: Partial<{ dispatch: Dispatch<Action> }> = {}) {
  const cs = fixturePrChangeset();
  const state = initialState([cs]);
  const dispatch: Dispatch<Action> = over.dispatch ?? vi.fn();

  const { container } = render(
    <Providers>
      <ReviewWorkspace
        state={state}
        dispatch={dispatch}
        rawDispatch={dispatch}
        drafts={{}}
        setDrafts={() => ({})}
        themeId="light"
        setThemeId={() => undefined}
        onLoadChangeset={() => undefined}
        currentSource={{ kind: "pr", prUrl: "https://github.com/owner/repo/pull/1" }}
      />
    </Providers>,
  );

  return { state, dispatch, container };
}

describe("ReviewWorkspace — PR topbar", () => {
  beforeEach(() => {
  });

  it("renders the PR title in the topbar", () => {
    renderPrWorkspace();
    expect(screen.getByText("My PR Title")).toBeTruthy();
  });

  it("renders the PR state badge", () => {
    renderPrWorkspace();
    // The topbar should show the PR state as a chip
    expect(screen.getByText("open")).toBeTruthy();
  });

  it("renders the branch refs", () => {
    renderPrWorkspace();
    expect(screen.getByText(/feat\/branch.*main|main.*feat\/branch/)).toBeTruthy();
  });

  it("renders a refresh button", () => {
    renderPrWorkspace();
    expect(
      screen.getByRole("button", { name: /refresh/i }),
    ).toBeTruthy();
  });

  it("dispatches LOAD_CHANGESET when refresh is clicked", async () => {
    const newCs = { ...fixturePrChangeset(), title: "Updated PR" };
    loadGithubPrMock.mockResolvedValue({
      changeSet: newCs,
      prInteractions: {},
      prDetached: [],
    });
    const dispatch = vi.fn();

    renderPrWorkspace({ dispatch });

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "LOAD_CHANGESET" }),
      ),
    );
  });
});

describe("ReviewWorkspace — PR auth-rejected banner", () => {
  beforeEach(() => {
  });

  it("shows the auth-rejected banner after a refresh fails with github_auth_failed", async () => {
    const { GithubFetchError } = await import("../githubPrClient");
    loadGithubPrMock.mockRejectedValue(
      new GithubFetchError("github_auth_failed", "github_auth_failed", "github.com"),
    );

    renderPrWorkspace();

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    await waitFor(() =>
      expect(screen.getByText(/was rejected/i)).toBeTruthy(),
    );

    expect(
      screen.getByRole("button", { name: /re-enter to retry/i }),
    ).toBeTruthy();
  });

  it("shows hint in the auth-rejected banner when hint is present", async () => {
    const { GithubFetchError } = await import("../githubPrClient");
    loadGithubPrMock.mockRejectedValue(
      new GithubFetchError("github_auth_failed", "github_auth_failed", "github.com", "rate-limit"),
    );

    renderPrWorkspace();

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    await waitFor(() =>
      expect(screen.getByText(/rate limit hit/i)).toBeTruthy(),
    );
  });

  it("dismiss button clears the auth-rejected banner", async () => {
    const { GithubFetchError } = await import("../githubPrClient");
    loadGithubPrMock.mockRejectedValue(
      new GithubFetchError("github_auth_failed", "github_auth_failed", "github.com"),
    );

    renderPrWorkspace();

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    // Wait for banner to appear
    await waitFor(() =>
      expect(screen.getByText(/was rejected/i)).toBeTruthy(),
    );

    // Click the dismiss button
    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));

    // Banner should be gone
    await waitFor(() =>
      expect(screen.queryByText(/was rejected/i)).toBeNull(),
    );
  });

  it("opens token modal on github_token_required when Keychain returns null", async () => {
    const { GithubFetchError } = await import("../githubPrClient");
    loadGithubPrMock.mockRejectedValue(
      new GithubFetchError("github_token_required", "github_token_required", "github.com"),
    );
    isTauriMock.mockReturnValue(true);
    keychainGetMock.mockResolvedValue(null);

    renderPrWorkspace();

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    await waitFor(() =>
      expect(screen.getByText(/GitHub token required/i)).toBeTruthy(),
    );
  });

  it("silently retries refresh when Keychain has a cached token (rehydrate path)", async () => {
    const { GithubFetchError } = await import("../githubPrClient");
    const newCs = { ...fixturePrChangeset(), title: "Reloaded PR" };
    // First call: no token in server → github_token_required
    // Second call: success after setGithubToken
    loadGithubPrMock
      .mockRejectedValueOnce(
        new GithubFetchError("github_token_required", "github_token_required", "github.com"),
      )
      .mockResolvedValueOnce({
        changeSet: newCs,
        prInteractions: {},
        prDetached: [],
      });
    isTauriMock.mockReturnValue(true);
    keychainGetMock.mockResolvedValue("ghp_cached_token");
    const dispatch = vi.fn();

    renderPrWorkspace({ dispatch });

    fireEvent.click(screen.getByRole("button", { name: /refresh/i }));

    await waitFor(() =>
      expect(dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ type: "LOAD_CHANGESET" }),
      ),
    );
    // Token modal must NOT appear
    expect(screen.queryByText(/GitHub token required/i)).toBeNull();
    const authClient = await import("../auth/client");
    expect(authClient.authSet).toHaveBeenCalledWith(
      { kind: "github", host: "github.com" },
      "ghp_cached_token",
    );
  });

  it("renders the truncation banner when prSource.truncation is set", () => {
    const cs: ChangeSet = {
      ...fixturePrChangeset(),
      prSource: {
        ...fixturePrSource(),
        truncation: { kind: "files", reason: "too many files" },
      },
    };
    const state = initialState([cs]);

    render(
      <Providers>
        <ReviewWorkspace
          state={state}
          dispatch={vi.fn() as Dispatch<Action>}
          rawDispatch={vi.fn() as Dispatch<Action>}
          drafts={{}}
          setDrafts={() => ({})}
          themeId="light"
          setThemeId={() => undefined}
          onLoadChangeset={() => undefined}
          currentSource={null}
        />
      </Providers>,
    );

    expect(screen.getByText(/truncated by GitHub: too many files/i)).toBeTruthy();
  });
});

describe("ReviewWorkspace — settings affordance", () => {
  beforeEach(() => {
  });

  it("exposes a settings TopbarAction that opens the SettingsModal", async () => {
    renderPrWorkspace();
    const btn = await screen.findByRole("button", { name: /settings/i });
    fireEvent.click(btn);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /add github host/i })).toBeTruthy(),
    );
  });
});

describe("ReviewWorkspace — AI off chip", () => {
  beforeEach(() => {
  });

  it("renders the AI off chip when anthropic is missing AND the skip flag is set", async () => {
    window.localStorage.setItem("shippable:anthropic:skip", "true");
    renderPrWorkspace();
    const chip = await screen.findByRole("button", { name: /ai off/i });
    fireEvent.click(chip);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /add github host/i })).toBeTruthy(),
    );
  });

  it("omits the AI off chip when anthropic is configured", async () => {
    window.localStorage.setItem("shippable:anthropic:skip", "true");
    const authClient = await import("../auth/client");
    vi.mocked(authClient.authList).mockResolvedValue([{ kind: "anthropic" }]);
    renderPrWorkspace();
    // Wait for an unrelated topbar button to confirm the topbar has mounted,
    // then assert the AI off chip is absent.
    await screen.findByRole("button", { name: /settings/i });
    expect(screen.queryByRole("button", { name: /ai off/i })).toBeNull();
  });

  it("omits the AI off chip when anthropic is missing but the user hasn't dismissed the boot prompt", async () => {
    // No localStorage skip — the boot gate would prompt; the topbar must not.
    renderPrWorkspace();
    await screen.findByRole("button", { name: /settings/i });
    expect(screen.queryByRole("button", { name: /ai off/i })).toBeNull();
  });
});

describe("ReviewWorkspace — inspector visibility", () => {
  beforeEach(() => {
  });

  it("renders the Inspector panel when showInspector is stored true", () => {
    setPref("show-inspector", true);
    renderPrWorkspace();
    expect(screen.queryByLabelText("inspector")).not.toBeNull();
  });

  it("omits the Inspector panel when showInspector is stored false", () => {
    setPref("show-inspector", false);
    renderPrWorkspace();
    expect(screen.queryByLabelText("inspector")).toBeNull();
  });

  it("defaults to showing the Inspector when nothing is stored", () => {
    renderPrWorkspace();
    expect(screen.queryByLabelText("inspector")).not.toBeNull();
  });

  it("hides the Inspector and persists when the inspector topbar action is clicked", () => {
    renderPrWorkspace();
    expect(screen.queryByLabelText("inspector")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /inspector/i }));
    expect(screen.queryByLabelText("inspector")).toBeNull();
    expect(getPref("show-inspector")).toBe(false);
  });

  it("pressing i hides the Inspector via the keybind", () => {
    renderPrWorkspace();
    // The plan panel opens by default; close it first so the i guard doesn't block.
    fireEvent.keyDown(window, { key: "p" });
    expect(screen.queryByLabelText("inspector")).not.toBeNull();
    fireEvent.keyDown(window, { key: "i" });
    expect(screen.queryByLabelText("inspector")).toBeNull();
  });
});

describe("ReviewWorkspace — inline comments", () => {
  beforeEach(() => {
  });

  it("renders inline threads in the diff when inlineComments is stored true", () => {
    setPref("inline-comments", true);
    const { container } = renderPrWorkspace();
    expect(container.querySelector(".hunk__inline-threads")).not.toBeNull();
  });

  it("keeps inline threads out of the diff when inlineComments is off (default)", () => {
    const { container } = renderPrWorkspace();
    expect(container.querySelector(".hunk__inline-threads")).toBeNull();
  });

  it("pressing ⇧i shows inline threads via the keybind", () => {
    const { container } = renderPrWorkspace();
    fireEvent.keyDown(window, { key: "p" });
    expect(container.querySelector(".hunk__inline-threads")).toBeNull();
    fireEvent.keyDown(window, { key: "I", shiftKey: true });
    expect(container.querySelector(".hunk__inline-threads")).not.toBeNull();
    expect(getPref("inline-comments")).toBe(true);
  });

  it("inspector hidden and inline on are independent", () => {
    setPref("show-inspector", false);
    setPref("inline-comments", true);
    const { container } = renderPrWorkspace();
    expect(screen.queryByLabelText("inspector")).toBeNull();
    expect(container.querySelector(".hunk__inline-threads")).not.toBeNull();
  });
});

describe("ReviewWorkspace — inspector receives interactionsShownInline", () => {
  beforeEach(() => {
    // Inspector is open by default; ensure it renders
    setPref("show-inspector", true);
  });

  it("passes interactionsShownInline=true to Inspector when inlineComments is on", () => {
    setPref("inline-comments", true);
    renderPrWorkspace();
    expect(screen.getByText("Comments are shown inline in the diff.")).toBeTruthy();
    expect(screen.queryByText("thread body")).toBeNull();
  });

  it("passes interactionsShownInline=false to Inspector when inlineComments is off", () => {
    renderPrWorkspace();
    expect(screen.queryByText("Comments are shown inline in the diff.")).toBeNull();
    expect(screen.getByText("thread body")).toBeTruthy();
  });
});

// A reducer-backed host: ReviewWorkspace's draft/interaction props are
// real React state so submitting a comment actually mutates `state`.
function StatefulWorkspace({
  onState,
  onDrafts,
}: {
  onState: (s: ReviewState) => void;
  onDrafts?: (d: Record<string, DraftComment>) => void;
}) {
  const [state, dispatch] = useReducer(reducer, [fixturePrChangeset()], initialState);
  const [drafts, setDrafts] = useState<Record<string, DraftComment>>({});
  onState(state);
  onDrafts?.(drafts);
  return (
    <Providers>
      <ReviewWorkspace
        state={state}
        dispatch={dispatch}
        rawDispatch={dispatch}
        drafts={drafts}
        setDrafts={setDrafts}
        themeId="light"
        setThemeId={() => undefined}
        onLoadChangeset={() => undefined}
        currentSource={{ kind: "pr", prUrl: "https://github.com/owner/repo/pull/1" }}
      />
    </Providers>
  );
}

function userThreadKeys(state: ReviewState): string[] {
  return Object.keys(state.interactions).filter((k) => {
    const parsed = parseReplyKey(k);
    return parsed?.kind === "user" && state.interactions[k].length > 0;
  });
}

describe("ReviewWorkspace — + comment mints a thread per click", () => {
  beforeEach(() => {
    setPref("inline-comments", true);
  });

  function submitComment(body: string) {
    fireEvent.click(screen.getByTitle("comment on this line (c)"));
    const textarea = screen.getByPlaceholderText("Write a reply…");
    fireEvent.change(textarea, { target: { value: body } });
    fireEvent.click(screen.getByRole("button", { name: "send" }));
  }

  it("opens a composer keyed to a fresh user: thread and creates a new thread on submit", () => {
    let latest: ReviewState = initialState([]);
    render(<StatefulWorkspace onState={(s) => (latest = s)} />);

    submitComment("first comment");

    const keys = userThreadKeys(latest);
    expect(keys).toHaveLength(1);
    expect(parseReplyKey(keys[0])?.kind).toBe("user");
    expect(latest.interactions[keys[0]]).toHaveLength(1);
    expect(latest.interactions[keys[0]][0].body).toBe("first comment");
  });

  // A draft is persisted with an anchor so it survives a reload the way the
  // comment it becomes would. Before this, only the key carried its position.
  it("stores a new comment draft with the anchor its entry point built", () => {
    let latest: ReviewState = initialState([]);
    let drafts: Record<string, DraftComment> = {};
    render(
      <StatefulWorkspace onState={(s) => (latest = s)} onDrafts={(d) => (drafts = d)} />,
    );

    fireEvent.click(screen.getByTitle("comment on this line (c)"));
    fireEvent.change(screen.getByPlaceholderText("Write a reply…"), {
      target: { value: "typing" },
    });

    const entries = Object.values(drafts);
    expect(entries).toHaveLength(1);
    expect(entries[0].body).toBe("typing");
    expect(entries[0].anchor).toMatchObject({ type: "block" });
    expect(latest).toBeTruthy();
  });

  // The composer positions from the draft's anchor, so it needs one from the
  // moment it opens — not from the first keystroke.
  it("gives a freshly-opened reply composer the thread's anchor", () => {
    let latest: ReviewState = initialState([]);
    let drafts: Record<string, DraftComment> = {};
    render(
      <StatefulWorkspace onState={(s) => (latest = s)} onDrafts={(d) => (drafts = d)} />,
    );

    submitComment("head comment");
    const key = userThreadKeys(latest)[0];
    const headAnchor = latest.interactions[key][0].anchor;

    fireEvent.click(screen.getByRole("button", { name: "+ reply" }));
    // A single character is enough to read back what the composer opened with.
    fireEvent.change(screen.getByPlaceholderText("Write a reply…"), {
      target: { value: "x" },
    });

    expect(drafts[key].anchor).toEqual(headAnchor);
    expect(headAnchor).toMatchObject({ type: "block" });
  });

  it("stores a reply draft with its thread head's anchor", () => {
    let latest: ReviewState = initialState([]);
    let drafts: Record<string, DraftComment> = {};
    render(
      <StatefulWorkspace onState={(s) => (latest = s)} onDrafts={(d) => (drafts = d)} />,
    );

    submitComment("head comment");
    const key = userThreadKeys(latest)[0];
    const headAnchor = latest.interactions[key][0].anchor;

    fireEvent.click(screen.getByRole("button", { name: "+ reply" }));
    fireEvent.change(screen.getByPlaceholderText("Write a reply…"), {
      target: { value: "a reply in progress" },
    });

    expect(drafts[key]).toEqual({ body: "a reply in progress", anchor: headAnchor });
  });

  it("a reply into a thread anchors to the thread head", () => {
    let latest: ReviewState = initialState([]);
    render(<StatefulWorkspace onState={(s) => (latest = s)} />);

    submitComment("head comment");
    const key = userThreadKeys(latest)[0];
    const headId = latest.interactions[key][0].id;

    fireEvent.click(screen.getByRole("button", { name: "+ reply" }));
    const textarea = screen.getByPlaceholderText("Write a reply…");
    fireEvent.change(textarea, { target: { value: "a reply" } });
    fireEvent.click(screen.getByRole("button", { name: "send" }));

    const thread = latest.interactions[key];
    expect(thread).toHaveLength(2);
    expect(thread[1].body).toBe("a reply");
    expect(thread[1].anchor).toEqual({ type: "interaction", interactionId: headId });
  });

  it("a reply carries the respond intent; the head keeps comment", () => {
    let latest: ReviewState = initialState([]);
    render(<StatefulWorkspace onState={(s) => (latest = s)} />);

    submitComment("head comment");
    const key = userThreadKeys(latest)[0];

    fireEvent.click(screen.getByRole("button", { name: "+ reply" }));
    fireEvent.change(screen.getByPlaceholderText("Write a reply…"), {
      target: { value: "a reply" },
    });
    fireEvent.click(screen.getByRole("button", { name: "send" }));

    const thread = latest.interactions[key];
    expect(thread.map((ix) => ix.intent)).toEqual(["comment", "respond"]);
  });

  it("a thread head anchors to code, not to another interaction", () => {
    let latest: ReviewState = initialState([]);
    render(<StatefulWorkspace onState={(s) => (latest = s)} />);

    submitComment("head comment");
    const key = userThreadKeys(latest)[0];
    expect(latest.interactions[key][0].anchor?.type).toBe("block");
  });

  it("a second + comment yields a second thread, not a reply into the first", () => {
    let latest: ReviewState = initialState([]);
    render(<StatefulWorkspace onState={(s) => (latest = s)} />);

    submitComment("first comment");
    submitComment("second comment");

    const keys = userThreadKeys(latest);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    // Each thread holds exactly its own single comment — the second
    // submit did not append a reply into the first thread.
    for (const key of keys) {
      expect(latest.interactions[key]).toHaveLength(1);
    }
  });
});

function fixtureServerDefinitionChangeset(): ChangeSet {
  return {
    id: "cs-server-nav",
    title: "Server definition navigation test",
    author: "test",
    branch: "feature/server-nav",
    base: "main",
    createdAt: "2026-05-05T00:00:00.000Z",
    description: "Exercise server-backed go-to-definition.",
    files: [
      {
        id: "caller",
        path: "src/caller.ts",
        language: "ts",
        status: "modified",
        hunks: [
          {
            id: "caller-hunk",
            header: "@@ -1,1 +1,1 @@",
            oldStart: 1,
            oldCount: 0,
            newStart: 1,
            newCount: 1,
            lines: [{ kind: "add", text: "return loadPrefs();", newNo: 1 }],
          },
        ],
      },
      {
        id: "defs",
        path: "src/prefs.ts",
        language: "ts",
        status: "modified",
        hunks: [
          {
            id: "defs-hunk",
            header: "@@ -1,1 +1,1 @@",
            oldStart: 1,
            oldCount: 0,
            newStart: 1,
            newCount: 1,
            lines: [
              { kind: "add", text: "export function loadPrefs() {}", newNo: 1 },
            ],
          },
        ],
      },
    ],
  };
}
