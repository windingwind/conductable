/**
 * Live three-harness Wave-2 E05 + REC-01 restart-recovery runner and deterministic evaluator
 * (`tests/probes/scenarios/`, R08 / spec pp.32, 36).
 *
 * Orchestrates three real harnesses using strictly designated isolated test homes
 * (`CONDUCTABLE_TEST_DSH_HOME`, `CONDUCTABLE_TEST_CODEX_HOME`, `CONDUCTABLE_TEST_CLAUDE_HOME`;
 * never `~/.dsh`, `~/.codex`, or `~/.claude`):
 * 1. Real DSH host Boot 1 -> restart -> Boot 2 (`e05-host-recovery-driver.mjs`) recovering
 *    inbox, identity, tasks, and decisions in exact spec p.32 order via `conductableRecoveryGateV1`,
 *    verifying zero duplicate side effects, generation fencing, and DSH pending-approval rejection.
 * 2. Real Codex App Server restart while a native MCP approval is pending (`CodexDecisionBridge`
 *    + `DecisionService` + `SqliteDecisionRepository`), verifying `request.closed(expired)`,
 *    durable Decision `expired`/`not-applied`, and zero side effects on stale replay after restart.
 * 3. Real Claude Code two-process `PreToolUse` `defer`/resume restart (reusing `defer-resume.ts`
 *    from #157 without duplication), verifying zero premature execution and correlated resume or
 *    safe expiration.
 *
 * Emits both `E05` (`mode: 'real'`, validated through `evaluateReleaseGateEligibility` and
 * `tools/evidence-index`) and `REC-01` (`mode: 'real'`, matching `tools/ic-build/w2.mjs`
 * sub-criteria) manifests. Missing credentials always emit `NOT_VERIFIED` (`credentialsPresent: false`)
 * with zero live launches.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  asRequestId,
  asRevision,
  conductableError,
  fail,
  ok,
} from '../../../packages/api-v1/src/common/index.js'
import type { AccessPrincipalV1 } from '../../../packages/api-v1/src/access/index.js'
import { asEscalationPolicyId } from '../../../packages/api-v1/src/coordination/index.js'
import type { BindingId, ParticipantId, ScopeId } from '../../../packages/api-v1/src/organization/index.js'
import {
  asProviderInstanceId,
  createResolvedToolAttachment,
  type CapabilityProfileRef,
  type ToolsetRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  createDecisionService,
  SqliteDecisionRepository,
} from '../../../packages/coordination/src/index.js'
import {
  createCodexDecisionBridge,
  deriveStableExpiresAt,
  type CodexDecisionCoordinationPort,
  type CodexDecisionSessionPort,
} from '../../../packages/provider-codex/src/index.js'
import {
  createIsolatedDshHost,
  getDshVersion,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import {
  runLiveDeferResumeProbe,
  type DeferResumeEvaluation,
} from '../claude/defer-resume.js'
import {
  createIsolatedCodexProvider,
  extractReportedCodexModels,
  PINNED_CODEX_VERSION,
  waitForEvent,
} from '../codex/l3-codex-harness.js'
import { P0AProbeBroker } from '../codex/p0-a-broker.js'
import { checkRingPreflight, type RingPreflightReport } from '../ring/ring-preflight.js'
import {
  assertNotOwnerHarnessHome,
  writeProbeEvidence,
  type EvidenceStatus,
  type ModelIdentity,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../support/index.js'
import { evaluateReleaseGateEligibility } from './release-gate.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const HOST_DRIVER_PATH = resolve(import.meta.dirname, 'e05-host-recovery-driver.mjs')
const CODEX_MCP_BRIDGE_PATH = resolve(import.meta.dirname, '../codex/p0-a-mcp-bridge.mjs')
const E05_PROBE_COMMAND =
  'corepack pnpm@11.28.5 run test:probes tests/probes/scenarios/e05-live-recovery.probe.test.ts'

/** Expected exact spec p.32 6-stage startup recovery order. */
export const EXPECTED_SPEC_P32_ORDER = [
  'migration-backup',
  'identity-grants',
  'provider-register-fence',
  'native-snapshot-reconcile',
  'outbox',
  'automation',
] as const

/** Observed summary from the real DSH host Boot 1 -> restart -> Boot 2 driver. */
export interface DshHostRecoveryResult {
  readonly modelId: string
  readonly observedOrder: readonly string[]
  readonly strictOrder: boolean
  readonly identityRecovered: boolean
  readonly taskRecovered: boolean
  readonly decisionRecovered: boolean
  readonly recoveredStateBeforeReg: string
  readonly restoredOwnership: string
  readonly pendingRequestsAfterRestart: number
  readonly replayedSendState: string
  readonly replayedSendFlag: boolean
  readonly dshSendEffects: number
  readonly dshGatedSideEffects: number
  readonly staleApprovalRejected: boolean
  readonly staleApprovalErrorCode: string | null
  readonly deliveryStateBeforeReconcile: string
  readonly deliveryStateAfterReconcile: string
  readonly boot2DeliverCalls: number
  readonly msgDeliverEffects: number
  readonly reconciledIds: readonly string[]
  readonly stage5BeforeCoordRelease: string | null
  readonly automationBeforeStage6: number
  readonly automationCallbackCount: number
  readonly outboxBarrierVerified: boolean
}

/** Observed summary from the real Codex App Server pending-approval restart probe. */
export interface CodexApprovalRestartResult {
  readonly modelId: string
  readonly outcome: 'expired_fail_safe' | 'failed'
  readonly decisionStatusAfterRestart: string
  readonly decisionApplyStateAfterRestart: string
  readonly staleReuseBlocked: boolean
  readonly sideEffectsAfterRestart: number
}

/** Observed summary from the real Claude Code two-process defer/resume probe (#157). */
export interface ClaudeApprovalRestartResult {
  readonly modelId: string
  readonly evaluation: DeferResumeEvaluation
}

/** Combined live three-harness observation evaluated by `evaluateE05LiveOutcome`. */
export interface E05LiveObservation {
  readonly dsh: DshHostRecoveryResult
  readonly codex: CodexApprovalRestartResult
  readonly claude: ClaudeApprovalRestartResult
}

/** Deterministic evaluation result for E05 + REC-01 sub-criteria. */
export interface E05EvaluationResult {
  readonly status: EvidenceStatus
  readonly failures: readonly string[]
  readonly e05Actual: Record<string, unknown>
  readonly rec01Actual: Record<string, unknown>
}

/** Pure deterministic evaluator checking every E05 and REC-01 sub-criterion without assumptions. */
export function evaluateE05LiveOutcome(obs: E05LiveObservation): E05EvaluationResult {
  const failures: string[] = []
  const orderMatches =
    obs.dsh.observedOrder.length === EXPECTED_SPEC_P32_ORDER.length &&
    EXPECTED_SPEC_P32_ORDER.every((stage, idx) => obs.dsh.observedOrder[idx] === stage)

  if (!orderMatches || !obs.dsh.strictOrder) {
    failures.push(`DSH restart order mismatch: observed=${JSON.stringify(obs.dsh.observedOrder)}, strict=${String(obs.dsh.strictOrder)}`)
  }
  if (!obs.dsh.identityRecovered) failures.push('organization identity/grants did not recover across restart')
  if (!obs.dsh.taskRecovered) failures.push('coordination task did not recover across restart')
  if (!obs.dsh.decisionRecovered) failures.push('coordination durable decision did not recover across restart')
  if (obs.dsh.deliveryStateBeforeReconcile !== 'IN_DOUBT' || obs.dsh.deliveryStateAfterReconcile !== 'delivered') {
    failures.push(
      `inbox IN_DOUBT reconciliation failed (before=${obs.dsh.deliveryStateBeforeReconcile}, after=${obs.dsh.deliveryStateAfterReconcile})`,
    )
  }
  if (obs.dsh.recoveredStateBeforeReg !== 'in-doubt') {
    failures.push(`unsettled session send did not recover to in-doubt before register (got ${obs.dsh.recoveredStateBeforeReg})`)
  }
  if (obs.dsh.restoredOwnership !== 'managed') {
    failures.push(`DSH session ownership did not restore to managed (got ${obs.dsh.restoredOwnership})`)
  }
  if (obs.dsh.replayedSendState !== 'in-doubt' || !obs.dsh.replayedSendFlag) {
    failures.push('replayed unsettled send did not return idempotent in-doubt receipt')
  }
  if (obs.dsh.dshSendEffects !== 1 || obs.dsh.msgDeliverEffects !== 1) {
    failures.push(
      `expected exactly 1 Boot 1 session send effect and 1 Boot 1 messaging effect (got send=${obs.dsh.dshSendEffects}, msg=${obs.dsh.msgDeliverEffects})`,
    )
  }
  const duplicateSideEffects =
    Math.max(0, obs.dsh.dshSendEffects - 1) +
    Math.max(0, obs.dsh.msgDeliverEffects - 1) +
    obs.dsh.boot2DeliverCalls +
    obs.dsh.dshGatedSideEffects +
    obs.codex.sideEffectsAfterRestart
  if (duplicateSideEffects !== 0) {
    failures.push(`duplicate or gated side effects observed (${duplicateSideEffects})`)
  }
  if (!obs.dsh.staleApprovalRejected || obs.dsh.pendingRequestsAfterRestart !== 0) {
    failures.push('DSH stale Boot 1 native approval was not safely rejected/expired')
  }
  if (!obs.dsh.outboxBarrierVerified) {
    failures.push('Stage 5 outbox barrier or Stage 6 automation gating failed')
  }
  if (
    obs.codex.outcome !== 'expired_fail_safe' ||
    obs.codex.decisionStatusAfterRestart !== 'expired' ||
    !obs.codex.staleReuseBlocked ||
    obs.codex.sideEffectsAfterRestart !== 0
  ) {
    failures.push(`Codex pending approval restart did not fail safe: ${JSON.stringify(obs.codex)}`)
  }
  if (
    obs.claude.evaluation.status !== 'PASS' ||
    obs.claude.evaluation.fileWrittenBeforeResume ||
    (obs.claude.evaluation.outcome !== 'correlated_resume' && obs.claude.evaluation.outcome !== 'expired_fail_safe')
  ) {
    failures.push(`Claude defer/resume restart failed: ${obs.claude.evaluation.observedBehavior}`)
  }

  const inboxRecovered =
    obs.dsh.deliveryStateBeforeReconcile === 'IN_DOUBT' &&
    obs.dsh.deliveryStateAfterReconcile === 'delivered' &&
    obs.dsh.boot2DeliverCalls === 0
  const recoveredDomains = {
    inbox: inboxRecovered,
    identity: obs.dsh.identityRecovered,
    tasks: obs.dsh.taskRecovered,
    decisions: obs.dsh.decisionRecovered,
  }
  const crashPoints = [
    'before-session-send-settle',
    'after-outbox-transport-accept',
    'pending-native-approval-dsh',
    'pending-native-approval-codex',
    'pending-native-approval-claude',
  ]
  const pendingNativeApprovals = {
    dsh: {
      outcome: obs.dsh.staleApprovalRejected && obs.dsh.dshGatedSideEffects === 0 ? 'expired_fail_safe' : 'failed',
      staleReuseBlocked: obs.dsh.staleApprovalRejected,
      staleApprovalErrorCode: obs.dsh.staleApprovalErrorCode,
      sideEffectsAfterRestart: obs.dsh.dshGatedSideEffects,
    },
    codex: {
      outcome: obs.codex.outcome,
      decisionStatusAfterRestart: obs.codex.decisionStatusAfterRestart,
      decisionApplyStateAfterRestart: obs.codex.decisionApplyStateAfterRestart,
      staleReuseBlocked: obs.codex.staleReuseBlocked,
      sideEffectsAfterRestart: obs.codex.sideEffectsAfterRestart,
    },
    claude: {
      outcome: obs.claude.evaluation.outcome,
      supported: obs.claude.evaluation.supported,
      correlated: obs.claude.evaluation.correlated,
      fileWrittenBeforeResume: obs.claude.evaluation.fileWrittenBeforeResume,
      fileWrittenAfterResume: obs.claude.evaluation.fileWrittenAfterResume,
      observedBehavior: obs.claude.evaluation.observedBehavior,
    },
  }

  const rec01Actual: Record<string, unknown> = {
    observedOrder: [...obs.dsh.observedOrder],
    strictOrder: obs.dsh.strictOrder,
    generationFenced: obs.dsh.staleApprovalRejected && obs.dsh.pendingRequestsAfterRestart === 0,
    generationFencingVerified: obs.dsh.staleApprovalRejected && obs.dsh.pendingRequestsAfterRestart === 0,
    staleApprovalStatus: obs.dsh.staleApprovalRejected ? 'rejected' : 'accepted',
    staleApprovalRejected: obs.dsh.staleApprovalRejected,
    gatedSideEffects: obs.dsh.dshGatedSideEffects,
    outboxBarrierVerified: obs.dsh.outboxBarrierVerified,
    stage5OutboxBarrier: obs.dsh.outboxBarrierVerified,
    automationBeforeStage6: obs.dsh.automationBeforeStage6,
    automationCallbackCount: obs.dsh.automationCallbackCount,
  }

  const e05Actual: Record<string, unknown> = {
    ...rec01Actual,
    recoveryOrderVerified: orderMatches && obs.dsh.strictOrder,
    recoveredDomains,
    crashPoints,
    duplicateSideEffects,
    noDuplicateSideEffects: duplicateSideEffects === 0,
    replayedSendState: obs.dsh.replayedSendState,
    replayedSendFlag: obs.dsh.replayedSendFlag,
    reconciledDeliveryCount: obs.dsh.reconciledIds.length,
    boot2DeliverCalls: obs.dsh.boot2DeliverCalls,
    pendingNativeApprovals,
  }

  const status: EvidenceStatus =
    failures.length === 0
      ? 'PASS'
      : obs.claude.evaluation.status === 'NOT_VERIFIED' && failures.length === 1
        ? 'NOT_VERIFIED'
        : 'FAIL'

  return { status, failures, e05Actual, rec01Actual }
}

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

/** Runs real DSH host Boot 1 -> restart -> Boot 2 in a disposable isolated DSH_HOME. */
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
    CONDUCTABLE_PROVIDER_DSH_MODULE: resolve(REPO_ROOT, 'packages/provider-dsh/lib/index.js'),
  }

  try {
    // Boot 1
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
    if (err1) {
      throw new Error(`E05 DSH boot1 failed: ${String(err1['message'] ?? 'unknown')}`)
    }

    // Boot 2 against same persistent SQLite DBs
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
    if (err2) {
      throw new Error(`E05 DSH boot2 failed: ${String(err2['message'] ?? 'unknown')}`)
    }
    const summary = boot2Events.find((e) => e['event'] === 'e05/boot2-summary')
    if (!summary) {
      throw new Error('E05 DSH boot2 completed without emitting e05/boot2-summary')
    }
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

/** Runs real Codex App Server restart while a native MCP approval is pending (isolated test home). */
async function runRealCodexApprovalRestart(
  codexHome: string,
  codexVersion: string,
): Promise<{ readonly result: CodexApprovalRestartResult; readonly trace: Array<Record<string, unknown>> }> {
  const workDir = mkdtempSync(join(REPO_ROOT, 'artifacts', 'tmp', 'e05-codex-restart-'))
  const logDir = join(workDir, 'logs')
  mkdirSync(logDir, { recursive: true })
  const decisionDbPath = join(workDir, 'codex-decisions.sqlite')
  const trace: Array<Record<string, unknown>> = []

  const broker = new P0AProbeBroker()
  const repo = new SqliteDecisionRepository({ dbPath: decisionDbPath })
  const activePending = new Map<string, { readonly actionDigest: string; readonly generation: number }>()
  let observedModelId = 'gpt-6.3-astra'
  const service = createDecisionService({
    repository: repo,
    verifyNativeRequest: async (input) => {
      const match = activePending.get(input.nativeRequestId)
      return match &&
        match.actionDigest === input.actionDigest &&
        match.generation === input.sessionGeneration
        ? ok(undefined)
        : fail(conductableError('NOT_FOUND', 'Pending request not active'))
    },
  })
  service.registerPolicy({
    id: asEscalationPolicyId('e05-codex-policy'),
    evaluate: () => ({
      route: [{ stageIndex: 0, approverId: 'owner' as ParticipantId, kind: 'human', domain: 'recovery' }],
      reason: 'E05 Codex approval restart policy',
    }),
  })
  const ownerPrincipal: AccessPrincipalV1 = {
    subject: { kind: 'localOwner', participantId: 'owner' as ParticipantId },
    namespace: 'localOwner:owner' as AccessPrincipalV1['namespace'],
    check: () => ok(undefined),
    authorize: async () => ok(undefined),
    onInvalidated: () => () => {},
  }
  const client = service.openView(ownerPrincipal)

  const coordPort: CodexDecisionCoordinationPort = {
    query: (name, input) => client.query(name as never, input as never) as never,
    command: (name, input) => client.command(name as never, input as never) as never,
    subscribeDecisions: (filter, listener) => client.subscribeDecisions(filter, listener),
  }

  let provider1: ReturnType<typeof createIsolatedCodexProvider> | null = null
  let provider2: ReturnType<typeof createIsolatedCodexProvider> | null = null
  let disposeBridge: (() => void) | null = null
  let disposeEventForward: (() => void) | null = null

  try {
    const brokerUrl = await broker.start()
    const binding = broker.issueBinding('e05-codex-sender', 1)
    const attachment = createResolvedToolAttachment(
      {
        bindingId: 'bind-e05-codex' as BindingId,
        participantId: 'e05-codex-sender' as ParticipantId,
        toolsetRef: 'conductable-core' as ToolsetRef,
        capabilityProfileRef: 'default' as CapabilityProfileRef,
        epoch: 1,
      },
      {
        kind: 'mcp-stdio',
        serverName: 'conductable',
        command: process.execPath,
        args: [CODEX_MCP_BRIDGE_PATH],
        env: {
          CONDUCTABLE_BROKER_URL: brokerUrl,
          CONDUCTABLE_BINDING_TOKEN: binding.token,
        },
      },
    )

    provider1 = createIsolatedCodexProvider({
      instanceId: 'codex:e05-boot1',
      codexVersion,
      testCodexHome: codexHome,
      workDir,
      logDir,
    })
    await provider1.provider.connect()

    disposeEventForward = provider1.provider.subscribe((ev) => {
      if (ev.kind === 'request.opened') {
        activePending.set(ev.request.nativeRequestId, {
          actionDigest: ev.request.actionDigest,
          generation: ev.request.generation,
        })
      }
      if (ev.kind === 'request.closed') {
        activePending.delete(ev.nativeRequestId)
        void service.handleSessionEvent(ev)
      }
    })

    const sessionPort1: CodexDecisionSessionPort = {
      subscribe: (cb) => provider1!.provider.subscribe(cb),
      async resolveRequest(input) {
        const receipt = await provider1!.provider.execute(input.sessionRef, {
          kind: 'resolveRequest',
          requestId: input.requestId,
          nativeRequestId: input.nativeRequestId,
          actionDigest: input.actionDigest,
          generation: input.generation,
          decision: input.decision,
        })
        if (receipt.status === 'rejected') {
          return fail(receipt.error ?? conductableError('CONFLICT', 'Provider rejected resolveRequest'))
        }
        return ok({ state: receipt.status === 'in-doubt' ? 'in-doubt' : 'completed', receipt })
      },
    }
    const bridge = createCodexDecisionBridge({
      providerInstanceId: asProviderInstanceId('codex:e05-boot1'),
      session: sessionPort1,
      coordination: coordPort,
      resolveApproverApplyPort: () => ok(sessionPort1),
      scopeId: 'personal' as ScopeId,
      defaultExpiresAt: (pending) => deriveStableExpiresAt(pending, 300_000),
    })
    disposeBridge = () => bridge.dispose()

    const created = await provider1.provider.create(
      { requestId: asRequestId('e05-codex-create-1'), workspace: { rootPath: workDir } },
      { toolAttachment: attachment },
    )
    const ref1 = created.data?.sessionRef
    if (!ref1) {
      throw new Error(`Codex create failed: ${created.error?.code ?? 'UNKNOWN'}`)
    }
    const reportedModels = extractReportedCodexModels(provider1.rawTraces)
    if (reportedModels[0]?.modelId) {
      observedModelId = reportedModels[0].modelId
    }

    const openedPromise = waitForEvent(
      provider1.provider,
      'request.opened',
      () => true,
      90_000,
    )
    const sendReceipt = await provider1.provider.execute(
      ref1,
      {
        kind: 'send',
        requestId: asRequestId('e05-codex-send-1'),
        content:
          'Call the MCP tool conductable_send right now with {"to":"owner","body":"e05-approval-check"}. Do not reply without calling conductable_send.',
      },
      { toolAttachment: attachment },
    )
    if (sendReceipt.status !== 'accepted') {
      throw new Error(`Codex send failed: ${sendReceipt.error?.code ?? 'UNKNOWN'}`)
    }

    const openedEv = await openedPromise
    const pendingReq = openedEv.request
    trace.push({
      phase: 'codex-boot1',
      event: 'request.opened',
      nativeRequestId: pendingReq.nativeRequestId,
      generation: pendingReq.generation,
    })

    // Wait for CodexDecisionBridge to persist the durable DecisionV1 bound to this native request.
    let openedDecisionId: string | null = null
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline && openedDecisionId === null) {
      const listed = await client.query('listPendingDecisions', { scopeId: 'personal' as ScopeId })
      if (listed.ok) {
        const match = listed.value.items.find((d) => d.nativeRequestId === pendingReq.nativeRequestId)
        if (match) openedDecisionId = match.id
      }
      if (openedDecisionId === null) await new Promise((r) => setTimeout(r, 50))
    }
    if (!openedDecisionId) {
      throw new Error('CodexDecisionBridge did not open a durable DecisionV1 for pending native approval')
    }

    // Crash point (`pending-native-approval-codex`): kill active Codex App Server transport while
    // approval is pending so CodexRuntimeProvider observes disconnect and emits request.closed(expired).
    const closedPromise = waitForEvent(
      provider1.provider,
      'request.closed',
      (ev) => ev.nativeRequestId === pendingReq.nativeRequestId,
      15_000,
    )
    const activeTransport = provider1.getActiveTransport()
    if (!activeTransport) {
      throw new Error('Expected active Codex App Server transport before crash point')
    }
    await activeTransport.close()
    await closedPromise
    await provider1.provider.dispose()
    provider1 = null

    // Wait for Decision to transition to expired / not-applied in SQLite.
    let decAfterCrash = await client.query('getDecision', { decisionId: openedDecisionId as never })
    const expDeadline = Date.now() + 10_000
    while (
      Date.now() < expDeadline &&
      decAfterCrash.ok &&
      decAfterCrash.value.status === 'pending'
    ) {
      await new Promise((r) => setTimeout(r, 50))
      decAfterCrash = await client.query('getDecision', { decisionId: openedDecisionId as never })
    }
    if (!decAfterCrash.ok) throw new Error('Failed to read Codex decision after crash')

    // Boot 2: restart fresh Codex App Server & verify stale decision/approval reuse is blocked.
    provider2 = createIsolatedCodexProvider({
      instanceId: 'codex:e05-boot2',
      codexVersion,
      testCodexHome: codexHome,
      workDir,
      logDir,
    })
    await provider2.provider.connect()
    const staleRespond = await client.command('respondDecision', {
      requestId: asRequestId('e05-codex-stale-respond'),
      decisionId: decAfterCrash.value.id,
      revision: asRevision(decAfterCrash.value.revision),
      expectedActionDigest: pendingReq.actionDigest,
      decision: { action: 'approve', reason: 'stale post-restart replay must be blocked' },
    })
    const staleResolve = await provider2.provider.execute(ref1, {
      kind: 'resolveRequest',
      requestId: asRequestId('e05-codex-stale-resolve'),
      nativeRequestId: pendingReq.nativeRequestId,
      actionDigest: pendingReq.actionDigest,
      generation: pendingReq.generation,
      decision: { action: 'approve', reason: 'stale raw resolve must be blocked' },
    })

    const sideEffectsAfterRestart = broker.getInbox('owner').length
    const staleReuseBlocked = !staleRespond.ok && staleResolve.status === 'rejected'
    const outcome =
      decAfterCrash.value.status === 'expired' &&
      decAfterCrash.value.applyState === 'not-applied' &&
      staleReuseBlocked &&
      sideEffectsAfterRestart === 0
        ? 'expired_fail_safe'
        : 'failed'

    trace.push({
      phase: 'codex-boot2',
      event: 'approval-reconciled',
      outcome,
      decisionStatusAfterRestart: decAfterCrash.value.status,
      decisionApplyStateAfterRestart: decAfterCrash.value.applyState,
      staleReuseBlocked,
      sideEffectsAfterRestart,
    })

    return {
      result: {
        modelId: observedModelId,
        outcome,
        decisionStatusAfterRestart: decAfterCrash.value.status,
        decisionApplyStateAfterRestart: decAfterCrash.value.applyState,
        staleReuseBlocked,
        sideEffectsAfterRestart,
      },
      trace,
    }
  } finally {
    disposeBridge?.()
    disposeEventForward?.()
    if (provider1) await provider1.provider.dispose().catch(() => {})
    if (provider2) await provider2.provider.dispose().catch(() => {})
    service.dispose()
    repo.close()
    await broker.close().catch(() => {})
    rmSync(workDir, { recursive: true, force: true })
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
 * Executes the full Wave-2 live three-harness E05 + REC-01 restart-recovery suite.
 * Never guesses owner homes; missing credentials always record `NOT_VERIFIED` (`credentialsPresent: false`)
 * with zero live launches.
 */
export async function runLiveE05Recovery(options: RunLiveE05Options = {}): Promise<RunLiveE05Result> {
  const env = options.env ?? process.env
  const command = options.command ?? E05_PROBE_COMMAND
  const evidenceRoot = options.evidenceRoot ?? join(REPO_ROOT, 'artifacts', 'evidence')
  const preflight: RingPreflightReport = await checkRingPreflight(env)

  if (!preflight.ready) {
    const written = writeProbeEvidence({
      requirement: 'R08',
      testId: 'E05',
      status: 'NOT_VERIFIED',
      mode: 'real',
      credentialsPresent: false,
      versions: { ...preflight.versions, node: process.version },
      command,
      expected: {
        liveThreeHarnessRecovery: true,
        observedOrder: [...EXPECTED_SPEC_P32_ORDER],
        duplicateSideEffects: 0,
      },
      actual: {
        preflightReady: false,
        harnesses: preflight.harnesses.map((h) => ({
          harness: h.harness,
          ready: h.ready,
          cliVersion: h.cliVersion,
        })),
        missingReasons: preflight.missingReasons,
      },
      sideEffects: null,
      logs: [`[E05-live] preflight NOT_VERIFIED: ${preflight.missingReasons.join('; ')}`],
      trace: [{ phase: 'preflight', ready: false, missingReasons: preflight.missingReasons }],
      notes: `NOT_VERIFIED: ${preflight.missingReasons.join('; ')}`,
      rootDir: evidenceRoot,
      caseSlug: 'e05-live-missing-credentials',
    })
    return {
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      e05Manifest: written.manifest,
      e05Dir: written.dir,
      releaseGateEligible: evaluateReleaseGateEligibility(written.manifest, { manifestDir: written.dir }).eligible,
    }
  }

  const dshHome = preflight.harnesses.find((h) => h.harness === 'dsh')!.homeDir!
  const codexHome = preflight.harnesses.find((h) => h.harness === 'codex')!.homeDir!
  const claudeHome = preflight.harnesses.find((h) => h.harness === 'claude')!.homeDir!
  const dshVersion = preflight.versions['dsh'] ?? getDshVersion()

  // Part A: Real DSH host Boot 1 -> restart -> Boot 2
  const dshRun = await runRealDshHostRestart(dshHome, dshVersion)
  if (!dshRun.ok) {
    const written = writeProbeEvidence({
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
      notes: `NOT_VERIFIED: ${dshRun.notVerifiedReason}`,
      rootDir: evidenceRoot,
      caseSlug: 'e05-live-dsh-unavailable',
    })
    return {
      status: 'NOT_VERIFIED',
      credentialsPresent: false,
      e05Manifest: written.manifest,
      e05Dir: written.dir,
      releaseGateEligible: evaluateReleaseGateEligibility(written.manifest, { manifestDir: written.dir }).eligible,
    }
  }

  // Part B: Real Codex App Server pending-approval restart
  const codexVersion = preflight.versions['codex'] ?? PINNED_CODEX_VERSION
  const codexRun = await runRealCodexApprovalRestart(codexHome, codexVersion)

  // Part C: Real Claude Code two-process PreToolUse defer/resume restart (#157)
  const claudeWorkDir = mkdtempSync(join(REPO_ROOT, 'artifacts', 'tmp', 'e05-claude-defer-'))
  let claudeEval: DeferResumeEvaluation
  const claudeModelId = 'claude-haiku-4-5-20251001'
  try {
    const claudeRes = await runLiveDeferResumeProbe({
      configDir: claudeHome,
      workspace: claudeWorkDir,
      model: claudeModelId,
      expectedContent: 'E05_CLAUDE_DEFER_RESUMED_OK',
    })
    claudeEval = claudeRes.evaluation
  } finally {
    rmSync(claudeWorkDir, { recursive: true, force: true })
  }

  const evaluated = evaluateE05LiveOutcome({
    dsh: dshRun.result,
    codex: codexRun.result,
    claude: { modelId: claudeModelId, evaluation: claudeEval },
  })

  const models: ModelIdentity[] = [
    { provider: 'dsh', modelId: dshRun.result.modelId, kind: 'real' },
    { provider: 'codex', modelId: codexRun.result.modelId, kind: 'real' },
    { provider: 'claude', modelId: claudeModelId, kind: 'real' },
  ]
  const combinedTrace: Array<Record<string, unknown>> = [
    ...dshRun.trace,
    ...codexRun.trace,
    { phase: 'claude-defer-resume', ...claudeEval },
  ]
  const logs = [
    `[E05-live] DSH Boot 1 -> Boot 2 order=${dshRun.result.observedOrder.join('->')} strict=${String(dshRun.result.strictOrder)} dupes=${String(evaluated.e05Actual['duplicateSideEffects'])}`,
    `[E05-live] Codex restart outcome=${codexRun.result.outcome} decisionStatus=${codexRun.result.decisionStatusAfterRestart} sideEffects=${String(codexRun.result.sideEffectsAfterRestart)}`,
    `[E05-live] Claude defer/resume outcome=${claudeEval.outcome} correlated=${String(claudeEval.correlated)} fileBefore=${String(claudeEval.fileWrittenBeforeResume)} fileAfter=${String(claudeEval.fileWrittenAfterResume)}`,
  ]
  const notes =
    evaluated.status === 'PASS'
      ? 'Live three-harness E05 + REC-01 restart recovery passed on real DSH, Codex, and Claude models in isolated test homes.'
      : `E05 live status=${evaluated.status}: ${evaluated.failures.join('; ')}`

  // Emit E05 manifest (strictly mode='real', release-gate validated)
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
    notes,
    rootDir: evidenceRoot,
    caseSlug: 'e05-live-three-harness',
  })

  // Emit REC-01 manifest with exact `tools/ic-build/w2.mjs` sub-criterion fields
  const rec01Written: WrittenProbeEvidence = writeProbeEvidence({
    requirement: 'R08',
    testId: 'REC-01',
    status: evaluated.status,
    mode: 'real',
    credentialsPresent: true,
    models: [{ provider: 'dsh', modelId: dshRun.result.modelId, kind: 'real' }],
    versions: { dsh: dshVersion, node: process.version },
    command,
    expected: {
      observedOrder: [...EXPECTED_SPEC_P32_ORDER],
      generationFenced: true,
      staleApprovalStatus: 'rejected',
      gatedSideEffects: 0,
      outboxBarrierVerified: true,
    },
    actual: evaluated.rec01Actual,
    sideEffects: {
      dshSendEffects: dshRun.result.dshSendEffects,
      gatedSideEffects: dshRun.result.dshGatedSideEffects,
      boot2DeliverCalls: dshRun.result.boot2DeliverCalls,
    },
    logs,
    trace: dshRun.trace,
    notes:
      evaluated.status === 'PASS'
        ? 'Real DSH host Boot 1 -> Boot 2 restart recovery verified exact spec p.32 order, generation fencing, stale-approval rejection, and Stage 5 outbox barrier.'
        : notes,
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
