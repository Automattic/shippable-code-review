# Capabilities

What decides which UI mounts. Landed in migration step 9; design source
`product-analysis/v1-architecture.md` §1.4, decisions in
`docs/superpowers/plans/2026-09-28-migration-step9-capabilities.md`.

A capability is a fact about what this host and this changeset can do —
not a feature flag, and not a statement about whether the server is up
(it is; the boot gate enforced that).

## The rule

**Hide, never disable.** A feature whose capability is unavailable is
absent. When a capability flips off mid-session, its consumers unmount,
open dialogs included.

## Shape

```ts
type CapabilityKey = "lsp.typescript" | "lsp.php" | "ai.mcp" | "picker.directory";

type Capability =
  | { available: true }
  | { available: false; reason: string; setup?: { label; command; notes? }[] };
```

Keys exist only for things something can compute. A key that cannot flip
gates nothing — the in-browser code runner has none, and a language gets
an `lsp.*` key when it gets a server language module.

## Where the value comes from

Effective capability = **server base ∩ ChangeSet-source narrowing**, with
the stream layered in.

| layer | source | keys |
|---|---|---|
| base | `GET /api/capabilities` (`server/src/capabilities.ts`). `ServerHealthGate` fetches it before the app mounts — so the first paint already hides what isn't available — and again on each healthy 30s heartbeat. | `lsp.*` (language-server discovery), `picker.directory` (macOS folder chooser) |
| stream | `capability.changed` on the changeset stream: an un-stamped snapshot frame at subscribe, then every flip. | `ai.mcp` — an agent is watching this worktree's channel |
| narrowing | `effectiveCapabilities` in `web/src/capabilities.ts` (pure). With no worktree path — a pasted diff, a PR without a worktree overlay, the Welcome screen — `lsp.*` and `ai.mcp` are unavailable with a reason, whatever the base or the stream says. | `lsp.*`, `ai.mcp` |

## Reading it

`CapabilityProvider` (`web/src/CapabilityProvider.tsx`) holds the three
layers; the workspace sets the scope to its worktree path and routes
stream frames in. Stream overrides belong to the scope they arrived
under and are dropped when it changes.

- `useCapability(key)` — one key.
- `useCapabilities()` — the set, for a computed key (the def chip maps a
  file language to an `lsp.*` key via `lspKeyForLanguage`).
- `<WhenCapable capability="…">` — renders children only while available.

Capabilities are not review state: they never enter the reducer or the
persisted snapshot.

## Consumers today

| key | gates |
|---|---|
| `picker.directory` | the `choose folder…` button (Welcome, LoadModal) |
| `lsp.typescript`, `lsp.php` | click-through to definition; the `def:` chip, which is also the "off because X" surface — hover for the reason, click for a dialog with each install command and a copy button (`CapabilitySetupModal`) |
| `ai.mcp` | regenerate plan / queue AI review, the agent-watching indicators, and the regenerate confirm, which closes when the agent leaves |

## Adding one

1. Add the key to `CAPABILITY_KEYS` (`web/src/primitives/capability.ts`).
2. Compute it in `server/src/capabilities.ts` — or emit
   `capability.changed` for it if it is per-channel.
3. If it needs a worktree, say so in `NEEDS_WORKTREE`
   (`web/src/capabilities.ts`).
4. Wrap the consumer in `WhenCapable`.
