import { readFileSync } from 'node:fs'
import { defineConfig } from 'vitest/config'

// Suites map 1:1 to the gate commands in package.json (spec p.37) and are shared with
// scripts/run-suite.mjs, which refuses to report success for a suite with no tests.
const suites: Record<string, string[]> = JSON.parse(readFileSync(new URL('./tests/suites.json', import.meta.url), 'utf8'))

// Suites that start real DSH hosts or provider processes run their files one at a time. Measured on
// DSH 0.4.1-alpha.1 (#49): DSH shutdown blocks in macOS FSEvents teardown (uv_fs_event_stop ->
// uv__fsevents_close -> uv_sem_wait), which fseventsd serializes across processes; one host exits in
// ~4 s, seven in parallel take 26-36 s and overran the shutdown budget. See docs/assumptions.md A-15.
const SERIAL_SUITES = new Set(['host', 'probes'])

export default defineConfig({
  test: {
    projects: Object.entries(suites).map(([name, include]) => ({
      test: { name, include, environment: 'node', fileParallelism: !SERIAL_SUITES.has(name) },
    })),
  },
})
