import { getPref, setPref } from "./prefs";

function normalizeHost(host: string): string {
  return host.trim().toLowerCase();
}

export function isGithubDotCom(host: string): boolean {
  return normalizeHost(host) === "github.com";
}

export function githubApiBaseForHost(host: string): string {
  const normalized = normalizeHost(host);
  return normalized === "github.com"
    ? "https://api.github.com"
    : `https://${normalized}/api/v3`;
}

export function readTrustedGithubHosts(): string[] {
  const v = getPref("githubTrustedHosts");
  if (!Array.isArray(v)) return [];
  return v.filter((entry): entry is string => typeof entry === "string");
}

export function isGithubHostTrusted(host: string): boolean {
  const normalized = normalizeHost(host);
  if (!normalized) return false;
  if (normalized === "github.com") return true;

  return readTrustedGithubHosts().includes(normalized);
}

export function trustGithubHost(host: string): void {
  const normalized = normalizeHost(host);
  if (!normalized || normalized === "github.com") return;

  const hosts = readTrustedGithubHosts();
  if (!hosts.includes(normalized)) hosts.push(normalized);
  hosts.sort();
  setPref("githubTrustedHosts", hosts);
}
