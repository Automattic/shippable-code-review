/* eslint-disable react-refresh/only-export-components */
import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  effectiveCapabilities,
  type CapabilityScope,
} from "./capabilities";
import type {
  Capabilities,
  Capability,
  CapabilityKey,
} from "./primitives/capability";

// The reactive capability context (§1.4, step 9). `base` is the server's
// set, fetched by ServerHealthGate before children mount and refreshed on
// its heartbeat; the workspace sets the scope (its worktree path) and feeds
// `capability.changed` stream frames in. Consumers read one key and hide
// when it is unavailable — a flip-off unmounts whatever `WhenCapable`
// wraps, dialogs included. Same shape as PlanProvider: one provider, typed
// hooks, no reducer involvement (capabilities are not review state).

interface CapabilityContextValue {
  effective: Capabilities;
  setScope: (scope: CapabilityScope) => void;
  apply: (key: CapabilityKey, cap: Capability) => void;
}

const CapabilityContext = createContext<CapabilityContextValue | null>(null);

export function CapabilityProvider({
  base,
  children,
}: {
  base: Capabilities | null;
  children: ReactNode;
}) {
  const [scope, setScopeState] = useState<CapabilityScope>({ worktreePath: null });
  // Stream-applied overrides (today: ai.mcp). Keyed by the worktree path
  // they were received for, so a scope change to another worktree drops
  // them — the new stream re-seeds presence with its subscribe frame.
  const [streamed, setStreamed] = useState<{
    worktreePath: string | null;
    caps: Partial<Record<CapabilityKey, Capability>>;
  }>({ worktreePath: null, caps: {} });

  const setScope = useCallback((next: CapabilityScope) => {
    setScopeState((prev) =>
      prev.worktreePath === next.worktreePath ? prev : next,
    );
  }, []);

  const apply = useCallback((key: CapabilityKey, cap: Capability) => {
    setStreamed((prev) => ({ ...prev, caps: { ...prev.caps, [key]: cap } }));
  }, []);

  const effective = useMemo(
    () =>
      effectiveCapabilities(
        base,
        scope,
        streamed.worktreePath === scope.worktreePath ? streamed.caps : {},
      ),
    [base, scope, streamed],
  );

  // Adjust-during-render: the overrides belong to the scope they arrived
  // under. When the scope moves, forget them and start collecting for the
  // new worktree.
  if (streamed.worktreePath !== scope.worktreePath) {
    setStreamed({ worktreePath: scope.worktreePath, caps: {} });
  }

  const value = useMemo<CapabilityContextValue>(
    () => ({ effective, setScope, apply }),
    [effective, setScope, apply],
  );
  return (
    <CapabilityContext.Provider value={value}>{children}</CapabilityContext.Provider>
  );
}

function useCtx(name: string): CapabilityContextValue {
  const ctx = useContext(CapabilityContext);
  if (!ctx) throw new Error(`${name}: missing CapabilityProvider`);
  return ctx;
}

/** The effective capability for one key — base ∩ scope, stream overrides
 *  applied. Unavailable carries the reason (and setup hints) to show. */
export function useCapability(key: CapabilityKey): Capability {
  return useCtx("useCapability").effective[key];
}

/** The whole effective set — for callers whose key is computed (the def
 *  chip maps a file language to an lsp.* key, or to none). */
export function useCapabilities(): Capabilities {
  return useCtx("useCapabilities").effective;
}

/** The workspace tells the provider which worktree the active changeset
 *  came from (null narrows the worktree-only keys off). */
export function useSetCapabilityScope(): (scope: CapabilityScope) => void {
  return useCtx("useSetCapabilityScope").setScope;
}

/** The workspace's stream handler for `capability.changed`. */
export function useApplyCapabilityEvent(): (key: CapabilityKey, cap: Capability) => void {
  return useCtx("useApplyCapabilityEvent").apply;
}

/** Renders children only while `capability` is available. Hide, never
 *  disable (§15): a flip-off unmounts the subtree, open dialogs included. */
export function WhenCapable({
  capability,
  children,
}: {
  capability: CapabilityKey;
  children: ReactNode;
}) {
  const cap = useCapability(capability);
  return cap.available ? <>{children}</> : null;
}
