import { getPref, setPref } from "./prefs";

export const DEFAULT_HIDE_NON_ACTIVE_COMMENTS = false;

export function getStoredHideNonActiveComments(): boolean {
  const v = getPref("hide-non-active-comments");
  return typeof v === "boolean" ? v : DEFAULT_HIDE_NON_ACTIVE_COMMENTS;
}

export function persistHideNonActiveComments(value: boolean): void {
  setPref("hide-non-active-comments", value);
}
