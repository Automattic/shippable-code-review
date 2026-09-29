import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import "./LoadModal.css";
import { CopyButton } from "./CopyButton";
import type { CapabilitySetup } from "../primitives/capability";

interface Props {
  title: string;
  /** Why the capability is unavailable. */
  reason: string;
  /** The ways to make it available, each with a command to copy. */
  setup: CapabilitySetup[];
  onClose: () => void;
}

// How to turn an unavailable capability on. A hover tooltip can show a
// command but not hand it over, so the chip that reports the capability
// opens this instead.
export function CapabilitySetupModal({ title, reason, setup, onClose }: Props) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") onClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="modal" onClick={onClose}>
      <div
        className="modal__box"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        style={{ maxWidth: 720 }}
      >
        <header className="modal__h">
          <span className="modal__h-label">{title}</span>
          <button type="button" className="modal__close" onClick={onClose}>
            × close
          </button>
        </header>
        <section className="modal__sec">
          <p className="modal__hint">{reason}</p>
          <ul style={{ listStyle: "none", padding: 0, margin: "8px 0" }}>
            {setup.map((option) => (
              <li
                key={option.label}
                style={{
                  padding: "10px 0",
                  borderTop: "1px solid var(--rule, rgba(0,0,0,0.08))",
                }}
              >
                <strong>{option.label}</strong>
                <div
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    marginTop: 6,
                  }}
                >
                  <pre
                    style={{
                      flex: 1,
                      margin: 0,
                      padding: "8px 10px",
                      background: "var(--code-bg, rgba(0,0,0,0.04))",
                      borderRadius: 4,
                      fontSize: 12,
                      whiteSpace: "pre-wrap",
                      overflowWrap: "anywhere",
                    }}
                  >
                    <code>{option.command}</code>
                  </pre>
                  <CopyButton text={option.command} title={`Copy the ${option.label} command`} />
                </div>
                {option.notes && (
                  <div className="modal__hint" style={{ margin: "6px 0 0" }}>
                    {option.notes}
                  </div>
                )}
              </li>
            ))}
          </ul>
          <div className="modal__row modal__row--end">
            <button
              type="button"
              ref={closeRef}
              className="modal__btn modal__btn--primary"
              onClick={onClose}
            >
              done
            </button>
          </div>
        </section>
      </div>
    </div>,
    document.body,
  );
}
