import { getPref, setPref } from "./prefs";

export const DEFAULT_LIGATURES = true;

export function getStoredLigatures(): boolean {
  const v = getPref("ligatures");
  return typeof v === "boolean" ? v : DEFAULT_LIGATURES;
}

export function persistLigatures(value: boolean): void {
  setPref("ligatures", value);
}
