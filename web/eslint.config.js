import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import tseslint from 'typescript-eslint'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist']),
  {
    files: ['**/*.{ts,tsx}'],
    extends: [
      js.configs.recommended,
      tseslint.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
  },
  {
    // The TUI door (v1-architecture §15): the core imports React zero
    // times. This guards the five files' own imports; their transitive
    // closure is walked by src/core-react-free.test.ts.
    files: ['src/{state,parseDiff,types,view,anchor}.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'react', message: 'The core is React-free (TUI door, v1-architecture §15).' },
            { name: 'react-dom', message: 'The core is React-free (TUI door, v1-architecture §15).' },
          ],
          patterns: [
            {
              group: ['react/*', 'react-dom/*'],
              message: 'The core is React-free (TUI door, v1-architecture §15).',
            },
          ],
        },
      ],
    },
  },
  {
    // Playwright e2e specs. `use` is the fixture-callback parameter name in
    // @playwright/test, not a React hook; empty catches are intentional
    // (localStorage may be denied in the test browser).
    files: ['e2e/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
    rules: {
      'react-hooks/rules-of-hooks': 'off',
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
])
