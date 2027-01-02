/**
 * Wave-2 live-tier E05 three-harness restart-recovery probe (`tests/probes/scenarios/`,
 * R08 / spec pp.32, 36; ADR-0008, ADR-0012).
 *
 * Deterministic unit tests verify `evaluateE05LiveOutcome` (including unchanged-generation,
 * unrelated-error-code, reconciled-ID, recipient-inbox, binding-epoch/grant, and missing-model
 * controls), `E05` release-gate eligibility, honest `REC-01` `NOT_VERIFIED` component reporting,
 * and fail-closed `NOT_VERIFIED` when credentials are absent.
 *
 * The live three-harness test runs real DSH (Boot 1 -> restart -> Boot 2 in an isolated disposable
 * `DSH_HOME`), real Codex App Server (same provider ID, restored thread, restart while native
 * approval is pending), and real Claude Code (two-process `PreToolUse` `defer`/resume from #157)
 * using strictly `CONDUCTABLE_TEST_DSH_HOME`, `CONDUCTABLE_TEST_CODEX_HOME`, and
 * `CONDUCTABLE_TEST_CLAUDE_HOME`, serially under the host lock (`pnpm test:probes`).
 */
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  evaluateE05LiveOutcome,
  EXPECTED_SPEC_P32_ORDER,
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
      stage5BeforeCoordRelease: 'running',
      automationBeforeStage6: 0,
      automationCallbackCount: 1,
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
    expect(passEval.rec01ComponentActual['productionCoordinationAutomationGated']).toBe(false)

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
    // Full R1 REC-01 stays honestly NOT_VERIFIED until production coordination/conductor gates wire in.
    expect(res.rec01Manifest?.status).toBe('NOT_VERIFIED')
    expect(res.rec01Manifest?.mode).toBe('real')
  }, 360_000)
})
