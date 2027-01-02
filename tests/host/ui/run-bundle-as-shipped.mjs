#!/usr/bin/env node
/**
 * Standalone D326 P0 "bundle-as-shipped" acceptance gate CLI.
 *
 * Runs `tests/host/ui/bundle-as-shipped.test.ts` with `CONDUCTABLE_P0_GATE=1` under the
 * machine-wide host lock so it exits non-zero (RED) until all 7 product assertions pass
 * on the packed `@conductable/bundle` with serializable YAML config only.
 */
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const res = spawnSync(
  'node',
  ['scripts/with-host-lock.mjs', 'corepack', 'pnpm', 'exec', 'vitest', 'run', 'tests/host/ui/bundle-as-shipped.test.ts'],
  {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      CONDUCTABLE_P0_GATE: '1',
    },
  },
)
process.exit(res.status ?? 1)
