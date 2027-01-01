/**
 * Wave-2 live-tier E05 + REC-01 three-harness restart-recovery probe (`tests/probes/scenarios/`,
 * R08 / spec pp.32, 36; ADR-0008, ADR-0012).
 *
 * Deterministic unit tests verify `evaluateE05LiveOutcome`, `E05` release-gate eligibility,
 * `REC-01` sub-criterion manifest fields (`tools/ic-build/w2.mjs`), and fail-closed `NOT_VERIFIED`
 * when credentials are absent.
 *
 * The live three-harness test runs real DSH (Boot 1 -> restart -> Boot 2 in an isolated disposable
 * `DSH_HOME`), real Codex App Server (restart while native approval is pending), and real Claude
 * Code (two-process `PreToolUse` `defer`/resume from #157) using strictly `CONDUCTABLE_TEST_DSH_HOME`,
 * `CONDUCTABLE_TEST_CODEX_HOME`, and `CONDUCTABLE_TEST_CLAUDE_HOME` (never `~/.dsh`, `~/.codex`,
 * or `~/.claude`), serially under the host lock (`pnpm test:probes`).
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
      taskRecovered: true,
      decisionRecovered: true,
      recoveredStateBeforeReg: 'in-doubt',
      restoredOwnership: 'managed',
      pendingRequestsAfterRestart: 0,
      replayedSendState: 'in-doubt',
      replayedSendFlag: true,
      dshSendEffects: 1,
      dshGatedSideEffects: 0,
      staleApprovalRejected: true,
      staleApprovalErrorCode: 'CONFLICT',
      deliveryStateBeforeReconcile: 'IN_DOUBT',
      deliveryStateAfterReconcile: 'delivered',
      boot2DeliverCalls: 0,
      msgDeliverEffects: 1,
      reconciledIds: ['del-1'],
      stage5BeforeCoordRelease: 'running',
      automationBeforeStage6: 0,
      automationCallbackCount: 1,
      outboxBarrierVerified: true,
    },
    codex: {
      modelId: 'gpt-6.3-astra',
      outcome: 'expired_fail_safe',
      decisionStatusAfterRestart: 'expired',
      decisionApplyStateAfterRestart: 'not-applied',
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

describe('Wave-2 E05 + REC-01 live three-harness restart recovery (R08 / spec pp.32, 36)', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('evaluates E05 + REC-01 sub-criteria deterministically and fails closed on duplicates, order violations, or unsafe approvals', async () => {
    const passEval = evaluateE05LiveOutcome(makePassingObservation())
    expect(passEval.status).toBe('PASS')
    expect(passEval.failures).toEqual([])
    expect(passEval.rec01Actual['observedOrder']).toEqual([...EXPECTED_SPEC_P32_ORDER])
    expect(passEval.rec01Actual['generationFenced']).toBe(true)
    expect(passEval.rec01Actual['staleApprovalStatus']).toBe('rejected')
    expect(passEval.rec01Actual['gatedSideEffects']).toBe(0)
    expect(passEval.rec01Actual['outboxBarrierVerified']).toBe(true)
    expect(passEval.e05Actual['recoveredDomains']).toEqual({
      inbox: true,
      identity: true,
      tasks: true,
      decisions: true,
    })
    expect(passEval.e05Actual['duplicateSideEffects']).toBe(0)
    expect(passEval.e05Actual['noDuplicateSideEffects']).toBe(true)

    // Verify the emitted E05 manifest passes release-gate eligibility when mode='real' + real models.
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
      versions: { node: process.version, dsh: '0.4.1-alpha.1', codex: 'codex-cli 0.180.0', claude: '2.1.358' },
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

    // Duplicate delivery side effect -> FAIL
    const dupFail = evaluateE05LiveOutcome(
      makePassingObservation({
        dsh: { ...makePassingObservation().dsh, boot2DeliverCalls: 1 },
      }),
    )
    expect(dupFail.status).toBe('FAIL')
    expect(dupFail.e05Actual['duplicateSideEffects']).toBe(1)

    // Wrong recovery stage order -> FAIL
    const orderFail = evaluateE05LiveOutcome(
      makePassingObservation({
        dsh: { ...makePassingObservation().dsh, strictOrder: false },
      }),
    )
    expect(orderFail.status).toBe('FAIL')

    // Codex unsafe side effect after restart -> FAIL
    const codexFail = evaluateE05LiveOutcome(
      makePassingObservation({
        codex: { ...makePassingObservation().codex, sideEffectsAfterRestart: 1, outcome: 'failed' },
      }),
    )
    expect(codexFail.status).toBe('FAIL')

    // Claude premature execution before resume -> FAIL
    const claudeFail = evaluateE05LiveOutcome(
      makePassingObservation({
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
      }),
    )
    expect(claudeFail.status).toBe('FAIL')
  })

  it('records NOT_VERIFIED with credentialsPresent=false and zero live launches under an empty environment', async () => {
    const evidenceRoot = makeTempDir('e05-empty-env')
    tempDirs.push(evidenceRoot)
    const res = await runLiveE05Recovery({ env: {}, evidenceRoot })
    expect(res.status).toBe('NOT_VERIFIED')
    expect(res.credentialsPresent).toBe(false)
    expect(res.e05Manifest.status).toBe('NOT_VERIFIED')
    expect(res.e05Manifest.credentialsPresent).toBe(false)
    expect(res.releaseGateEligible).toBe(false)
  }, 30_000)

  it('runs live three-harness E05 + REC-01 restart recovery when isolated test homes are configured (otherwise NOT_VERIFIED)', async () => {
    const res = await runLiveE05Recovery()
    if (!res.credentialsPresent) {
      expect(res.status).toBe('NOT_VERIFIED')
      expect(res.e05Manifest.status).toBe('NOT_VERIFIED')
      expect(res.releaseGateEligible).toBe(false)
      return
    }
    expect(res.status).toBe('PASS')
    expect(res.e05Manifest.status).toBe('PASS')
    expect(res.e05Manifest.mode).toBe('real')
    expect(res.releaseGateEligible).toBe(true)
    expect(res.rec01Manifest?.status).toBe('PASS')
    expect(res.rec01Manifest?.mode).toBe('real')
  }, 360_000)
})
