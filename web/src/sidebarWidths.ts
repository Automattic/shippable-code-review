import { getPref, setPref } from "./prefs";

export const DEFAULT_SIDEBAR_WIDTH = 320;
export const DEFAULT_INSPECTOR_WIDTH = 340;

export const SIDEBAR_MIN = 240;
export const SIDEBAR_MAX = 640;
export const INSPECTOR_MIN = 260;
export const INSPECTOR_MAX = 560;

const clamp = (px: number, min: number, max: number): number =>
  Math.round(Math.min(max, Math.max(min, px)));

export const clampSidebarWidth = (px: number): number =>
  clamp(px, SIDEBAR_MIN, SIDEBAR_MAX);
export const clampInspectorWidth = (px: number): number =>
  clamp(px, INSPECTOR_MIN, INSPECTOR_MAX);

function readWidth(
  key: string,
  fallback: number,
  clampFn: (px: number) => number,
): number {
  const v = getPref(key);
  return typeof v === "number" && Number.isFinite(v) ? clampFn(v) : fallback;
}

export const getStoredSidebarWidth = (): number =>
  readWidth("sidebar-width", DEFAULT_SIDEBAR_WIDTH, clampSidebarWidth);
export const getStoredInspectorWidth = (): number =>
  readWidth("inspector-width", DEFAULT_INSPECTOR_WIDTH, clampInspectorWidth);

export const persistSidebarWidth = (value: number): void =>
  setPref("sidebar-width", value);
export const persistInspectorWidth = (value: number): void =>
  setPref("inspector-width", value);
