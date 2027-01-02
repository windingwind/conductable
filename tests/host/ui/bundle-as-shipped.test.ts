/**
 * D326 P0 "bundle-as-shipped" acceptance gate (CLEAN-01 precursor).
 *
 * Installs the packed `@conductable/bundle` tarballs into an isolated `DSH_HOME` under
 * `artifacts/tmp/` with ONLY serializable YAML config (zero injected JS callbacks, zero
 * test plugin shims) and checks all 7 product assertions independently.
 *
 * Modes:
 * - `CONDUCTABLE_P0_GATE=1`: strict P0 acceptance gate — EVERY one of the 7 assertions MUST
 *   be GREEN (starts RED on `integration/w2` until PI-01/PI-02/PI-03 land across L1..L9).
 * - Default (`pnpm test:host` while P0 is in flight): runs the exact same live packed-bundle
 *   boot and 7 assertions, prints the per-assertion PASS/FAIL + missing-P0-fix table, and
 *   verifies that every non-passing assertion reports its exact missing P0 fix (never a silent no-op).
 */
import { beforeAll, describe, expect, it } from 'vitest'
import {
  formatBundleAsShippedReport,
  REQUIRED_ASSERTION_IDS,
  runBundleAsShippedScenario,
  type BundleAsShippedReport,
  type BundleAssertionId,
} from './bundle-as-shipped-scenario.js'

const STRICT_P0_GATE = process.env['CONDUCTABLE_P0_GATE'] === '1'

describe('D326 P0 bundle-as-shipped acceptance test (CLEAN-01 precursor, packed tarballs, serializable config only)', () => {
  let report: BundleAsShippedReport

  beforeAll(async () => {
    report = await runBundleAsShippedScenario()
    process.stdout.write(`\n${formatBundleAsShippedReport(report)}\n\n`)
  }, 240_000)

  it('installs packed @conductable/bundle into isolated artifacts/tmp DSH_HOME with serializable YAML config only (zero injected JS)', () => {
    expect(report.dshVersion).toBe('0.4.1-alpha.1')
    expect(report.dshHome).toContain('artifacts/tmp')
    expect(report.bundleVersion).toMatch(/^\d+\.\d+\.\d+/)
    expect(report.serializableUserConfigYaml).not.toMatch(/=>|function\s*\(|require\(|import\(/)
    expect(report.ownerAuthenticated).toBe(true)
    expect(report.assertions.map((a) => a.id)).toEqual([...REQUIRED_ASSERTION_IDS])
  })

  function checkAssertion(id: BundleAssertionId) {
    const entry = report.assertions.find((a) => a.id === id)
    expect(entry, `missing assertion result for ${id}`).toBeDefined()
    if (STRICT_P0_GATE) {
      expect(entry!.passed, `[${id}] ${entry!.missingP0Fix ?? 'failed'}`).toBe(true)
    } else if (!entry!.passed) {
      expect(entry!.missingP0Fix, `failing assertion ${id} must name its missing P0 fix`).toMatch(/PI-0[123]/)
    }
  }

  it('1. session tools present (PI-01 agent-tools)', () => {
    checkAssertion('session-tools-present')
  })

  it('2. agent message delivery (PI-01 agent-tools / messaging)', () => {
    checkAssertion('agent-message-delivery')
  })

  it('3. task report delivered (PI-01 coordination)', () => {
    checkAssertion('task-report-delivered')
  })

  it('4. requestDecision works (PI-01 coordination)', () => {
    checkAssertion('request-decision-works')
  })

  it('5. conductor wake (PI-01 conductor)', () => {
    checkAssertion('conductor-wake')
  })

  it('6. channel inbound at network edge only (PI-01 channels)', () => {
    checkAssertion('channel-inbound')
  })

  it('7. UI reachable (PI-01 / PI-02 ui)', () => {
    checkAssertion('ui-reachable')
  })
})
