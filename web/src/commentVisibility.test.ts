// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_HIDE_NON_ACTIVE_COMMENTS,
  getStoredHideNonActiveComments,
  persistHideNonActiveComments,
} from "./commentVisibility";
import { resetPrefsForTests, setPref } from "./prefs";

afterEach(() => {
  resetPrefsForTests();
});

describe("commentVisibility", () => {
  it("getStoredHideNonActiveComments returns false (default) when nothing is stored", () => {
    expect(getStoredHideNonActiveComments()).toBe(false);
  });

  it("getStoredHideNonActiveComments returns false (default) when the pref holds a non-boolean", () => {
    setPref("hide-non-active-comments", "invalid-value");
    expect(getStoredHideNonActiveComments()).toBe(false);
  });

  it("round-trips true after persistHideNonActiveComments(true)", () => {
    persistHideNonActiveComments(true);
    expect(getStoredHideNonActiveComments()).toBe(true);
  });

  it("round-trips false after persistHideNonActiveComments(false)", () => {
    persistHideNonActiveComments(false);
    expect(getStoredHideNonActiveComments()).toBe(false);
  });

  it("DEFAULT_HIDE_NON_ACTIVE_COMMENTS is false", () => {
    expect(DEFAULT_HIDE_NON_ACTIVE_COMMENTS).toBe(false);
  });
});
