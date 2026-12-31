import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// Suites map 1:1 to the gate commands in package.json (spec p.37) and are shared with
// scripts/run-suite.mjs, which refuses to report success for a suite with no tests.
const suites: Record<string, string[]> = JSON.parse(readFileSync(new URL('./tests/suites.json', import.meta.url), 'utf8'))

export default defineConfig({
  test: {
    projects: Object.entries(suites).map(([name, include]) => ({
      test: { name, include, environment: 'node' },
    })),
  },
})
