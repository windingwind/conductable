/**
 * Real smoke driver for `@conductable/provider-claude` (`PROV-03`, R01/R03).
 *
 * Implements the `tests/smoke/README.md` driver contract consumed by `scripts/smoke.mjs claude`.
 * Runs only against the real pinned Claude Agent SDK (0.3.358 / CLI 2.1.358) in an isolated
 * workspace under `artifacts/tmp/`; never substitutes mocks or touches `~/.dsh`.
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { CLAUDE_RUNTIME_VERSION } from '../../packages/provider-claude/lib/index.js'
import { runProv03Smoke } from '../integration/claude/prov-03-smoke.mjs'

/** Requirement covered by this smoke driver. */
export const requirement = 'R01'

/** Acceptance test ID recorded in evidence manifests. */
export const test = 'PROV-03'

/** Executes the real PROV-03 smoke flow and returns a structured smoke result. */
export async function run() {
  const configDir = process.env['CLAUDE_CONFIG_DIR'] || join(homedir(), '.claude-rai')
  const hasCreds = Boolean(process.env['ANTHROPIC_API_KEY']) || existsSync(configDir)
  if (!hasCreds) {
    return {
      status: 'NOT_VERIFIED',
      expected: 'Real Claude Code session executes preset, MCP, approval, and detach/resume',
      actual: 'No ANTHROPIC_API_KEY or CLAUDE_CONFIG_DIR slot available on this runner',
      versions: { claudeRuntime: CLAUDE_RUNTIME_VERSION },
      notes: 'Provide ANTHROPIC_API_KEY or CLAUDE_CONFIG_DIR (e.g. agent-deck claude-rai) to run PROV-03.',
    }
  }

  const result = await runProv03Smoke({ promoteTraces: false })
  return {
    status: 'PASS',
    expected:
      'Pinned UUID create, claude_code preset + CLAUDE.md load, SDK MCP call, digest-bound approve/deny, detach/resume continuity, and persisted transcript recall',
    actual: `All ${Object.keys(result.checks).length} PROV-03 checks passed (persisted transcript messages: ${result.persistedAfterResume})`,
    versions: { claudeRuntime: CLAUDE_RUNTIME_VERSION, sdk: '0.3.358', bundledCli: '2.1.358' },
    trace: [result.tracePath],
    notes: 'Real run in isolated artifacts/tmp/ workspace; no ~/.dsh touched.',
  }
}
