/**
 * Directive §10 Joint Gate mapping and evaluator for `tools/ic-dryrun --gates`.
 *
 * Maps each of the 8 M2 Integration Candidate joint gates from owner directive §10 to its
 * workspace test files and suites, and evaluates each gate on the combined tree as one of:
 * - `FAIL`: any mapped test failed or its suite exited non-zero without passing that file
 * - `MISSING`: one or more mapped test files do not exist on the combined tree
 * - `NOT_VERIFIED`: all mapped test files exist and none failed, but at least one mapped test
 *   belongs to a suite not executed in this dry-run (e.g. `test:host` / `test:probes` or skipped
 *   after install failure) or had 0 passed / >0 skipped assertions
 * - `PASS`: every mapped test file exists, was executed in this dry-run, passed >=1 test, and
 *   had 0 failed and 0 skipped tests
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * @typedef {object} GateTestMapping
 * @property {string} suite - Package script suite id (e.g. `test:e2e:fake`, `test:contract`, `test:host`, `test:probes`).
 * @property {string} file - Workspace-relative path to the test file.
 */

/**
 * @typedef {object} JointGateSpec
 * @property {string} id - Stable joint-gate identifier (`JG-01`..`JG-08`).
 * @property {string} name - Directive §10 joint gate name.
 * @property {readonly GateTestMapping[]} tests - Mapped test files and suites.
 */

/** @type {readonly JointGateSpec[]} */
export const DIRECTIVE_10_JOINT_GATES = [
  {
    id: 'JG-01',
    name: 'Multi-level authz and refusal',
    tests: [
      { suite: 'test:e2e:fake', file: 'tests/e2e/authz/multi-level-authority.test.ts' },
      { suite: 'test:security', file: 'tests/security/org-messaging-security.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/organization.test.ts' },
    ],
  },
  {
    id: 'JG-02',
    name: 'Three-harness active messaging',
    tests: [
      { suite: 'test:contract', file: 'tests/contracts/agent-tools.test.ts' },
      { suite: 'test:probes', file: 'tests/probes/ring/three-harness-ring.test.ts' },
    ],
  },
  {
    id: 'JG-03',
    name: 'Provider event isolation',
    tests: [
      { suite: 'test:e2e:fake', file: 'tests/e2e/runtime/provider-event-isolation.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/session.contract.test.ts' },
    ],
  },
  {
    id: 'JG-04',
    name: 'Command crash recovery',
    tests: [
      { suite: 'test:e2e:fake', file: 'tests/e2e/runtime/command-crash-recovery.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/session-regressions.contract.test.ts' },
      { suite: 'test:host', file: 'tests/host/recovery/rec-01-restart-order.test.ts' },
      { suite: 'test:host', file: 'tests/host/recovery/rec-02-crash-in-doubt.test.ts' },
    ],
  },
  {
    id: 'JG-05',
    name: 'Message batch reconciliation and loop suppression',
    tests: [
      { suite: 'test:e2e:fake', file: 'tests/e2e/runtime/messaging-reconciliation-loops.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/messaging.test.ts' },
    ],
  },
  {
    id: 'JG-06',
    name: 'Approval expiry and parameter binding',
    tests: [
      { suite: 'test:e2e:fake', file: 'tests/e2e/authz/approval-binding.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/provider-dsh.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/provider-codex.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/provider-claude.test.ts' },
    ],
  },
  {
    id: 'JG-07',
    name: 'Credential isolation',
    tests: [
      { suite: 'test:e2e:fake', file: 'tests/e2e/authz/credential-isolation.test.ts' },
      { suite: 'test:contract', file: 'tests/contracts/agent-tools.test.ts' },
      { suite: 'test:integration', file: 'tests/integration/claude/p0-b-policy.test.ts' },
    ],
  },
  {
    id: 'JG-08',
    name: 'Plugin registration order and unload/reload',
    tests: [
      { suite: 'test:e2e:fake', file: 'tests/e2e/runtime/plugin-registration-lifecycle.test.ts' },
      { suite: 'test:host', file: 'tests/host/plugins/plugin-order-reload.test.ts' },
    ],
  },
]

/**
 * @typedef {object} VitestFileStat
 * @property {string} file
 * @property {string} suite
 * @property {'passed' | 'failed'} status
 * @property {number} passed
 * @property {number} failed
 * @property {number} skipped
 */

/**
 * Parses per-file test statistics from a Vitest JSON report (`--reporter=json`).
 *
 * @param {string} reportPath
 * @param {string} worktreeDir
 * @param {string} suiteId
 * @returns {Map<string, VitestFileStat>}
 */
export function parseVitestFileStats(reportPath, worktreeDir, suiteId) {
  /** @type {Map<string, VitestFileStat>} */
  const stats = new Map()
  if (!existsSync(reportPath)) return stats
  let report
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'))
  } catch (err) {
    throw new Error(
      `Failed to parse Vitest JSON report ${reportPath}: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    )
  }

  for (const suite of report.testResults ?? []) {
    if (!suite.name) continue
    const relFile = relative(worktreeDir, suite.name).replaceAll('\\', '/')
    const assertions = suite.assertionResults ?? []
    let passed = 0
    let failed = 0
    let skipped = 0
    for (const a of assertions) {
      if (a.status === 'passed') passed += 1
      else if (a.status === 'failed') failed += 1
      else skipped += 1
    }
    const status = suite.status === 'failed' || failed > 0 ? 'failed' : 'passed'
    stats.set(`${suiteId}::${relFile}`, { file: relFile, suite: suiteId, status, passed, failed, skipped })
  }
  return stats
}

/**
 * Evaluates all directive §10 joint gates against the combined worktree and suite results.
 *
 * @param {{
 *   worktreeDir: string,
 *   fileStats: ReadonlyMap<string, VitestFileStat>,
 *   executedSuites: ReadonlySet<string>,
 *   failedSuites: ReadonlySet<string>,
 *   gates?: readonly JointGateSpec[],
 * }} opts
 * @returns {Array<{
 *   id: string,
 *   name: string,
 *   status: 'PASS' | 'FAIL' | 'NOT_VERIFIED' | 'MISSING',
 *   suites: string[],
 *   evidence: string[],
 * }>}
 */
export function evaluateJointGates(opts) {
  const gates = opts.gates ?? DIRECTIVE_10_JOINT_GATES
  const results = []

  for (const gate of gates) {
    const suites = [...new Set(gate.tests.map(t => t.suite))].toSorted()
    /** @type {string[]} */
    const evidence = []
    let hasFail = false
    let hasMissing = false
    let hasNotVerified = false

    for (const mapping of gate.tests) {
      const exists = existsSync(join(opts.worktreeDir, mapping.file))
      if (!exists) {
        hasMissing = true
        evidence.push(`\`${mapping.file}\` (${mapping.suite}: MISSING)`)
        continue
      }

      const key = `${mapping.suite}::${mapping.file}`
      const stat = opts.fileStats.get(key)
      if (!opts.executedSuites.has(mapping.suite)) {
        hasNotVerified = true
        evidence.push(`\`${mapping.file}\` (${mapping.suite}: NOT_RUN)`)
      } else if (!stat) {
        if (opts.failedSuites.has(mapping.suite)) {
          hasFail = true
          evidence.push(`\`${mapping.file}\` (${mapping.suite}: suite FAIL, no file report)`)
        } else {
          hasNotVerified = true
          evidence.push(`\`${mapping.file}\` (${mapping.suite}: not in report)`)
        }
      } else if (stat.status === 'failed' || stat.failed > 0) {
        hasFail = true
        evidence.push(`\`${mapping.file}\` (${mapping.suite}: ${stat.failed} failed / ${stat.passed} passed)`)
      } else if (stat.passed === 0 || stat.skipped > 0) {
        hasNotVerified = true
        evidence.push(`\`${mapping.file}\` (${mapping.suite}: ${stat.passed} passed, ${stat.skipped} skipped)`)
      } else {
        evidence.push(`\`${mapping.file}\` (${mapping.suite}: ${stat.passed} passed)`)
      }
    }

    /** @type {'PASS' | 'FAIL' | 'NOT_VERIFIED' | 'MISSING'} */
    let status = 'PASS'
    if (gate.tests.length === 0 || hasMissing) status = 'MISSING'
    if (hasNotVerified && status === 'PASS') status = 'NOT_VERIFIED'
    if (hasFail) status = 'FAIL'

    results.push({ id: gate.id, name: gate.name, status, suites, evidence })
  }

  return results
}

/**
 * Renders the directive §10 Joint Gate markdown section for `docs/delivery/ic-dryrun.md`.
 *
 * @param {ReadonlyArray<{
 *   id: string,
 *   name: string,
 *   status: 'PASS' | 'FAIL' | 'NOT_VERIFIED' | 'MISSING',
 *   suites: readonly string[],
 *   evidence: readonly string[],
 * }>} gateResults
 * @returns {string[]}
 */
export function renderJointGateTable(gateResults) {
  const lines = [
    '## Directive §10 Joint Gate Table',
    '',
    '| Gate | Directive §10 Joint Gate | Suites | Mapped Test Files / Evidence | Status |',
    '| --- | --- | --- | --- | --- |',
  ]
  for (const g of gateResults) {
    const suiteList = g.suites.map(s => `\`${s}\``).join(', ')
    const evList = g.evidence.join('<br>')
    lines.push(`| \`${g.id}\` | ${g.name} | ${suiteList} | ${evList} | \`${g.status}\` |`)
  }
  lines.push('')
  return lines
}
