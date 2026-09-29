import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The TUI door (v1-architecture §15): the core — state, parseDiff, types,
// view, anchor — imports React zero times, so a second consumer (a TUI, a
// CLI) can take the review model without a DOM. ESLint guards the five
// files' direct imports; this test walks their transitive closure, which is
// where the drift actually happens: a helper under state.ts grows a useMemo.

const SRC = path.dirname(fileURLToPath(import.meta.url));
const CORE = ["state.ts", "parseDiff.ts", "types.ts", "view.ts", "anchor.ts"];

const SPECIFIER =
  /(?:import|export)\s[^"']*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;

const isReact = (spec: string) => /^react(-dom)?(\/|$)/.test(spec);

function resolve(from: string, spec: string): string | null {
  const base = path.resolve(path.dirname(from), spec);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every module reachable from `roots` through relative imports, plus the
 *  React imports found on the way, as "<file> → <specifier>". */
function closure(roots: string[]): { modules: string[]; reactEdges: string[] } {
  const seen = new Set<string>();
  const reactEdges: string[] = [];
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const source = fs.readFileSync(file, "utf8");
    for (const m of source.matchAll(SPECIFIER)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (isReact(spec)) {
        reactEdges.push(`${path.relative(SRC, file)} → ${spec}`);
      } else if (spec.startsWith(".")) {
        const target = resolve(file, spec);
        if (target) walk(target);
      }
    }
  };
  roots.forEach(walk);
  return { modules: [...seen].map((f) => path.relative(SRC, f)), reactEdges };
}

describe("the React-free core (TUI door)", () => {
  const core = closure(CORE.map((f) => path.join(SRC, f)));

  it("nothing the core reaches imports React", () => {
    expect(core.reactEdges).toEqual([]);
  });

  it("nothing the core reaches is a .tsx module", () => {
    expect(core.modules.filter((m) => m.endsWith(".tsx"))).toEqual([]);
  });

  it("the walk actually reaches the core's helpers — an empty closure would pass vacuously", () => {
    expect(core.modules).toEqual(expect.arrayContaining([...CORE, "quiz.ts", "interactionAnchor.ts"]));
  });

  it("the same walk does find React where it exists — the detector detects", () => {
    const provider = closure([path.join(SRC, "CapabilityProvider.tsx")]);
    expect(provider.reactEdges).toContain("CapabilityProvider.tsx → react");
  });
});
