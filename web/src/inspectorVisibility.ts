import { getPref, setPref } from "./prefs";

export const DEFAULT_SHOW_INSPECTOR = true;

export function getStoredShowInspector(): boolean {
  const v = getPref("show-inspector");
  return typeof v === "boolean" ? v : DEFAULT_SHOW_INSPECTOR;
}

export function persistShowInspector(value: boolean): void {
  setPref("show-inspector", value);
}
