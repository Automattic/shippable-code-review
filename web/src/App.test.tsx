// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";

vi.mock("./auth/client", () => ({
  authList: vi.fn().mockResolvedValue([]),
  authSet: vi.fn().mockResolvedValue(undefined),
  authClear: vi.fn().mockResolvedValue(undefined),
  AuthClientError: class AuthClientError extends Error {},
}));
vi.mock("./keychain", () => ({
  isTauri: vi.fn(() => false),
  keychainGet: vi.fn().mockResolvedValue(null),
  keychainSet: vi.fn().mockResolvedValue(undefined),
  keychainRemove: vi.fn().mockResolvedValue(undefined),
}));

import * as client from "./auth/client";
import App from "./App";
import { CredentialsProvider } from "./auth/useCredentials";
import { CapabilityProvider } from "./CapabilityProvider";
import type { Capabilities } from "./primitives/capability";

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => cleanup());

// The production tree (main.tsx) is <CredentialsProvider><ServerHealthGate>
// <App/></ServerHealthGate></CredentialsProvider>, and the gate renders
// <CapabilityProvider> around App once the server has answered. Tests
// mirror that wrapping — App must NOT mount its own providers, and the gate
// must be able to call useCredentials() above it without throwing.
const CAPS: Capabilities = {
  "lsp.typescript": { available: true },
  "lsp.php": { available: true },
  "ai.mcp": { available: false, reason: "no worktree loaded" },
  "picker.directory": { available: true },
};

describe("App credentials wiring", () => {
  it("renders under a hoisted CredentialsProvider and triggers an initial list fetch", async () => {
    render(
      <CredentialsProvider>
        <CapabilityProvider base={CAPS}>
          <App />
        </CapabilityProvider>
      </CredentialsProvider>,
    );
    await waitFor(() => expect(client.authList).toHaveBeenCalled());
  });
});
