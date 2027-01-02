/**
 * Wave-2 live-tier E05 three-harness restart-recovery probe (`tests/probes/scenarios/`,
 * R08 / spec pp.32, 36; ADR-0008, ADR-0012).
 *
 * Deterministic unit tests verify `evaluateE05LiveOutcome` and `evaluateRec01Status` (including
 * unchanged-generation, unrelated-error-code, blind-resend `boot2DeliverCalls=1`, reconciled-ID,
 * recipient-inbox, binding-epoch/grant, conductor-start, and missing-model controls), `E05`
 * release-gate eligibility, and fail-closed `NOT_VERIFIED` when credentials are absent.
 *
 * The live three-harness test runs real DSH (Boot 1 -> restart -> Boot 2 in an isolated disposable
 * `DSH_HOME`), real Codex App Server (same provider ID, restored thread, restart while native
 * approval is pending), and real Claude Code (two-process `PreToolUse` `defer`/resume from #157)
 * using strictly `CONDUCTABLE_TEST_DSH_HOME`, `CONDUCTABLE_TEST_CODEX_HOME`, and
 * `CONDUCTABLE_TEST_CLAUDE_HOME`, serially under the host lock (`pnpm test:probes`).
 */
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluateE05LiveOutcome,
  evaluateRec01Status,
  EXPECTED_SPEC_P32_ORDER,
  runE05ClaudeDeferStage,
  runLiveE05Recovery,
  type E05LiveObservation,
} from './e05-live-runner.js'
import { emitScenarioProbeEvidence, evaluateReleaseGateEligibility } from './release-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function makePassingObservation(overrides: Partial<E05LiveObservation> = {}): E05LiveObservation {
  return {
    dsh: {
      modelId: 'deepseek-flash',
      observedOrder: [...EXPECTED_SPEC_P32_ORDER],
      strictOrder: true,
      identityRecovered: true,
      bindingEpochBefore: 1,
      bindingEpochAfter: 1,
      bindingEpochVerified: true,
      grantVerified: true,
      taskRecovered: true,
      decisionRecovered: true,
      recoveredStateBeforeReg: 'in-doubt',
      restoredOwnership: 'managed',
      pendingRequestsAfterRestart: 0,
      boot1Generation: 1,
      boot2Generation: 2,
      replayedSendState: 'in-doubt',
      replayedSendFlag: true,
      dshSendEffects: 1,
      dshGatedSideEffects: 0,
      staleApprovalRejected: true,
      staleApprovalErrorCode: 'EXPIRED',
      expectedDeliveryId: 'del-1',
      deliveryStateBeforeReconcile: 'IN_DOUBT',
      deliveryStateAfterReconcile: 'delivered',
      boot2DeliverCalls: 0,
      msgDeliverEffects: 1,
      reconciledIds: ['del-1'],
      recipientInboxRecovered: true,
      stage5BeforeStage4Release: 'pending',
      stage6BeforeStage4Release: 'pending',
      conductorSubscribeCalls: 1,
      outboxStatusAtConductorSubscribe: 'ready',
      conductorStartedAfterStage5: true,
      productionCoordinationAutomationGated: true,
      zeroTestRegisteredGateOwners: true,
      outboxBarrierVerified: true,
    },
    codex: {
      modelId: 'gpt-6.3-astra',
      outcome: 'expired_fail_safe',
      sessionRestoredAfterRestart: true,
      closedStatus: 'expired',
      decisionStatusAfterRestart: 'expired',
      decisionApplyStateAfterRestart: 'not-applied',
      staleRespondErrorCode: 'CONFLICT',
      staleResolveErrorCode: 'EXPIRED',
      staleReuseBlocked: true,
      sideEffectsAfterRestart: 0,
    },
    claude: {
      modelId: 'claude-haiku-4-5-20251001',
      evaluation: {
        supported: true,
        outcome: 'correlated_resume',
        status: 'PASS',
        observedBehavior: 'correlated resume executed deferred tool once after allow',
        deferredToolUseId: 'toolu_1',
        resumedToolUseId: 'toolu_1',
        correlated: true,
        fileWrittenBeforeResume: false,
        fileWrittenAfterResume: true,
      },
    },
    ...overrides,
  }
}

describe('Wave-2 E05 live three-harness restart recovery (R08 / spec pp.32, 36)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('evaluates E05 sub-criteria deterministically and fails closed on every negative control', async () => {
    const base = makePassingObservation()
    const passEval = evaluateE05LiveOutcome(base)
    expect(passEval.status).toBe('PASS')
    expect(passEval.failures).toEqual([])
    expect(passEval.missingModels).toEqual([])
    expect(passEval.e05Actual['recoveredDomains']).toEqual({
      inbox: true,
      identity: true,
      tasks: true,
      decisions: true,
    })
    expect(passEval.e05Actual['duplicateSideEffects']).toBe(0)
    expect(passEval.rec01ComponentActual['productionCoordinationAutomationGated']).toBe(true)
    expect(passEval.rec01ComponentActual['zeroTestRegisteredGateOwners']).toBe(true)
    expect(evaluateRec01Status(passEval.rec01ComponentActual, base.dsh.modelId).status).toBe('PASS')

    // Shared E05 + REC-01 negative controls: every single DSH recovery/gating mutation must fail BOTH verdicts.
    const dshMutations: Array<{ label: string; patch: Partial<E05LiveObservation['dsh']> }> = [
      { label: 'blind resend', patch: { boot2DeliverCalls: 1 } },
      { label: 'unchanged generation', patch: { boot2Generation: base.dsh.boot1Generation } },
      { label: 'unrelated stale code', patch: { staleApprovalErrorCode: 'UNAVAILABLE' } },
      { label: 'missing conductor start', patch: { conductorStartedAfterStage5: false, conductorSubscribeCalls: 0 } },
      { label: 'conductor subscribed during Stage 5', patch: { outboxStatusAtConductorSubscribe: 'running' } },
      { label: 'production gating false', patch: { productionCoordinationAutomationGated: false } },
      { label: 'reversed stage order', patch: { observedOrder: [...EXPECTED_SPEC_P32_ORDER].toReversed() } },
      { label: 'recipient inbox missing', patch: { recipientInboxRecovered: false } },
      { label: 'duplicate msg deliver effect', patch: { msgDeliverEffects: 2 } },
      { label: 'grant unverified', patch: { grantVerified: false } },
      { label: 'binding epoch unverified', patch: { bindingEpochVerified: false } },
      { label: 'delivery not IN_DOUBT before reconcile', patch: { deliveryStateBeforeReconcile: 'accepted' } },
    ]
    for (const { label, patch } of dshMutations) {
      const mutated = evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, ...patch } })
      expect(mutated.status, `E05 must FAIL on ${label}`).toBe('FAIL')
      expect(
        evaluateRec01Status(mutated.rec01ComponentActual, base.dsh.modelId).status,
        `REC-01 must FAIL on ${label}`,
      ).toBe('FAIL')
    }

    expect(evaluateRec01Status(passEval.rec01ComponentActual, null).status).toBe('NOT_VERIFIED')

    // Verify emitted E05 manifest passes release-gate eligibility when mode='real' + real models.
    const evidenceRoot = makeTempDir('e05-eval-manifest')
    tempDirs.push(evidenceRoot)
    const { written, manifest } = await emitScenarioProbeEvidence({
      requirement: 'R08',
      testId: 'E05',
      status: passEval.status,
      credentialsPresent: true,
      models: [
        { provider: 'dsh', modelId: 'deepseek-flash', kind: 'real' },
        { provider: 'codex', modelId: 'gpt-6.3-astra', kind: 'real' },
        { provider: 'claude', modelId: 'claude-haiku-4-5-20251001', kind: 'real' },
      ],
      versions: { node: process.version, dsh: '0.4.1-alpha.1', codex: 'codex-cli 0.180.0', claude: '2.1.346' },
      command: 'corepack pnpm@11.28.5 run test:probes tests/probes/scenarios/e05-live-recovery.probe.test.ts',
      expected: { duplicateSideEffects: 0 },
      actual: passEval.e05Actual,
      sideEffects: { duplicateSideEffects: 0 },
      logs: ['[E05-eval] synthetic unit check of manifest schema'],
      trace: [{ phase: 'eval', ok: true }],
      notes: 'Unit check of E05 manifest fields',
      evidenceRoot,
      caseSlug: 'e05-eval-unit',
    })
    expect(evaluateReleaseGateEligibility(manifest, { manifestDir: written.dir }).eligible).toBe(true)

    // Negative controls: unchanged generation & unrelated stale error code -> FAIL
    expect(evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, boot2Generation: 1 } }).status).toBe('FAIL')
    expect(
      evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, staleApprovalErrorCode: 'UNAVAILABLE' } }).status,
    ).toBe('FAIL')

    // Negative controls: empty or duplicate reconciledIds, missing recipient inbox -> FAIL
    expect(evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, reconciledIds: [] } }).status).toBe('FAIL')
    expect(
      evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, reconciledIds: ['del-1', 'del-1'] } }).status,
    ).toBe('FAIL')
    expect(evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, recipientInboxRecovered: false } }).status).toBe('FAIL')

    // Negative controls: missing binding epoch or grant verification -> FAIL
    expect(evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, bindingEpochVerified: false } }).status).toBe('FAIL')
    expect(evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, grantVerified: false } }).status).toBe('FAIL')

    // Negative controls: duplicate delivery, wrong order -> FAIL
    expect(evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, boot2DeliverCalls: 1 } }).status).toBe('FAIL')
    expect(evaluateE05LiveOutcome({ ...base, dsh: { ...base.dsh, strictOrder: false } }).status).toBe('FAIL')

    // Negative controls: Codex unrestored session, unrelated error code ('NOT_FOUND'), or side effect -> FAIL
    expect(
      evaluateE05LiveOutcome({ ...base, codex: { ...base.codex, sessionRestoredAfterRestart: false } }).status,
    ).toBe('FAIL')
    expect(
      evaluateE05LiveOutcome({ ...base, codex: { ...base.codex, staleResolveErrorCode: 'NOT_FOUND' } }).status,
    ).toBe('FAIL')
    expect(
      evaluateE05LiveOutcome({ ...base, codex: { ...base.codex, sideEffectsAfterRestart: 1, outcome: 'failed' } }).status,
    ).toBe('FAIL')

    // Negative control: missing reported Codex model -> NOT_VERIFIED (never synthesized fallback)
    const missingModel = evaluateE05LiveOutcome({ ...base, codex: { ...base.codex, modelId: null } })
    expect(missingModel.status).toBe('NOT_VERIFIED')
    expect(missingModel.missingModels).toEqual(['codex'])

    // Negative control: Claude premature execution before resume -> FAIL
    expect(
      evaluateE05LiveOutcome({
        ...base,
        claude: {
          modelId: 'claude-haiku-4-5-20251001',
          evaluation: {
            supported: false,
            outcome: 'failed',
            status: 'FAIL',
            observedBehavior: 'Tool executed during Turn 1 despite defer',
            deferredToolUseId: 'toolu_1',
            resumedToolUseId: null,
            correlated: false,
            fileWrittenBeforeResume: true,
            fileWrittenAfterResume: false,
          },
        },
      }).status,
    ).toBe('FAIL')
  })

  it('isolates E05 Claude defer/resume in a disposable mode-0700 clone, never mutates the test home, and cleans up on success or error', async () => {
    const sourceHome = makeTempDir('e05-claude-src-home')
    const workspace = makeTempDir('e05-claude-workspace')
    tempDirs.push(sourceHome, workspace)

    const credPayload = JSON.stringify({ claudeAiOauth: { accessToken: 'tok-e05-guard-only' } })
    writeFileSync(join(sourceHome, '.credentials.json'), credPayload, 'utf8')
    writeFileSync(join(sourceHome, 'settings.json'), JSON.stringify({ theme: 'dark' }), 'utf8')
    writeFileSync(join(sourceHome, 'unrelated-note.txt'), 'must-not-be-copied', 'utf8')
    const sourceBefore = readdirSync(sourceHome).toSorted()

    const savedClaudeHome = process.env['CONDUCTABLE_TEST_CLAUDE_HOME']
    const savedCfgDir = process.env['CLAUDE_CONFIG_DIR']
    process.env['CONDUCTABLE_TEST_CLAUDE_HOME'] = sourceHome
    process.env['CLAUDE_CONFIG_DIR'] = '/sentinel/e05-prior-claude-dir'

    let observedDisposableDir = ''
    try {
      const evaluation = await runE05ClaudeDeferStage({
        claudeSourceHome: sourceHome,
        workspace,
        model: 'claude-haiku-4-5-20251001',
        runner: async (opts) => {
          observedDisposableDir = opts.configDir
          expect(opts.configDir).not.toBe(sourceHome)
          expect(opts.configDir.startsWith(join(REPO_ROOT, 'artifacts', 'tmp'))).toBe(true)
          expect(opts.configDir).toContain('disposable-config')
          expect(process.env['CLAUDE_CONFIG_DIR']).toBe(opts.configDir)
          expect(statSync(opts.configDir).mode & 0o777).toBe(0o700)
          expect(existsSync(join(opts.configDir, '.credentials.json'))).toBe(true)
          expect(existsSync(join(opts.configDir, 'settings.json'))).toBe(true)
          expect(existsSync(join(opts.configDir, 'unrelated-note.txt'))).toBe(false)
          // Simulate Claude mutating and deleting files inside its active CLAUDE_CONFIG_DIR.
          writeFileSync(join(opts.configDir, 'conductable-pending-sessions.json'), '{}', 'utf8')
          rmSync(join(opts.configDir, '.credentials.json'), { force: true })
          return {
            evaluation: {
              supported: true,
              outcome: 'correlated_resume',
              status: 'PASS',
              observedBehavior: 'guard test pass',
              deferredToolUseId: 'toolu_guard',
              resumedToolUseId: 'toolu_guard',
              correlated: true,
              fileWrittenBeforeResume: false,
              fileWrittenAfterResume: true,
            },
          }
        },
      })
      expect(evaluation.status).toBe('PASS')
      expect(existsSync(observedDisposableDir)).toBe(false)
      expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/sentinel/e05-prior-claude-dir')
      expect(readdirSync(sourceHome).toSorted()).toEqual(sourceBefore)
      expect(readFileSync(join(sourceHome, '.credentials.json'), 'utf8')).toBe(credPayload)

      // Error path MUST also clean up the disposable clone and restore CLAUDE_CONFIG_DIR.
      let failingDisposableDir = ''
      await expect(
        runE05ClaudeDeferStage({
          claudeSourceHome: sourceHome,
          workspace,
          model: 'claude-haiku-4-5-20251001',
          runner: async (opts) => {
            failingDisposableDir = opts.configDir
            throw new Error('simulated defer runner failure')
          },
        }),
      ).rejects.toThrow('simulated defer runner failure')
      expect(failingDisposableDir.length).toBeGreaterThan(0)
      expect(existsSync(failingDisposableDir)).toBe(false)
      expect(process.env['CLAUDE_CONFIG_DIR']).toBe('/sentinel/e05-prior-claude-dir')
      expect(readdirSync(sourceHome).toSorted()).toEqual(sourceBefore)
    } finally {
      if (savedClaudeHome === undefined) delete process.env['CONDUCTABLE_TEST_CLAUDE_HOME']
      else process.env['CONDUCTABLE_TEST_CLAUDE_HOME'] = savedClaudeHome
      if (savedCfgDir === undefined) delete process.env['CLAUDE_CONFIG_DIR']
      else process.env['CLAUDE_CONFIG_DIR'] = savedCfgDir
    }
  })

  it('records NOT_VERIFIED for both E05 and REC-01 with credentialsPresent=false and zero live launches under an empty environment', async () => {
    const evidenceRoot = makeTempDir('e05-empty-env')
    tempDirs.push(evidenceRoot)
    const res = await runLiveE05Recovery({ env: {}, evidenceRoot })
    expect(res.status).toBe('NOT_VERIFIED')
    expect(res.credentialsPresent).toBe(false)
    expect(res.e05Manifest.status).toBe('NOT_VERIFIED')
    expect(res.e05Manifest.credentialsPresent).toBe(false)
    expect(res.rec01Manifest?.status).toBe('NOT_VERIFIED')
    expect(res.rec01Manifest?.credentialsPresent).toBe(false)
    expect(res.releaseGateEligible).toBe(false)
  }, 30_000)

  it('runs live three-harness E05 restart recovery when isolated test homes are configured (otherwise NOT_VERIFIED and skipped)', async (ctx) => {
    const res = await runLiveE05Recovery()
    if (!res.credentialsPresent) {
      expect(res.status).toBe('NOT_VERIFIED')
      expect(res.e05Manifest.status).toBe('NOT_VERIFIED')
      expect(res.rec01Manifest?.status).toBe('NOT_VERIFIED')
      expect(res.releaseGateEligible).toBe(false)
      ctx.skip(res.e05Manifest.notes ?? 'Isolated test homes not configured')
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.e05Manifest.status).toBe('PASS')
    expect(res.e05Manifest.mode).toBe('real')
    expect(res.releaseGateEligible).toBe(true)
    expect(res.rec01Manifest?.status).toBe('NOT_VERIFIED')
    expect(res.rec01Manifest?.mode).toBe('real')
  }, 360_000)
})
