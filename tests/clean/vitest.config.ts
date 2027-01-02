import { defineConfig } from 'vitest/config'

/**
 * Standalone Vitest config for the CLEAN-01 packaged-DMG suite (`tests/clean/`).
 * Keeps `tests/suites.json` untouched (coordinator-owned) while allowing local and
 * macOS CI `install`-job execution via `vitest run --config tests/clean/vitest.config.ts`.
 */
export default defineConfig({
  test: {
    name: 'clean',
    include: ['tests/clean/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
  },
})
