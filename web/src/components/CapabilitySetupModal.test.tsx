// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { CapabilitySetupModal } from "./CapabilitySetupModal";

afterEach(cleanup);

const SETUP = [
  {
    label: "npm (global)",
    command: "npm install -g typescript typescript-language-server",
    notes: "Then restart the server so it can pick up the new binary.",
  },
  { label: "explicit binary", command: "export SHIPPABLE_TYPESCRIPT_LSP=/abs/path" },
];

function renderModal(onClose = vi.fn()) {
  render(
    <CapabilitySetupModal
      title="Set up TS definitions"
      reason="No TS language server discovered."
      setup={SETUP}
      onClose={onClose}
    />,
  );
  return onClose;
}

describe("CapabilitySetupModal", () => {
  it("shows the reason and every setup option with its command and notes", () => {
    renderModal();
    expect(screen.getByRole("dialog", { name: "Set up TS definitions" })).toBeTruthy();
    expect(screen.getByText("No TS language server discovered.")).toBeTruthy();
    expect(screen.getByText("npm (global)")).toBeTruthy();
    expect(screen.getByText("npm install -g typescript typescript-language-server")).toBeTruthy();
    expect(screen.getByText("Then restart the server so it can pick up the new binary.")).toBeTruthy();
    expect(screen.getByText("explicit binary")).toBeTruthy();
    expect(screen.getByText("export SHIPPABLE_TYPESCRIPT_LSP=/abs/path")).toBeTruthy();
  });

  it("copies exactly one option's command — the point of the dialog", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    renderModal();
    const copyButtons = screen.getAllByRole("button", { name: /^copy/i });
    expect(copyButtons).toHaveLength(2);
    fireEvent.click(copyButtons[1]);
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("export SHIPPABLE_TYPESCRIPT_LSP=/abs/path"),
    );
    expect(writeText).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape, on the close button, and on the backdrop — not on a click inside", () => {
    const onClose = renderModal();
    fireEvent.click(screen.getByText("No TS language server discovered."));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("dialog").parentElement!);
    expect(onClose).toHaveBeenCalledTimes(3);
  });
});
