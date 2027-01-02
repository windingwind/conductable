/**
 * Live three-harness Wave-2 E05 + REC-01 restart-recovery orchestrator (`tests/probes/scenarios/`,
 * R08 / spec pp.32, 36; ADR-0008, ADR-0012).
 *
 * Uses strictly designated isolated test homes (`CONDUCTABLE_TEST_DSH_HOME`,
 * `CONDUCTABLE_TEST_CODEX_HOME`, `CONDUCTABLE_TEST_CLAUDE_HOME`; never `~/.dsh`, `~/.codex`,
 * or `~/.claude`). Missing credentials or an unreported live model ID always emit `NOT_VERIFIED`.
 * Full R1 `REC-01` remains `NOT_VERIFIED` until `@conductable/coordination` and
 * `@conductable/conductor` wire production Stage 5/6 startup gates across Boot 2.
 */
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import {
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'
import { runLiveDeferResumeProbe, type DeferResumeEvaluation } from '../claude/defer-resume.js'
import { PINNED_CODEX_VERSION } from '../codex/l3-codex-harness.js'
import { checkRingPreflight, type RingPreflightReport } from '../ring/ring-preflight.js'
import {
  assertNotOwnerHarnessHome,
  writeProbeEvidence,
  type EvidenceStatus,
  type ModelIdentity,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../support/index.js'
import { runRealCodexApprovalRestart } from './e05-codex-restart.js'
import {
  evaluateE05LiveOutcome,
  EXPECTED_SPEC_P32_ORDER,
  type DshHostRecoveryResult,
} from './e05-evaluator.js'
import { evaluateReleaseGateEligibility } from './release-gate.js'

export { evaluateE05LiveOutcome, EXPECTED_SPEC_P32_ORDER } from './e05-evaluator.js'
export type {
  ClaudeApprovalRestartResult,
  CodexApprovalRestartResult,
  DshHostRecoveryResult,
  E05EvaluationResult,
  E05LiveObservation,
} from './e05-evaluator.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const HOST_DRIVER_PATH = resolve(import.meta.dirname, 'e05-host-recovery-driver.mjs')
const E05_PROBE_COMMAND =
  'corepack pnpm@11.28.5 run test:probes tests/probes/scenarios/e05-live-recovery.probe.test.ts'

async function waitForTraceEvent(
  tracePath: string,
  targetEvent: string,
  timeoutMs = 120_000,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(tracePath)) {
      const lines = readFileSync(tracePath, 'utf8')
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
      const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>)
      if (
        events.some(
          (e) =>
            e['event'] === targetEvent ||
            e['event'] === 'probe/error' ||
            e['event'] === 'probe/not-verified',
        )
      ) {
        return events
      }
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${targetEvent} in ${tracePath}`)
}

async function runRealDshHostRestart(
  dshCredSourceHome: string,
  dshVersion: string,
): Promise<
  | { readonly ok: true; readonly result: DshHostRecoveryResult; readonly trace: Array<Record<string, unknown>> }
  | { readonly ok: false; readonly notVerifiedReason: string; readonly trace: Array<Record<string, unknown>> }
> {
  const host: IsolatedDshHost = await createIsolatedDshHost({ prefix: 'e05-live-dsh', profile: 'web' })
  assertNotOwnerHarnessHome(host.homeDir, 'dsh')
  const credsSrc = join(dshCredSourceHome, '.credentials.yaml')
  const credsDest = join(host.homeDir, '.credentials.yaml')
  copyFileSync(credsSrc, credsDest)
  chmodSync(credsDest, 0o600)

  const patchPath = join(host.homeDir, 'e05-live-patch.yml')
  writeFileSync(
    patchPath,
    ['- insert:', '    - id: conductable-e05-live-driver', `      name: ${JSON.stringify(HOST_DRIVER_PATH)}`, ''].join(
      '\n',
    ),
    'utf8',
  )
  const dbDir = join(host.homeDir, 'e05-sqlite')
  const statePath = join(host.homeDir, 'e05-state.json')
  const trace1Path = join(host.homeDir, 'e05-boot1.jsonl')
  const trace2Path = join(host.homeDir, 'e05-boot2.jsonl')

  const baseEnv: Record<string, string> = {
    CONDUCTABLE_E05_STATE: statePath,
    CONDUCTABLE_E05_DB_DIR: dbDir,
    CONDUCTABLE_E05_DSH_VERSION: dshVersion,
    CONDUCTABLE_API_SESSION_MODULE: resolve(REPO_ROOT, 'packages/api-v1/lib/session/index.js'),
    CONDUCTABLE_SESSION_MODULE: resolve(REPO_ROOT, 'packages/session/lib/index.js'),
    CONDUCTABLE_ORG_MODULE: resolve(REPO_ROOT, 'packages/organization/lib/index.js'),
    CONDUCTABLE_MSG_MODULE: resolve(REPO_ROOT, 'packages/messaging/lib/index.js'),
    CONDUCTABLE_COORD_MODULE: resolve(REPO_ROOT, 'packages/coordination/lib/index.js'),
    CONDUCTABLE_CONDUCTOR_MODULE: resolve(REPO_ROOT, 'packages/conductor/lib/index.js'),
    CONDUCTABLE_PROVIDER_DSH_MODULE: resolve(REPO_ROOT, 'packages/provider-dsh/lib/index.js'),
  }

  try {
    const boot1 = await host.boot({
      patches: [patchPath],
      timeoutMs: 60_000,
      extraEnv: { ...baseEnv, CONDUCTABLE_E05_PHASE: 'boot1', CONDUCTABLE_E05_TRACE: trace1Path },
    })
    let boot1Events: Array<Record<string, unknown>>
    try {
      boot1Events = await waitForTraceEvent(trace1Path, 'e05/boot1-ready', 120_000)
    } finally {
      await boot1.shutdown()
    }
    const nv1 = boot1Events.find((e) => e['event'] === 'probe/not-verified')
    if (nv1) {
      return { ok: false, notVerifiedReason: String(nv1['reason'] ?? 'DSH account unavailable'), trace: boot1Events }
    }
    const err1 = boot1Events.find((e) => e['event'] === 'probe/error')
    if (err1) throw new Error(`E05 DSH boot1 failed: ${String(err1['message'] ?? 'unknown')}`)

    const boot2 = await host.boot({
      patches: [patchPath],
      timeoutMs: 60_000,
      extraEnv: { ...baseEnv, CONDUCTABLE_E05_PHASE: 'boot2', CONDUCTABLE_E05_TRACE: trace2Path },
    })
    let boot2Events: Array<Record<string, unknown>>
    try {
      boot2Events = await waitForTraceEvent(trace2Path, 'probe/done', 60_000)
    } finally {
      await boot2.shutdown()
    }
    const err2 = boot2Events.find((e) => e['event'] === 'probe/error')
    if (err2) throw new Error(`E05 DSH boot2 failed: ${String(err2['message'] ?? 'unknown')}`)
    const summary = boot2Events.find((e) => e['event'] === 'e05/boot2-summary')
    if (!summary) throw new Error('E05 DSH boot2 completed without emitting e05/boot2-summary')
    return {
      ok: true,
      result: summary as unknown as DshHostRecoveryResult,
      trace: [...boot1Events, ...boot2Events],
    }
  } finally {
    rmSync(credsDest, { force: true })
    await host.cleanup()
  }
}

/** Runner callback invoked by `runE05ClaudeDeferStage` with the disposable Claude config dir. */
export type E05ClaudeDeferRunner = (options: {
  readonly configDir: string
  readonly workspace: string
  readonly model: string
  readonly expectedContent: string
}) => Promise<{ readonly evaluation: DeferResumeEvaluation }>

/**
 * Runs the E05 Claude `PreToolUse` defer/resume stage using a disposable mode-0700 clone of
 * `claudeSourceHome` under `artifacts/tmp` (never pointing `CLAUDE_CONFIG_DIR` at the test home
 * itself, never writing back to `claudeSourceHome`, and deleting the clone in `finally`).
 */
export async function runE05ClaudeDeferStage(options: {
  readonly claudeSourceHome: string
  readonly workspace: string
  readonly model: string
  readonly expectedContent?: string
  readonly runner?: E05ClaudeDeferRunner
}): Promise<DeferResumeEvaluation> {
  const disposable = cloneClaudeAuthToDisposableConfigDir(options.claudeSourceHome)
  let restoreEnv: (() => void) | null = null
  try {
    assertNotDesignatedClaudeTestHome(disposable.configDir)
    restoreEnv = applyIsolatedClaudeProcessEnv(disposable.configDir)
    const runProbe = options.runner ?? runLiveDeferResumeProbe
    const res = await runProbe({
      configDir: disposable.configDir,
      workspace: options.workspace,
      model: options.model,
      expectedContent: options.expectedContent ?? 'E05_CLAUDE_DEFER_RESUMED_OK',
    })
    return res.evaluation
  } finally {
    try {
      restoreEnv?.()
    } finally {
      disposable.dispose()
    }
  }
}

/** Options for `runLiveE05Recovery`. */
export interface RunLiveE05Options {
  readonly env?: NodeJS.ProcessEnv
  readonly evidenceRoot?: string
  readonly command?: string
}

/** Result returned by `runLiveE05Recovery`. */
export interface RunLiveE05Result {
  readonly status: EvidenceStatus
  readonly credentialsPresent: boolean
  readonly e05Manifest: ProbeEvidenceManifest
  readonly e05Dir: string
  readonly rec01Manifest?: ProbeEvidenceManifest
  readonly rec01Dir?: string
  readonly releaseGateEligible: boolean
}

/**
 * Executes the Wave-2 live three-harness E05 restart-recovery suite and records REC-01 Boot 2
 * component observations (`NOT_VERIFIED` until production coordination/conductor gates wire in).
 */
export async function runLiveE05Recovery(options: RunLiveE05Options = {}): Promise<RunLiveE05Result> {
  const env = options.env ?? process.env
  const command = options.command ?? E05_PROBE_COMMAND
  const evidenceRoot = options.evidenceRoot ?? join(REPO_ROOT, 'artifacts', 'evidence')
  const preflight: RingPreflightReport = await checkRingPreflight(env)

  if (!preflight.ready) {
    const missingNotes = `NOT_VERIFIED: ${preflight.missingReasons.join('; ')}`
    const e05Written = writeProbeEvidence({
      requirement: 'R08',
      testId: 'E05',
      status: 'NOT_VERIFIED',
      mode: 'real',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command,
      expected: { liveThreeHarnessRecovery: true, observedOrder: [...EXPECTED_SPEC_P32_ORDER], duplicateSideEffects: 0 },
      actual: {
        preflightReady: false,
        harnesses: preflight.harnesses.map((h) => ({ harness: h.harness, ready: h.ready, cliVersion: h.cliVersion })),
        missingReasons: preflight.missingReasons,
      },
      sideEffects: null,
      logs: [`[E05-live] preflight ${missingNotes}`],
      trace: [{ phase: 'preflight', ready: false, missingReasons: preflight.missingReasons }],
      notes: missingNotes,
      rootDir: evidenceRoot,
      caseSlug: 'e05-live-missing-credentials',
    })
    const rec01Written = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      status: 'NOT_VERIFIED',
      mode: 'real',
      credentialsPresent: false,
      versions: { dsh: preflight.versions['dsh'] ?? null, node: process.version },
      command,
      expected: { observedOrder: [...EXPECTED_SPEC_P32_ORDER], generationFenced: true, outboxBarrierVerified: true },
      actual: { preflightReady: false, missingReasons: preflight.missingReasons },
      sideEffects: null,
      logs: [`[REC-01-live] preflight ${missingNotes}`],
      trace: [{ phase: 'preflight', ready: false, missingReasons: preflight.missingReasons }],
      notes: missingNotes,
      rootDir: evidenceRoot,
      caseSlug: 'rec-01-live-missing-credentials',
    })
    return {
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      e05Manifest: e05Written.manifest,
      e05Dir: e05Written.dir,
      rec01Manifest: rec01Written.manifest,
      rec01Dir: rec01Written.dir,
      releaseGateEligible: evaluateReleaseGateEligibility(e05Written.manifest, { manifestDir: e05Written.dir }).eligible,
    }
  }

  const dshHome = preflight.harnesses.find((h) => h.harness === 'dsh')!.homeDir!
  const codexHome = preflight.harnesses.find((h) => h.harness === 'codex')!.homeDir!
  const claudeHome = preflight.harnesses.find((h) => h.harness === 'claude')!.homeDir!
  const dshVersion = preflight.versions['dsh'] ?? getDshVersion()

  const dshRun = await runRealDshHostRestart(dshHome, dshVersion)
  if (!dshRun.ok) {
    const unavailNotes = `NOT_VERIFIED: ${dshRun.notVerifiedReason}`
    const e05Written = writeProbeEvidence({
      requirement: 'R08',
      testId: 'E05',
      status: 'NOT_VERIFIED',
      mode: 'real',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command,
      expected: { liveThreeHarnessRecovery: true },
      actual: { dshAccountUnavailable: true, reason: dshRun.notVerifiedReason },
      sideEffects: null,
      logs: [`[E05-live] DSH account unavailable: ${dshRun.notVerifiedReason}`],
      trace: dshRun.trace,
      notes: unavailNotes,
      rootDir: evidenceRoot,
      caseSlug: 'e05-live-dsh-unavailable',
    })
    const rec01Written = writeProbeEvidence({
      requirement: 'R08',
      testId: 'REC-01',
      status: 'NOT_VERIFIED',
      mode: 'real',
      credentialsPresent: false,
      versions: { dsh: dshVersion, node: process.version },
      command,
      expected: { observedOrder: [...EXPECTED_SPEC_P32_ORDER], generationFenced: true, outboxBarrierVerified: true },
      actual: { dshAccountUnavailable: true, reason: dshRun.notVerifiedReason },
      sideEffects: null,
      logs: [`[REC-01-live] DSH account unavailable: ${dshRun.notVerifiedReason}`],
      trace: dshRun.trace,
      notes: unavailNotes,
      rootDir: evidenceRoot,
      caseSlug: 'rec-01-live-dsh-unavailable',
    })
    return {
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      e05Manifest: e05Written.manifest,
      e05Dir: e05Written.dir,
      rec01Manifest: rec01Written.manifest,
      rec01Dir: rec01Written.dir,
      releaseGateEligible: evaluateReleaseGateEligibility(e05Written.manifest, { manifestDir: e05Written.dir }).eligible,
    }
  }

  const codexVersion = preflight.versions['codex'] ?? PINNED_CODEX_VERSION
  const codexRun = await runRealCodexApprovalRestart(codexHome, codexVersion)

  const claudeWorkDir = mkdtempSync(join(REPO_ROOT, 'artifacts', 'tmp', 'e05-claude-defer-'))
  let claudeEval: DeferResumeEvaluation
  const claudeModelId = 'claude-haiku-4-5-20251001'
  try {
    claudeEval = await runE05ClaudeDeferStage({
      claudeSourceHome: claudeHome,
      workspace: claudeWorkDir,
      model: claudeModelId,
    })
  } finally {
    rmSync(claudeWorkDir, { recursive: true, force: true })
  }

  const evaluated = evaluateE05LiveOutcome({
    dsh: dshRun.result,
    codex: codexRun.result,
    claude: { modelId: claudeModelId, evaluation: claudeEval },
  })

  const models: ModelIdentity[] = [
    ...(dshRun.result.modelId ? [{ provider: 'dsh' as const, modelId: dshRun.result.modelId, kind: 'real' as const }] : []),
    ...(codexRun.result.modelId ? [{ provider: 'codex' as const, modelId: codexRun.result.modelId, kind: 'real' as const }] : []),
    { provider: 'claude', modelId: claudeModelId, kind: 'real' },
  ]
  const combinedTrace: Array<Record<string, unknown>> = [
    ...dshRun.trace,
    ...codexRun.trace,
    { phase: 'claude-defer-resume', ...claudeEval },
  ]
  const logs = [
    `[E05-live] DSH Boot 1 -> Boot 2 order=${dshRun.result.observedOrder.join('->')} strict=${String(dshRun.result.strictOrder)} dupes=${String(evaluated.e05Actual['duplicateSideEffects'])}`,
    `[E05-live] Codex restart outcome=${codexRun.result.outcome} restored=${String(codexRun.result.sessionRestoredAfterRestart)} decisionStatus=${codexRun.result.decisionStatusAfterRestart} sideEffects=${String(codexRun.result.sideEffectsAfterRestart)}`,
    `[E05-live] Claude defer/resume outcome=${claudeEval.outcome} correlated=${String(claudeEval.correlated)} fileBefore=${String(claudeEval.fileWrittenBeforeResume)} fileAfter=${String(claudeEval.fileWrittenAfterResume)}`,
  ]
  const e05Notes =
    evaluated.status === 'PASS'
      ? 'Live three-harness E05 restart recovery passed on real DSH, Codex, and Claude models in isolated test homes (live model turns and native approvals; unsettled-send and external-accept crash points simulated via driver wrappers).'
      : evaluated.missingModels.length > 0
        ? `NOT_VERIFIED: missing reported live model ID(s) for ${evaluated.missingModels.join(', ')}`
        : `E05 live status=${evaluated.status}: ${evaluated.failures.join('; ')}`

  const e05Written: WrittenProbeEvidence = writeProbeEvidence({
    requirement: 'R08',
    testId: 'E05',
    status: evaluated.status,
    mode: 'real',
    credentialsPresent: true,
    models,
    versions: { ...preflight.versions, node: process.version },
    command,
    expected: {
      observedOrder: [...EXPECTED_SPEC_P32_ORDER],
      recoveredDomains: { inbox: true, identity: true, tasks: true, decisions: true },
      duplicateSideEffects: 0,
      dshPendingApprovalOutcome: 'expired_fail_safe',
      codexPendingApprovalOutcome: 'expired_fail_safe',
      claudePendingApprovalOutcome: ['correlated_resume', 'expired_fail_safe'],
    },
    actual: evaluated.e05Actual,
    sideEffects: {
      dshSendEffects: dshRun.result.dshSendEffects,
      dshGatedSideEffects: dshRun.result.dshGatedSideEffects,
      msgDeliverEffects: dshRun.result.msgDeliverEffects,
      boot2DeliverCalls: dshRun.result.boot2DeliverCalls,
      codexSideEffectsAfterRestart: codexRun.result.sideEffectsAfterRestart,
      claudeFileWrittenBeforeResume: claudeEval.fileWrittenBeforeResume,
    },
    logs,
    trace: combinedTrace,
    notes: e05Notes,
    rootDir: evidenceRoot,
    caseSlug: 'e05-live-three-harness',
  })

  // Derive REC-01 status strictly from real Boot 2 production gate observations
  // (@conductable/session, @conductable/organization, @conductable/messaging,
  // @conductable/coordination, and @conductable/conductor with zero test-registered Stage 5/6 owners).
  const recChecks = evaluated.rec01ComponentActual
  const recFailedChecks: string[] = []
  if (recChecks['strictOrder'] !== true) recFailedChecks.push('spec p.32 order')
  if (recChecks['generationFenced'] !== true) recFailedChecks.push('generation fencing')
  if (recChecks['staleApprovalRejected'] !== true) recFailedChecks.push('stale-approval rejection')
  if (recChecks['outboxBarrierVerified'] !== true) recFailedChecks.push('Stage 5 outbox barrier')
  if (recChecks['gatedSideEffects'] !== 0) recFailedChecks.push('zero gated side effects')
  if (recChecks['productionCoordinationAutomationGated'] !== true) {
    recFailedChecks.push('production Stage 5/6 gating')
  }
  if (recChecks['zeroTestRegisteredGateOwners'] !== true) {
    recFailedChecks.push('zero test-registered gate owners')
  }
  const hasRealDshModel =
    typeof dshRun.result.modelId === 'string' && dshRun.result.modelId.trim().length > 0
  const rec01Status: EvidenceStatus =
    recFailedChecks.length > 0 ? 'FAIL' : hasRealDshModel ? 'PASS' : 'NOT_VERIFIED'
  const rec01Notes =
    rec01Status === 'PASS'
      ? 'Real DSH host Boot 1 -> restart -> Boot 2 REC-01 passed with production @conductable/session, @conductable/organization, @conductable/messaging, @conductable/coordination, and @conductable/conductor driving all 6 spec p.32 stages on conductableRecoveryGateV1 (zero test-registered Stage 5/6 owners).'
      : recFailedChecks.length > 0
        ? `Real DSH host Boot 1 -> Boot 2 REC-01 failures (${recFailedChecks.join(', ')}).`
        : 'Real DSH model ID missing from Boot 2 summary; REC-01 stays NOT_VERIFIED.'

  const rec01Written: WrittenProbeEvidence = writeProbeEvidence({
    requirement: 'R08',
    testId: 'REC-01',
    status: rec01Status,
    mode: 'real',
    credentialsPresent: true,
    models: dshRun.result.modelId ? [{ provider: 'dsh', modelId: dshRun.result.modelId, kind: 'real' }] : [],
    versions: { dsh: dshVersion, node: process.version },
    command,
    expected: {
      observedOrder: [...EXPECTED_SPEC_P32_ORDER],
      generationFenced: true,
      staleApprovalStatus: 'rejected',
      gatedSideEffects: 0,
      outboxBarrierVerified: true,
      productionCoordinationAutomationGated: true,
      zeroTestRegisteredGateOwners: true,
    },
    actual: evaluated.rec01ComponentActual,
    sideEffects: {
      dshSendEffects: dshRun.result.dshSendEffects,
      gatedSideEffects: dshRun.result.dshGatedSideEffects,
      boot2DeliverCalls: dshRun.result.boot2DeliverCalls,
    },
    logs,
    trace: dshRun.trace,
    notes: rec01Notes,
    rootDir: evidenceRoot,
    caseSlug: 'rec-01-live-boot2',
  })

  return {
    status: evaluated.status,
    credentialsPresent: true,
    e05Manifest: e05Written.manifest,
    e05Dir: e05Written.dir,
    rec01Manifest: rec01Written.manifest,
    rec01Dir: rec01Written.dir,
    releaseGateEligible: evaluateReleaseGateEligibility(e05Written.manifest, { manifestDir: e05Written.dir }).eligible,
  }
}
