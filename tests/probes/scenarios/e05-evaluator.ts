/**
 * Pure deterministic evaluator and shared types for Wave-2 live three-harness E05 + REC-01
 * restart-recovery evidence (`tests/probes/scenarios/`, R08 / spec pp.32, 36; ADR-0008, ADR-0012).
 */
import type { DeferResumeEvaluation } from '../claude/defer-resume.js'
import type { EvidenceStatus } from '../support/index.js'

/** Expected exact spec p.32 6-stage startup recovery order. */
export const EXPECTED_SPEC_P32_ORDER = [
  'migration-backup',
  'identity-grants',
  'provider-register-fence',
  'native-snapshot-reconcile',
  'outbox',
  'automation',
] as const

const ALLOWED_STALE_APPROVAL_CODES = new Set(['EXPIRED', 'CONFLICT'])

/** Observed summary from the real DSH host Boot 1 -> restart -> Boot 2 driver. */
export interface DshHostRecoveryResult {
  readonly modelId: string | null
  readonly observedOrder: readonly string[]
  readonly strictOrder: boolean
  readonly identityRecovered: boolean
  readonly bindingEpochBefore: number
  readonly bindingEpochAfter: number | null
  readonly bindingEpochVerified: boolean
  readonly grantVerified: boolean
  readonly taskRecovered: boolean
  readonly decisionRecovered: boolean
  readonly recoveredStateBeforeReg: string
  readonly restoredOwnership: string
  readonly pendingRequestsAfterRestart: number
  readonly boot1Generation: number
  readonly boot2Generation: number
  readonly replayedSendState: string
  readonly replayedSendFlag: boolean
  readonly dshSendEffects: number
  readonly dshGatedSideEffects: number
  readonly staleApprovalRejected: boolean
  readonly staleApprovalErrorCode: string | null
  readonly expectedDeliveryId: string
  readonly deliveryStateBeforeReconcile: string
  readonly deliveryStateAfterReconcile: string
  readonly boot2DeliverCalls: number
  readonly msgDeliverEffects: number
  readonly reconciledIds: readonly string[]
  readonly recipientInboxRecovered: boolean
  readonly stage5BeforeStage4Release: string | null
  readonly stage6BeforeStage4Release: string | null
  readonly conductorSubscribeCalls: number
  readonly outboxStatusAtConductorSubscribe: string | null
  readonly conductorStartedAfterStage5: boolean
  readonly productionCoordinationAutomationGated: boolean
  readonly zeroTestRegisteredGateOwners: boolean
  readonly outboxBarrierVerified: boolean
}

/** Observed summary from the real Codex App Server pending-approval restart probe. */
export interface CodexApprovalRestartResult {
  readonly modelId: string | null
  readonly outcome: 'expired_fail_safe' | 'failed'
  readonly sessionRestoredAfterRestart: boolean
  readonly closedStatus: string | null
  readonly decisionStatusAfterRestart: string
  readonly decisionApplyStateAfterRestart: string
  readonly staleRespondErrorCode: string | null
  readonly staleResolveErrorCode: string | null
  readonly staleReuseBlocked: boolean
  readonly sideEffectsAfterRestart: number
}

/** Observed summary from the real Claude Code two-process defer/resume probe (#157). */
export interface ClaudeApprovalRestartResult {
  readonly modelId: string | null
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
  readonly missingModels: readonly string[]
  readonly e05Actual: Record<string, unknown>
  readonly rec01ComponentActual: Record<string, unknown>
}

function isNonBlankModel(id: string | null | undefined): id is string {
  return typeof id === 'string' && id.trim().length > 0
}

/** Pure deterministic evaluator checking every E05 sub-criterion without assumptions. */
export function evaluateE05LiveOutcome(obs: E05LiveObservation): E05EvaluationResult {
  const failures: string[] = []
  const missingModels: string[] = []

  if (!isNonBlankModel(obs.dsh.modelId)) missingModels.push('dsh')
  if (!isNonBlankModel(obs.codex.modelId)) missingModels.push('codex')
  if (!isNonBlankModel(obs.claude.modelId)) missingModels.push('claude')

  const orderMatches =
    obs.dsh.observedOrder.length === EXPECTED_SPEC_P32_ORDER.length &&
    EXPECTED_SPEC_P32_ORDER.every((stage, idx) => obs.dsh.observedOrder[idx] === stage)

  if (!orderMatches || !obs.dsh.strictOrder) {
    failures.push(
      `DSH restart order mismatch: observed=${JSON.stringify(obs.dsh.observedOrder)}, strict=${String(obs.dsh.strictOrder)}`,
    )
  }

  const identityFullyRecovered =
    obs.dsh.identityRecovered &&
    obs.dsh.bindingEpochVerified &&
    obs.dsh.bindingEpochAfter === obs.dsh.bindingEpochBefore &&
    obs.dsh.grantVerified
  if (!identityFullyRecovered) {
    failures.push(
      `organization identity/binding/grant recovery incomplete (participants=${String(obs.dsh.identityRecovered)}, bindingEpoch=${String(obs.dsh.bindingEpochBefore)}->${String(obs.dsh.bindingEpochAfter)}, grant=${String(obs.dsh.grantVerified)})`,
    )
  }

  if (!obs.dsh.taskRecovered) failures.push('coordination task did not recover across restart')
  if (!obs.dsh.decisionRecovered) failures.push('coordination durable decision did not recover across restart')

  const exactSingleReconcile =
    obs.dsh.reconciledIds.length === 1 && obs.dsh.reconciledIds[0] === obs.dsh.expectedDeliveryId
  const inboxRecovered =
    obs.dsh.deliveryStateBeforeReconcile === 'IN_DOUBT' &&
    obs.dsh.deliveryStateAfterReconcile === 'delivered' &&
    obs.dsh.boot2DeliverCalls === 0 &&
    exactSingleReconcile &&
    obs.dsh.recipientInboxRecovered
  if (!inboxRecovered) {
    failures.push(
      `inbox recovery incomplete (before=${obs.dsh.deliveryStateBeforeReconcile}, after=${obs.dsh.deliveryStateAfterReconcile}, reconciledIds=${JSON.stringify(obs.dsh.reconciledIds)}, expected=${obs.dsh.expectedDeliveryId}, recipientInbox=${String(obs.dsh.recipientInboxRecovered)})`,
    )
  }

  if (obs.dsh.recoveredStateBeforeReg !== 'in-doubt') {
    failures.push(
      `unsettled session send did not recover to in-doubt before provider registration (got ${obs.dsh.recoveredStateBeforeReg})`,
    )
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

  const generationBumped = obs.dsh.boot2Generation > obs.dsh.boot1Generation
  const dshStaleCodeValid =
    obs.dsh.staleApprovalErrorCode !== null && ALLOWED_STALE_APPROVAL_CODES.has(obs.dsh.staleApprovalErrorCode)
  const generationFenced =
    generationBumped &&
    obs.dsh.staleApprovalRejected &&
    dshStaleCodeValid &&
    obs.dsh.pendingRequestsAfterRestart === 0
  if (!generationFenced) {
    failures.push(
      `DSH generation fencing failed (gen=${obs.dsh.boot1Generation}->${obs.dsh.boot2Generation}, rejected=${String(obs.dsh.staleApprovalRejected)}, code=${String(obs.dsh.staleApprovalErrorCode)}, pending=${obs.dsh.pendingRequestsAfterRestart})`,
    )
  }

  if (!obs.dsh.outboxBarrierVerified) {
    failures.push('Stage 5 outbox barrier or Stage 6 automation gating failed')
  }
  const productionGatingVerified =
    obs.dsh.productionCoordinationAutomationGated === true &&
    obs.dsh.zeroTestRegisteredGateOwners === true &&
    obs.dsh.conductorSubscribeCalls === 1 &&
    obs.dsh.conductorStartedAfterStage5 === true &&
    obs.dsh.outboxStatusAtConductorSubscribe === 'ready'
  if (!productionGatingVerified) {
    failures.push(
      `production Stage 5/6 gating incomplete (gated=${String(obs.dsh.productionCoordinationAutomationGated)}, zeroTestOwners=${String(obs.dsh.zeroTestRegisteredGateOwners)}, conductorSubscribes=${obs.dsh.conductorSubscribeCalls}, outboxAtSubscribe=${String(obs.dsh.outboxStatusAtConductorSubscribe)})`,
    )
  }

  const codexStaleCodesValid =
    obs.codex.staleRespondErrorCode !== null &&
    ALLOWED_STALE_APPROVAL_CODES.has(obs.codex.staleRespondErrorCode) &&
    obs.codex.staleResolveErrorCode !== null &&
    ALLOWED_STALE_APPROVAL_CODES.has(obs.codex.staleResolveErrorCode)
  const codexOk =
    obs.codex.outcome === 'expired_fail_safe' &&
    obs.codex.sessionRestoredAfterRestart &&
    obs.codex.closedStatus === 'expired' &&
    obs.codex.decisionStatusAfterRestart === 'expired' &&
    obs.codex.decisionApplyStateAfterRestart === 'not-applied' &&
    obs.codex.staleReuseBlocked &&
    codexStaleCodesValid &&
    obs.codex.sideEffectsAfterRestart === 0
  if (!codexOk) {
    failures.push(`Codex pending approval restart did not fail safe: ${JSON.stringify(obs.codex)}`)
  }

  if (
    obs.claude.evaluation.status !== 'PASS' ||
    obs.claude.evaluation.fileWrittenBeforeResume ||
    (obs.claude.evaluation.outcome !== 'correlated_resume' && obs.claude.evaluation.outcome !== 'expired_fail_safe')
  ) {
    failures.push(`Claude defer/resume restart failed: ${obs.claude.evaluation.observedBehavior}`)
  }

  const recoveredDomains = {
    inbox: inboxRecovered,
    identity: identityFullyRecovered,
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
      outcome: generationFenced && obs.dsh.dshGatedSideEffects === 0 ? 'expired_fail_safe' : 'failed',
      boot1Generation: obs.dsh.boot1Generation,
      boot2Generation: obs.dsh.boot2Generation,
      staleReuseBlocked: obs.dsh.staleApprovalRejected && dshStaleCodeValid,
      staleApprovalErrorCode: obs.dsh.staleApprovalErrorCode,
      sideEffectsAfterRestart: obs.dsh.dshGatedSideEffects,
    },
    codex: {
      outcome: codexOk ? 'expired_fail_safe' : 'failed',
      sessionRestoredAfterRestart: obs.codex.sessionRestoredAfterRestart,
      closedStatus: obs.codex.closedStatus,
      decisionStatusAfterRestart: obs.codex.decisionStatusAfterRestart,
      decisionApplyStateAfterRestart: obs.codex.decisionApplyStateAfterRestart,
      staleRespondErrorCode: obs.codex.staleRespondErrorCode,
      staleResolveErrorCode: obs.codex.staleResolveErrorCode,
      staleReuseBlocked: obs.codex.staleReuseBlocked && codexStaleCodesValid,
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

  const rec01ComponentActual: Record<string, unknown> = {
    observedOrder: [...obs.dsh.observedOrder],
    orderMatches,
    strictOrder: obs.dsh.strictOrder,
    identityRecovered: obs.dsh.identityRecovered,
    bindingEpochVerified: obs.dsh.bindingEpochVerified,
    grantVerified: obs.dsh.grantVerified,
    identityFullyRecovered,
    deliveryStateBeforeReconcile: obs.dsh.deliveryStateBeforeReconcile,
    deliveryStateAfterReconcile: obs.dsh.deliveryStateAfterReconcile,
    recipientInboxRecovered: obs.dsh.recipientInboxRecovered,
    inboxRecovered,
    dshSendEffects: obs.dsh.dshSendEffects,
    msgDeliverEffects: obs.dsh.msgDeliverEffects,
    boot1Generation: obs.dsh.boot1Generation,
    boot2Generation: obs.dsh.boot2Generation,
    generationFenced,
    generationFencingVerified: generationFenced,
    staleApprovalStatus: obs.dsh.staleApprovalRejected && dshStaleCodeValid ? 'rejected' : 'accepted',
    staleApprovalRejected: obs.dsh.staleApprovalRejected && dshStaleCodeValid,
    staleApprovalErrorCode: obs.dsh.staleApprovalErrorCode,
    gatedSideEffects: obs.dsh.dshGatedSideEffects,
    boot2DeliverCalls: obs.dsh.boot2DeliverCalls,
    reconciledDeliveryCount: obs.dsh.reconciledIds.length,
    exactSingleReconcile,
    outboxBarrierVerified: obs.dsh.outboxBarrierVerified,
    stage5OutboxBarrier: obs.dsh.outboxBarrierVerified,
    stage5BeforeStage4Release: obs.dsh.stage5BeforeStage4Release,
    stage6BeforeStage4Release: obs.dsh.stage6BeforeStage4Release,
    conductorSubscribeCalls: obs.dsh.conductorSubscribeCalls,
    outboxStatusAtConductorSubscribe: obs.dsh.outboxStatusAtConductorSubscribe,
    conductorStartedAfterStage5: obs.dsh.conductorStartedAfterStage5,
    productionCoordinationAutomationGated: obs.dsh.productionCoordinationAutomationGated,
    zeroTestRegisteredGateOwners: obs.dsh.zeroTestRegisteredGateOwners,
  }

  const e05Actual: Record<string, unknown> = {
    ...rec01ComponentActual,
    recoveryOrderVerified: orderMatches && obs.dsh.strictOrder,
    recoveredDomains,
    bindingEpochBefore: obs.dsh.bindingEpochBefore,
    bindingEpochAfter: obs.dsh.bindingEpochAfter,
    grantVerified: obs.dsh.grantVerified,
    crashPoints,
    duplicateSideEffects,
    noDuplicateSideEffects: duplicateSideEffects === 0,
    recoveredStateBeforeReg: obs.dsh.recoveredStateBeforeReg,
    replayedSendState: obs.dsh.replayedSendState,
    replayedSendFlag: obs.dsh.replayedSendFlag,
    reconciledIds: [...obs.dsh.reconciledIds],
    reconciledDeliveryCount: obs.dsh.reconciledIds.length,
    recipientInboxRecovered: obs.dsh.recipientInboxRecovered,
    boot2DeliverCalls: obs.dsh.boot2DeliverCalls,
    pendingNativeApprovals,
  }

  let status: EvidenceStatus
  if (failures.length > 0) {
    status =
      obs.claude.evaluation.status === 'NOT_VERIFIED' && failures.length === 1 && missingModels.length === 0
        ? 'NOT_VERIFIED'
        : 'FAIL'
  } else if (missingModels.length > 0) {
    status = 'NOT_VERIFIED'
  } else {
    status = 'PASS'
  }

  return { status, failures, missingModels, e05Actual, rec01ComponentActual }
}

/** Pure evaluator for the REC-01 Boot 2 manifest status emitted alongside live E05. */
export function evaluateRec01Status(
  rec01Actual: Readonly<Record<string, unknown>>,
  dshModelId: string | null | undefined,
): { readonly status: EvidenceStatus; readonly failedChecks: readonly string[] } {
  const failedChecks: string[] = []
  if (rec01Actual['orderMatches'] !== true || rec01Actual['strictOrder'] !== true) {
    failedChecks.push('exact spec p.32 order')
  }
  if (rec01Actual['identityFullyRecovered'] !== true) {
    failedChecks.push('identity/binding-epoch/grant recovery')
  }
  if (rec01Actual['inboxRecovered'] !== true) {
    failedChecks.push('IN_DOUBT inbox recovery')
  }
  if (rec01Actual['dshSendEffects'] !== 1 || rec01Actual['msgDeliverEffects'] !== 1) {
    failedChecks.push('exact single Boot 1 send and messaging effects')
  }
  if (rec01Actual['generationFenced'] !== true) failedChecks.push('generation fencing')
  if (rec01Actual['staleApprovalRejected'] !== true) failedChecks.push('stale-approval rejection')
  if (rec01Actual['outboxBarrierVerified'] !== true) failedChecks.push('Stage 5 outbox barrier')
  if (rec01Actual['gatedSideEffects'] !== 0) failedChecks.push('zero gated side effects')
  if (rec01Actual['boot2DeliverCalls'] !== 0) failedChecks.push('zero Boot 2 blind resends')
  if (rec01Actual['exactSingleReconcile'] !== true) failedChecks.push('exact single IN_DOUBT reconcile')
  if (
    rec01Actual['conductorSubscribeCalls'] !== 1 ||
    rec01Actual['conductorStartedAfterStage5'] !== true ||
    rec01Actual['outboxStatusAtConductorSubscribe'] !== 'ready'
  ) {
    failedChecks.push('production conductor runtime.start() after Stage 5 ready')
  }
  if (rec01Actual['productionCoordinationAutomationGated'] !== true) {
    failedChecks.push('production Stage 5/6 gating')
  }
  if (rec01Actual['zeroTestRegisteredGateOwners'] !== true) {
    failedChecks.push('zero test-registered gate owners')
  }
  if (failedChecks.length > 0) return { status: 'FAIL', failedChecks }
  if (!isNonBlankModel(dshModelId)) return { status: 'NOT_VERIFIED', failedChecks }
  return { status: 'PASS', failedChecks }
}
