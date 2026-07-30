import { getPref, setPref } from "./prefs";

export const DEFAULT_INLINE_COMMENTS = false;

export function getStoredInlineComments(): boolean {
  const v = getPref("inline-comments");
  return typeof v === "boolean" ? v : DEFAULT_INLINE_COMMENTS;
}

export function persistInlineComments(value: boolean): void {
  setPref("inline-comments", value);
}
