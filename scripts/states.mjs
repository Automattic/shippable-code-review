#!/usr/bin/env node
// Lists the app's asserted behaviours by reading test names out of both vitest
// suites. `vitest list` is the whole mechanism — there is no separate catalogue
// to keep in sync, so this cannot drift from what is actually tested.
//
//   npm run states progress          names matching "progress", grouped
//   npm run states -- --run sign-off same, but runs them and marks pass/fail
//   npm run states                   everything (1600+ — you want a pattern)
//
// Matching is vitest's -t: a literal substring of the full "describe > name"
// path, so "sign-off" hits and "sign off" does not.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["server", "web"];

const argv = process.argv.slice(2);
const run = argv.includes("--run");
const pattern = argv.filter((a) => a !== "--run").join(" ").trim();

if (run && !pattern) {
  console.error("--run needs a pattern; running all 1600+ tests is `npm test`.");
  process.exit(2);
}

const args = run
  ? ["run", "-t", pattern, "--reporter=verbose"]
  : ["list", ...(pattern ? ["-t", pattern] : [])];

let passed = 0;
let failed = 0;
let listed = 0;

for (const pkg of PACKAGES) {
  const cwd = path.join(repoRoot, pkg);
  let stdout = "";
  try {
    ({ stdout } = await execFileAsync(path.join(cwd, "node_modules/.bin/vitest"), args, {
      cwd,
      maxBuffer: 64 * 1024 * 1024,
    }));
  } catch (err) {
    // vitest exits non-zero on test failures and on a filter matching nothing.
    // Both still carry the output we want, so only a truly empty stdout is fatal.
    stdout = err.stdout ?? "";
    if (!stdout) {
      console.error(`\n${pkg}: ${err.shortMessage ?? err.message}`);
      continue;
    }
  }

  // Both modes yield "file > describe > … > name"; the run reporter prefixes a
  // status glyph and appends a duration. Group on the shared prefix so it reads
  // as a heading instead of repeating on every line.
  const groups = new Map();
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;

    let status = null;
    let body = line;
    if (run) {
      const glyph = line[0];
      if (glyph !== "✓" && glyph !== "×") continue; // skips "↓", summaries, blanks
      status = glyph;
      body = line.slice(1).trim().replace(/\s+\d+ms$/, "");
      if (glyph === "✓") passed++;
      else failed++;
    }

    const segments = body.split(" > ");
    if (segments.length < 2) continue;
    const name = segments.pop();
    const heading = [`${pkg}/${segments.shift()}`, ...segments].join(" › ");
    const entry = { name, status };
    const list = groups.get(heading);
    if (list) list.push(entry);
    else groups.set(heading, [entry]);
    if (!run) listed++;
  }

  for (const [heading, entries] of groups) {
    console.log(`\n${heading}`);
    for (const { name, status } of entries) {
      console.log(status ? `  ${status} ${name}` : `  ${name}`);
    }
  }
}

if (run) {
  console.log(
    failed
      ? `\n${passed} passed, ${failed} FAILED — rerun in the package for the diff.`
      : `\n${passed} passed.`,
  );
} else if (listed === 0) {
  console.log(`\nNo test names match ${JSON.stringify(pattern)}.`);
} else {
  console.log(
    `\n${listed} asserted behaviours${pattern ? ` matching ${JSON.stringify(pattern)}` : ""}.` +
      `\nAdd --run to check them.`,
  );
}

process.exit(failed ? 1 : 0);
