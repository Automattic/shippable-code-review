import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import "./detached.css";
import { DetachedHost } from "./detachedHost";
import { hydratePrefs } from "./prefs";
import { applyThemeToRoot, getStoredThemeId } from "./tokens";

// Prefs are per-user server state shared with the parent review window, so
// the theme picked over there is the one the detached child paints with.
// Hydrate before first paint — the default-theme flash otherwise lasts the
// whole window lifetime, since we only read on boot. Live theme switches in
// the parent are picked up via the snapshot bridge in slice (b)/(c) (or
// simply on re-attach + detach).
void hydratePrefs().then(() => {
  applyThemeToRoot(document.documentElement, getStoredThemeId());

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <DetachedHost />
    </StrictMode>,
  );
});
