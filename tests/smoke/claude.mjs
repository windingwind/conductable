/**
 * Real smoke driver for `@conductable/provider-claude` (`PROV-03`, R01/R03).
 *
 * Implements `tests/smoke/README.md`: covers create (pinned UUID), claude_code preset + CLAUDE.md,
 * scoped SDK MCP tool, digest-bound approve/deny with receipt checks, real interrupt, and real
 * separate-process restart with non-trivial recall. Never touches `~/.dsh`.
 */
import { CLAUDE_RUNTIME_VERSION } from '../../packages/provider-claude/lib/index.js'
import { hasClaudeConfigAuth } from '../integration/claude/p0-b-support.mjs'
import { runProv03Smoke } from '../integration/claude/prov-03-smoke.mjs'

/** Requirement covered by this smoke driver. */
export const requirement = 'R01'

/** Acceptance test ID recorded in evidence manifests. */
export const test = 'PROV-03'

/** Executes the real PROV-03 smoke flow and returns a structured smoke result. */
export async function run() {
  const apiKey = process.env['ANTHROPIC_API_KEY']?.trim() ?? ''
  const configDir =
    process.env['CLAUDE_CONFIG_DIR']?.trim() || process.env['CONDUCTABLE_TEST_CLAUDE_HOME']?.trim() || ''
  const hasCreds = apiKey.length > 0 || (configDir.length > 0 && hasClaudeConfigAuth(configDir))
  if (!hasCreds) {
    return {
      status: 'NOT_VERIFIED',
      expected: 'Real Claude Code session executes preset, MCP, approval, interrupt, and real process restart recall',
      actual: 'No ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR, or CONDUCTABLE_TEST_CLAUDE_HOME available on this runner',
      versions: { claudeRuntime: CLAUDE_RUNTIME_VERSION },
      notes: 'Provide ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR, or CONDUCTABLE_TEST_CLAUDE_HOME (a dedicated Claude config dir) to run PROV-03.',
    }
  }

  const result = await runProv03Smoke({ promoteTraces: false })
  return {
    status: 'PASS',
    expected:
      'Pinned UUID create, claude_code preset + CLAUDE.md load, SDK MCP call, digest-bound approve/deny with accepted receipts, real interrupt, and separate-process restart rediscovery + non-echoed secret recall',
    actual: `All ${Object.keys(result.checks).length} PROV-03 checks passed (persisted transcript messages after fresh-process restart: ${result.persistedAfterResume})`,
    versions: { claudeRuntime: CLAUDE_RUNTIME_VERSION, sdk: '0.3.358', bundledCli: '2.1.358' },
    trace: [result.tracePath],
    notes: 'Real run in isolated artifacts/tmp/ workspace; no ~/.dsh touched.',
  }
}
