# Click-through Definitions

## What it is
Click a symbol in a diff hunk — function, method, class, interface, trait, constant — to jump to its definition. Targets inside the changeset scroll into view in the diff; targets in files the diff doesn't touch open in a peek panel.

## What it does
- Supports JavaScript / TypeScript (`.js`, `.jsx`, `.ts`, `.tsx`) and PHP (`.php`, `.phtml`).
- Uses the language server you already have installed. Discovery probes `SHIPPABLE_<lang>_LSP` first, then `PATH`, then project-local `node_modules/.bin` / `vendor/bin`.
- The `def: …` chip in the diff toolbar shows whether the current file's language is reachable. Hover it to see why a language reads as unavailable; click it for the install commands, each with a copy button. The chip reads the `lsp.*` capabilities (`docs/concepts/capabilities.md`).
- Markdown and other non-programming files get no chip — quietly out of scope.
- Variable lookups, find-references, rename, call-hierarchy, and framework-specific magic (Laravel facades, Symfony DI) are out of scope; the LSP returns what it can natively.

## Install

JS/TS uses [`typescript-language-server`](https://github.com/typescript-language-server/typescript-language-server). Install globally (`npm i -g typescript-language-server typescript`) or rely on the one in your project's `node_modules`.

PHP works against either:

- **Intelephense** (recommended; free tier is enough for definition lookup):
  `npm install -g intelephense`
- **Phpactor** (pure-OSS fallback):
  `composer global require phpactor/phpactor`

Or point at an explicit binary via `SHIPPABLE_PHP_LSP=/path/to/binary`.

## v0 limitations

- **Bundled LSP not yet shipped.** Today you need to install a language server yourself; the desktop app does not bundle one. Tracked in [`docs/plans/lsp-php.md`](../plans/lsp-php.md) for PHP.
- **No worktree, no click-through.** A pasted diff or a PR without a worktree overlay narrows `lsp.*` off; the chip reads `def: worktree only`. Memory-only PHP analysis via `@php-wasm` is in [`docs/plans/plan-symbols.md`](../plans/plan-symbols.md).
