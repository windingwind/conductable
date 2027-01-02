/**
 * Wave-2 Integration Candidate evidence and PR-body generator (`tools/ic-build/w2.mjs`).
 *
 * Extends `tools/ic-build` for `--wave w2` (`ic/w2-<yyyymmdd>` from `integration/w2`) without
 * altering M2 behaviour (M2 stays byte-identical).
 *
 * Enforces the same B1 / provenance / public-safety rules as M2:
 * - Every `W2: PASS` requires a clean-tree manifest (`gitDirty === false`), matching candidate
 *   commit (or `docs/delivery/**`-only ancestor), zero same-commit `FAIL` runs, an accepted
 *   per-row mode (`mode=fake` is never accepted), and affirmative sub-criterion coverage.
 * - Renders all 18 Wave-2 rows (including `E04-feishu`, owner decision D315) plus all M2 rows
 *   (including those carried into Wave 2 as `NOT_VERIFIED`).
 * - Validates both `W2-evidence.md` and `evidence-index.md` through `findPublicSafetyViolations`
 *   before returning.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { renderEvidenceIndex, scanEvidenceDir } from '../evidence-index/index.mjs'
import {
  ACCEPTANCE_TEST_META,
  asRecord,
  commitsMatchAnyCandidate,
  DETERMINISTIC_MODES,
  escapeCell,
  evaluateSubcriteria,
  findPublicSafetyViolations,
  listCompanionPassingRuns,
  listSameCommitFailedRuns,
  parseRequirementsDir,
  parseTradeOffsFromAssumptions,
  readManifestDetails,
  REAL_MODES,
  RECOVERY_MODES,
  runIcBuild,
} from './index.mjs'

const DEC03_MODES = ['deterministic', 'real', 'real-l3']
const STRICT_REAL_ONLY_MODES = ['real']
const SCRIPTED_MODEL_RE = /(?:^|[^a-z0-9])(probe-1|scripted|fake|mock|stub|synthetic)(?:$|[^a-z0-9])/i
const REQUIRED_LIVE_PROVIDERS = ['dsh', 'codex', 'claude']
const PERMITTED_VOLATILE_APPROVAL_OUTCOMES = new Set([
  'expired',
  'expired_fail_safe',
  'reconciled',
  'reconciled_expired',
])

/** @param {unknown} value @param {number} min */
function isSafeIntAtLeast(value, min) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}

/** @param {unknown} value */
function hasAllThreeProviders(value) {
  if (!Array.isArray(value)) return false
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') return false
    const norm = item.trim().toLowerCase()
    if (!norm) return false
    if (norm === 'dsh' || norm === 'provider-dsh' || norm.startsWith('provider-dsh:')) seen.add('dsh')
    else if (norm === 'codex' || norm === 'provider-codex' || norm.startsWith('provider-codex:')) seen.add('codex')
    else if (norm === 'claude' || norm === 'provider-claude' || norm.startsWith('provider-claude:')) seen.add('claude')
  }
  return REQUIRED_LIVE_PROVIDERS.every((p) => seen.has(p))
}

/**
 * Evaluates a canonical `subCriteria.*` status alongside legacy/alias boolean flags while
 * rejecting any contradiction (an explicit non-PASS status or explicit `false` boolean
 * always fails closed and can never be masked by an alias).
 * @param {unknown} subCriteriaVal
 * @param {...unknown} boolAliases
 */
function checkBooleanOrSubcriterion(subCriteriaVal, ...boolAliases) {
  if (subCriteriaVal !== undefined && subCriteriaVal !== 'PASS') return false
  if (boolAliases.some((v) => v === false)) return false
  return subCriteriaVal === 'PASS' || boolAliases.some((v) => v === true)
}
const EXPECTED_REC01_ORDER = [
  'migration-backup',
  'identity-grants',
  'provider-register-fence',
  'native-snapshot-reconcile',
  'outbox',
  'automation',
]

/** @param {string} canonicalBase @param {string} candidate */
function isContainedArtifactPath(canonicalBase, candidate) {
  const rel = relative(canonicalBase, candidate)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * Verifies a required regular artifact file inside `manifestDir` (matching `tests/probes/scenarios/release-gate.ts`).
 * @param {string} manifestDir
 * @param {string | null} relFile
 * @param {string} label
 * @param {boolean} requireNonEmpty
 * @returns {string | null}
 */
function verifyRegularRunArtifact(manifestDir, relFile, label, requireNonEmpty) {
  if (typeof relFile !== 'string' || relFile.trim().length === 0) {
    return `${label} missing`
  }
  if (isAbsolute(relFile)) return `${label} must be relative`
  if (!existsSync(manifestDir)) return `${label} manifestDir missing`
  let canonicalBase
  try {
    canonicalBase = realpathSync(manifestDir)
  } catch {
    return `${label} manifestDir unreadable`
  }
  const candidate = resolve(canonicalBase, relFile)
  if (!isContainedArtifactPath(canonicalBase, candidate)) {
    return `${label} escapes manifestDir`
  }
  try {
    const lst = lstatSync(candidate)
    if (lst.isSymbolicLink()) return `${label} must not be a symlink`
    const realTarget = realpathSync(candidate)
    if (!isContainedArtifactPath(canonicalBase, realTarget)) {
      return `${label} resolves outside manifestDir`
    }
    const st = statSync(realTarget)
    if (!st.isFile()) return `${label} is not a regular file`
    if (requireNonEmpty && readFileSync(realTarget, 'utf8').trim().length === 0) {
      return `${label} is empty`
    }
    return null
  } catch {
    return `${label} not found on disk`
  }
}

/**
 * Checks ADR-0008 §6 live-scenario release eligibility (matching `tests/probes/scenarios/release-gate.ts`):
 * requires affirmative `credentialsPresent === true`, non-empty `models[]` with `kind === 'real'`
 * and non-blank real `provider` + `modelId`, positive safe integer `traceCount`, regular non-symlink
 * `logFile` and non-empty `traceFile` on disk inside `manifestDir`, and a non-fake command.
 * @param {Record<string, unknown> | null} details
 * @param {string} manifestDir
 * @returns {string | null}
 */
function checkLiveScenarioEligibility(details, manifestDir) {
  if (!details) return 'missing manifest details'
  const missing = []
  if (details.credentialsPresent !== true) missing.push('credentialsPresent=true')
  const models = Array.isArray(details.models) ? details.models : []
  const hasRealModel =
    models.length > 0 &&
    models.every(
      (m) =>
        m !== null &&
        typeof m === 'object' &&
        m.kind === 'real' &&
        typeof m.provider === 'string' &&
        m.provider.trim().length > 0 &&
        typeof m.modelId === 'string' &&
        m.modelId.trim().length > 0 &&
        !SCRIPTED_MODEL_RE.test(m.provider) &&
        !SCRIPTED_MODEL_RE.test(m.modelId),
    )
  if (!hasRealModel) missing.push('real models[] (provider + modelId)')
  const tc = details.traceCount
  if (typeof tc !== 'number' || !Number.isSafeInteger(tc) || tc <= 0) {
    missing.push('positive integer traceCount')
  }
  const logErr = verifyRegularRunArtifact(manifestDir, /** @type {string | null} */ (details.logFile), 'logFile', false)
  if (logErr) missing.push(logErr)
  const traceErr = verifyRegularRunArtifact(manifestDir, /** @type {string | null} */ (details.traceFile), 'traceFile', true)
  if (traceErr) missing.push(traceErr)
  const cmd = typeof details.command === 'string' ? details.command : ''
  if (!cmd || /test:e2e:fake/i.test(cmd)) missing.push('non-fake live command')
  if (missing.length === 0) return null
  return `live scenario eligibility failed (ADR-0008 §6); missing: ${missing.join(', ')}`
}

/**
 * Wave-2 acceptance metadata overriding/extending M2 metadata for `integration/w2`:
 * - All 18 Wave-2 test IDs (including `E04-feishu`, D315) are in scope (`scope: 'w2'`).
 * - Updated evidence IDs & affirmative sub-criteria:
 *   `COMP-HOST` (L6 #170), `PROV-03` `actual.deferResume` (L3 #157), `MSG-02` cooldown/hop/budget
 *   (L8), `COMP-03` apiRange refusal (L6 #170), `REC-02` pre-migration backup + 3 crash points
 *   (L2 #153), `REC-01` observable startup gates (L9 #135), `DEC-03` action-digest alignment
 *   (L3 #171).
 */
export const W2_ACCEPTANCE_TEST_META = {
  ...ACCEPTANCE_TEST_META,
  'PROV-03': {
    criterion: 'Real Claude Code provider native config, tools, approvals, defer/resume, and restart',
    command: 'pnpm test:smoke:claude',
    scope: 'w2',
    allowedModes: REAL_MODES,
    defaultReason: 'owner input: D321 Claude re-login required before live Claude smoke/defer-resume run (no manifest under artifacts/evidence/PROV-03/)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'native session smoke (config + tools)',
            check: (m) =>
              (typeof m.actual === 'string' && /PROV-03 checks passed/i.test(m.actual)) ||
              asRecord(m.actual)?.smokePassed === true,
          },
          {
            label: 'interrupt',
            check: (m) => {
              const a = asRecord(m.actual)
              return a?.turnCompletedOutcome === 'interrupted' || a?.interruptVerified === true
            },
          },
          {
            label: 'detach/resume',
            check: (m) => {
              const a = asRecord(m.actual)
              return (a?.resumeStatus === 'accepted' && a?.sameNativeSession === true) || a?.resumeVerified === true
            },
          },
          {
            label: 'native approval round trip',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                (a?.allReceiptsAccepted === true && a?.tamperedRejectedBeforeWrite === true) ||
                a?.approvalVerified === true
              )
            },
          },
          {
            label: 'reserved-to-created restart',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                (a?.beforeNativeState === 'reserved' && a?.afterNativeState === 'created') ||
                a?.reservedRestartVerified === true
              )
            },
          },
          {
            label: 'memory recall after restart',
            check: (m) => {
              const a = asRecord(m.actual)
              return (a?.rediscovered === true && a?.exactNewReplyMatch === true) || a?.memoryRecallVerified === true
            },
          },
          {
            label: 'defer/resume (PreToolUse defer across restart)',
            check: (m) => {
              const a = asRecord(m.actual)
              const dr = asRecord(a?.deferResume)
              return (
                dr?.supported === true &&
                dr?.outcome === 'correlated_resume' &&
                dr?.correlated === true &&
                dr?.fileWrittenBeforeResume === false &&
                dr?.fileWrittenAfterResume === true
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'MSG-02': {
    criterion: 'Wakeup batching, cooldown, hop limit, budget, and IN_DOUBT reconciliation',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending wakeup limits and IN_DOUBT evidence manifests (L5/L8)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'IN_DOUBT parking on lost receipt',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return a?.inDoubtPreserved === true || sc?.inDoubtParking === 'PASS'
            },
          },
          {
            label: 'per-member batch settlement',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return a?.batchSettledPerMember === true || sc?.batchSettlement === 'PASS'
            },
          },
          {
            label: 'bounded reconciliation with failure isolation',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return (
                Number(a?.reconciledIsolatedCount) >= 1 ||
                a?.reconciliationVerified === true ||
                sc?.reconciliation === 'PASS'
              )
            },
          },
          {
            label: 'cooldown',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return a?.cooldownVerified === true || sc?.wakeupCooldown === 'PASS'
            },
          },
          {
            label: 'hop limit',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return a?.hopLimitVerified === true || sc?.hopLimit === 'PASS'
            },
          },
          {
            label: 'budget',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return a?.budgetVerified === true || sc?.wakeupBudget === 'PASS'
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'MSG-03': {
    ...ACCEPTANCE_TEST_META['MSG-03'],
    defaultReason: 'owner input: D321 Claude re-login required before live three-harness ring run (no manifest under artifacts/evidence/MSG-03/)',
  },
  'COMP-01': {
    criterion: 'Host support matrix alignment',
    command: 'pnpm test:compat',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending host support matrix evidence manifest under artifacts/evidence/COMP-01/ (L6)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'host support matrix alignment (DSH CLI, Cordis, pnpm, Node, platform)',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                Number(a?.passedCases) >= 15 &&
                a?.dshCliChecked === true &&
                typeof a?.detectedDshCliVersion === 'string' &&
                a.detectedDshCliVersion.trim().length > 0 &&
                typeof a?.detectedCordisVersion === 'string' &&
                a.detectedCordisVersion.trim().length > 0
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'COMP-02': {
    criterion: 'Frozen RC tarball compatibility without recompilation',
    command: 'pnpm test:compat',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'awaiting frozen RC candidate tarball baseline under artifacts/evidence/COMP-02/ (L6/L8)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'real frozen RC baseline with retained artifacts, matching unmodified consumer, and runnable frozen examples (same run)',
            check: (m) => {
              const a = asRecord(m.actual)
              const e = asRecord(m.expected)
              // Observed actual fields take precedence; fall back to producer expected only when actual omits them.
              const isRealFrozen =
                typeof a?.isRealFrozenRc === 'boolean' ? a.isRealFrozenRc : e?.isRealFrozenRc === true
              const usedRetained =
                typeof a?.usedRetainedFrozenArtifacts === 'boolean'
                  ? a.usedRetainedFrozenArtifacts
                  : e?.usedRetainedFrozenArtifacts === true
              const consumerMatches = a?.unmodifiedConsumerMatches === true
              const examplesRunnable = a?.frozenExamplesRunnableVerified === true
              return isRealFrozen && usedRetained && consumerMatches && examplesRunnable
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'COMP-03': {
    criterion: 'API-range negotiation rejects incompatible versions cleanly',
    command: 'pnpm test:compat',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending COMP-03 apiRange negotiation evidence manifest (L6)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'provider too-old apiRange refused',
            check: (m) => asRecord(m.actual)?.providerTooOldRejected === true,
          },
          {
            label: 'provider too-new apiRange refused',
            check: (m) => asRecord(m.actual)?.providerTooNewRejected === true,
          },
          {
            label: 'provider compatible apiRange registered atomically',
            check: (m) => {
              const a = asRecord(m.actual)
              return a?.providerCompatibleRegistered === true && a?.providerNoPartialRegistration === true
            },
          },
          {
            label: 'policy too-old apiRange refused',
            check: (m) => asRecord(m.actual)?.policyTooOldRejected === true,
          },
          {
            label: 'policy too-new apiRange refused',
            check: (m) => asRecord(m.actual)?.policyTooNewRejected === true,
          },
          {
            label: 'policy compatible apiRange registered atomically',
            check: (m) => {
              const a = asRecord(m.actual)
              return a?.policyCompatibleRegistered === true && a?.policyNoPartialRegistration === true
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'REC-01': {
    criterion: 'Real DSH host restart recovery order, generation fencing, and stale-approval expiration',
    command: 'pnpm test:host tests/host/recovery/rec-01-restart-order.test.ts',
    scope: 'w2',
    allowedModes: RECOVERY_MODES,
    defaultReason: 'pending REC-01 observable startup-gating manifest (L9)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'exact spec p.32 startup-gating order (migration-backup -> ... -> outbox -> automation)',
            check: (m) => {
              const a = asRecord(m.actual)
              if (!Array.isArray(a?.observedOrder)) return false
              const order = a.observedOrder
              return (
                order.length === EXPECTED_REC01_ORDER.length &&
                EXPECTED_REC01_ORDER.every((stage, idx) => order[idx] === stage)
              )
            },
          },
          {
            label: 'generation fencing and stale-approval rejection',
            check: (m) => {
              const a = asRecord(m.actual)
              if (!a) return false
              if (a.generationFenced === false || a.generationFencingVerified === false) return false
              if (a.staleApprovalStatus === 'accepted' || a.staleStatus === 'accepted') return false
              const fenced = a.generationFenced === true || a.generationFencingVerified === true
              const staleRejected =
                a.staleApprovalStatus === 'rejected' || a.staleApprovalRejected === true
              return fenced && staleRejected
            },
          },
          {
            label: 'stage-5 outbox barrier and zero gated side effects',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                a?.gatedSideEffects === 0 &&
                (a?.outboxBarrierVerified === true || a?.stage5OutboxBarrier === true)
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'REC-02': {
    criterion: 'Pre-migration SQLite backup, crash injection, and IN_DOUBT no-blind-resend',
    command: 'pnpm test:host tests/host/recovery/rec-02-crash-in-doubt.test.ts',
    scope: 'w2',
    allowedModes: RECOVERY_MODES,
    defaultReason: 'pending REC-02 pre-migration backup and 3-point SIGKILL crash manifest (L2)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'pre-migration SQLite backup (0600, integrity ok, seeded rows intact)',
            check: (m) => {
              const b = asRecord(asRecord(m.actual)?.preMigrationBackup)
              return (
                b?.backupCreated === true &&
                b?.backupFileMode === '0600' &&
                b?.backupIntegrityOk === true &&
                b?.backupSeededRowsIntact === true &&
                b?.liveIntegrityOk === true &&
                b?.liveSeededRowsIntact === true
              )
            },
          },
          {
            label: 'crash point 1 (SIGKILL before outbox write: 0 partial rows, 0->1 delivery on retry)',
            check: (m) => {
              const cp1 = asRecord(asRecord(m.actual)?.crashBeforeOutboxWrite)
              return (
                cp1?.boot1BarrierHitBeforeOutboxInsert === true &&
                cp1?.sqliteIntegrityOk === true &&
                cp1?.sqliteMessagesBeforeRetry === 0 &&
                cp1?.sqliteDeliveriesBeforeRetry === 0 &&
                cp1?.sqliteOutboxBeforeRetry === 0 &&
                cp1?.externalDeliveriesBeforeRetry === 0 &&
                cp1?.retryDeliveryState === 'delivered' &&
                cp1?.externalDeliveriesAfterRetry === 1
              )
            },
          },
          {
            label: 'crash point 2 (SIGKILL after outbox write before transport: accepted->delivered, 0->1 delivery)',
            check: (m) => {
              const cp2 = asRecord(asRecord(m.actual)?.crashAfterWriteBeforeTransport)
              return (
                cp2?.sqliteIntegrityOk === true &&
                cp2?.deliveryStateBoot1 === 'accepted' &&
                cp2?.deliveryStateBoot2 === 'delivered' &&
                cp2?.externalDeliveriesBoot1 === 0 &&
                cp2?.externalDeliveriesBoot2 === 1
              )
            },
          },
          {
            label: 'crash point 3 (SIGKILL after transport before ack, epoch/approval fencing, IN_DOUBT no-blind-resend)',
            check: (m) => {
              const cp3 = asRecord(asRecord(m.actual)?.crashAfterTransportBeforeAck)
              return (
                cp3?.sqliteIntegrityOk === true &&
                Number(cp3?.rotatedEpoch) >= 2 &&
                cp3?.staleApprovalStatus === 'rejected' &&
                cp3?.deliveryStateBoot2 === 'IN_DOUBT' &&
                cp3?.externalDeliveries === 1 &&
                cp3?.gatedSideEffects === 0 &&
                cp3?.reconcileObserved === true &&
                cp3?.sentinelDeliveries === 1
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'TASK-01': {
    criterion: 'Distinct Task, Assignment, Run, Attempt, and Turn lifecycle',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending TASK-01 evidence manifest',
  },
  'TASK-02': {
    criterion: 'Exclusive atomic CAS claim and collaborative assignments with active lease',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending TASK-02 evidence manifest',
  },
  'TASK-03': {
    criterion: 'Explicit task completion with evidence and scoped cross-team task grants',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending TASK-03 evidence manifest',
  },
  'DEC-01': {
    criterion: 'Nested ordinary DSH session conductors with serial escalation keeping original Decision ID',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending DEC-01 evidence manifest',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'nested DSH conductor levels (>= 2)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.nestedConductorLevels !== undefined && !isSafeIntAtLeast(a.nestedConductorLevels, 2)) {
                return false
              }
              return checkBooleanOrSubcriterion(
                sc?.nestedConductors,
                a?.nestedConductorsVerified,
                isSafeIntAtLeast(a?.nestedConductorLevels, 2) ? true : undefined,
              )
            },
          },
          {
            label: 'serial escalation preserving original DecisionId',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(
                sc?.serialEscalation,
                a?.serialEscalationPreservesDecisionId,
                a?.escalatedPreservingDecisionId,
              )
            },
          },
          {
            label: 'conductor-disabled manual approval path remains functional',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(
                sc?.conductorDisabledFallback,
                a?.conductorDisabledManualApproval,
                a?.manualFallbackVerified,
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'DEC-02': {
    criterion: 'Multiple human decision makers routed by domain with revision CAS',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending DEC-02 evidence manifest',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'multiple human decision makers routed by domain',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.domainRoutedHumans !== undefined && !isSafeIntAtLeast(a.domainRoutedHumans, 2)) {
                return false
              }
              return checkBooleanOrSubcriterion(
                sc?.twoHumanDomainRouting,
                a?.twoHumanDomainRoutingVerified,
                isSafeIntAtLeast(a?.domainRoutedHumans, 2) ? true : undefined,
              )
            },
          },
          {
            label: 'sequential revision CAS conflict rejection',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(
                sc?.revisionCas,
                a?.staleRevisionConflict,
                a?.revisionCasVerified,
              )
            },
          },
          {
            label: 'rotated primary binding fenced from stale decision completion',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(
                sc?.rotatedBindingFencing,
                a?.rotatedBindingFenced,
                a?.staleRotationForbidden,
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'DEC-03': {
    criterion: 'Decision bound to live native request ID, action digest, and session generation',
    command: 'pnpm test:probes',
    scope: 'w2',
    allowedModes: DEC03_MODES,
    defaultReason: 'pending DEC-03 action-digest alignment and bridge evidence manifest (L2/L3)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'decision bound to nativeRequestId, actionDigest, and sessionGeneration',
            check: (m) => {
              const a = asRecord(m.actual)
              if (!a || a.decisionBound === false) return false
              if (
                a.nativeRequestIdBound === false ||
                a.sessionGenerationBound === false ||
                a.actionDigestBound === false
              ) {
                return false
              }
              const nb = asRecord(a.nativeApprovalBound)
              if (nb) {
                return (
                  nb.decisionOpened === true &&
                  nb.nativeRequestIdBound === true &&
                  nb.actionDigestBoundAndFormatted === true &&
                  nb.generationBound === true &&
                  nb.actionDigestSensitiveToArgs !== false
                )
              }
              return (
                (a.nativeRequestIdBound === true &&
                  a.sessionGenerationBound === true &&
                  a.actionDigestBound === true) ||
                a.decisionBound === true
              )
            },
          },
          {
            label: 'stale actionDigest rejected with CONFLICT',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.staleConflict)
              if (a?.staleDigestConflict === false || a?.staleDigestRejected === false) return false
              if (sc) {
                return (
                  sc.staleDigestConflict === true &&
                  sc.sideEffectsOnConflict === 0 &&
                  sc.resolveRequestCallsOnConflict === 0
                )
              }
              return a?.staleDigestConflict === true || a?.staleDigestRejected === true
            },
          },
          {
            label: 'exact digest approval applied',
            check: (m) => {
              const a = asRecord(m.actual)
              if (!a || a.exactApprovalApplied === false) return false
              if (a.bridgeAppliedCount !== undefined && !isSafeIntAtLeast(a.bridgeAppliedCount, 1)) {
                return false
              }
              if (a.fileContentMatches === false) return false
              const ao = asRecord(a.applyOnce)
              if (ao) {
                return (
                  ao.approvedDeliveries === 1 &&
                  ao.resolveRequestCalls === 1 &&
                  ao.replayIdempotent === true
                )
              }
              return (
                (isSafeIntAtLeast(a.bridgeAppliedCount, 1) && a.fileContentMatches === true) ||
                a.exactApprovalApplied === true
              )
            },
          },
          {
            label: 'cross-provider actionDigest alignment (RFC 8785 canonical JSON)',
            check: (m) => {
              const a = asRecord(m.actual)
              if (!a) return false
              if (a.crossProviderDigestAligned === false || a.actionDigestAligned === false) {
                return false
              }
              return a.crossProviderDigestAligned === true || a.actionDigestAligned === true
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'EXT-01': {
    criterion: 'Independent external provider and policy example packages over api-v1',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending EXT-01 evidence manifest',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'independent external provider package over @conductable/api-v1',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.externalProvider, a?.externalProviderVerified)
            },
          },
          {
            label: 'independent external policy package over @conductable/api-v1',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.externalPolicy, a?.externalPolicyVerified)
            },
          },
          {
            label: 'zero core package modifications or internal imports',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.zeroCoreImports, a?.zeroCoreImports)
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'EXT-02': {
    criterion: 'Independent external custom client example over authorized remote surface',
    command: 'pnpm test:contract',
    scope: 'w2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending EXT-02 evidence manifest',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'independent external custom client over authorized remote surface',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.customClient, a?.customClientVerified)
            },
          },
          {
            label: 'read-only UI projection over public @conductable/api-v1',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.uiProjection, a?.uiProjectionVerified)
            },
          },
          {
            label: 'unauthorized or revoked client requests rejected',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.unauthorizedRejected, a?.unauthorizedRejected)
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'INSTALL-01': {
    criterion: 'Clean-profile pack, install, activation, upgrade, and rollback on packaged Desktop host',
    command: 'pnpm test:install',
    scope: 'w2',
    allowedModes: REAL_MODES,
    defaultReason: 'pending packaged Desktop install/upgrade/rollback manifest (L4)',
  },
  'E01': {
    criterion: 'Provider install/reload/uninstall isolation without stopping other owners sessions',
    command: 'pnpm test:probes',
    scope: 'w2',
    allowedModes: STRICT_REAL_ONLY_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'owner input: D321 Claude re-login required before live three-provider E01 run (no manifest under artifacts/evidence/E01/)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'three live providers created (DSH, Codex, Claude)',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                a?.dshSessionCreated === true &&
                a?.codexSessionCreated === true &&
                a?.claudeSessionCreated === true
              )
            },
          },
          {
            label: 'provider reload/uninstall isolation without stopping other owners',
            check: (m) => {
              const a = asRecord(m.actual)
              return a?.providerReloadedOrUninstalled === true && a?.otherOwnersUnaffected === true
            },
          },
          {
            label: 'post-lifecycle turns completed across live providers',
            check: (m) => {
              const a = asRecord(m.actual)
              const turnsDone =
                a?.postLifecycleTurnsCompleted === true ||
                isSafeIntAtLeast(a?.postLifecycleTurnsCompleted, 1)
              const providersDone =
                a?.liveProvidersCompleted === true ||
                isSafeIntAtLeast(a?.liveProvidersCompleted, 3) ||
                hasAllThreeProviders(a?.liveProvidersCompleted)
              return turnsDone && providersDone
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'E02': {
    criterion: 'End-to-end active multi-harness communication without conductor relay',
    command: 'pnpm test:probes',
    scope: 'w2',
    allowedModes: STRICT_REAL_ONLY_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'owner input: D321 Claude re-login required before live three-provider E02 run (no manifest under artifacts/evidence/E02/)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'all three harnesses actively communicate (distinctHarnessSenders >= 3)',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                a?.allThreeHarnessesActive === true &&
                isSafeIntAtLeast(a?.distinctHarnessSenders, 3)
              )
            },
          },
          {
            label: 'zero conductor LLM relay',
            check: (m) => asRecord(m.actual)?.conductorRelayCount === 0,
          },
          {
            label: 'full three-harness ring delivered (DSH -> Codex -> Claude -> DSH)',
            check: (m) => {
              const a = asRecord(m.actual)
              const ringCountOk =
                a?.ringMessagesExchanged === true || isSafeIntAtLeast(a?.ringMessagesExchanged, 3)
              return (
                a?.dshToCodexDelivered === true &&
                a?.codexToClaudeDelivered === true &&
                a?.claudeToDshDelivered === true &&
                ringCountOk
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'E03': {
    criterion: 'End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting',
    command: 'pnpm test:e2e:fake',
    scope: 'w2',
    allowedModes: REAL_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'pending real E03 hierarchy manifest',
  },
  'E04': {
    criterion: 'End-to-end nested conductor escalation and two-human approval routing',
    command: 'pnpm test:e2e:fake',
    scope: 'w2',
    allowedModes: REAL_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'pending real E04 escalation manifest',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'nested conductor escalation preserving DecisionId',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(
                sc?.nestedConductorEscalation,
                a?.nestedConductorEscalated,
                a?.escalatedPreservingDecisionId,
              )
            },
          },
          {
            label: 'two-human domain-routed approval',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(
                sc?.twoHumanDomainRouting,
                a?.twoHumansDomainRouted,
                a?.twoHumanDomainRoutingVerified,
              )
            },
          },
          {
            label: 'negative security checks (plain-text, cross-domain, imposter, revoked endpoint blocked)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              const allFlagsTrue =
                a?.plainTextBlockedApproval === true &&
                a?.crossDomainBlocked === true &&
                a?.imposterBlocked === true &&
                a?.revokedEndpointBlocked === true
              const anyFlagFalse =
                a?.plainTextBlockedApproval === false ||
                a?.crossDomainBlocked === false ||
                a?.imposterBlocked === false ||
                a?.revokedEndpointBlocked === false
              return checkBooleanOrSubcriterion(
                sc?.securityBoundaries,
                anyFlagFalse ? false : allFlagsTrue ? true : undefined,
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'E04-channels': {
    criterion: 'Real Telegram and Discord channel adapters with two distinct human identities',
    command: 'pnpm test:smoke:channels',
    scope: 'w2',
    allowedModes: REAL_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'owner input: Telegram and Discord test bot credentials required before live channel smoke (L7)',
  },
  'E04-feishu': {
    criterion: 'Real Feishu/Lark channel adapter with distinct human identity and two-human routing (D315)',
    command: 'pnpm test:smoke:channels',
    scope: 'w2',
    allowedModes: REAL_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'owner input: Feishu/Lark test app credentials required before live channel smoke (L7, D315)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'distinct human routing and verified card callbacks',
            check: (m) => {
              const a = asRecord(m.actual)
              return a?.distinctHumanRoutingVerified === true && a?.cardCallbackVerified === true
            },
          },
          {
            label: 'group-impersonation refusal',
            check: (m) => asRecord(m.actual)?.groupImpersonationRefused === true,
          },
          {
            label: 'four-secret isolation',
            check: (m) => asRecord(m.actual)?.fourSecretIsolationVerified === true,
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'E05': {
    criterion: 'End-to-end host/provider crash recovery and safe reconciliation',
    command: 'pnpm test:probes',
    scope: 'w2',
    allowedModes: STRICT_REAL_ONLY_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'owner input: D321 Claude re-login required before live three-provider E05 recovery run (no manifest under artifacts/evidence/E05/)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: '6-stage startup recovery order verified',
            check: (m) => {
              const a = asRecord(m.actual)
              if (!Array.isArray(a?.observedOrder) || a?.recoveryOrderVerified !== true) return false
              const order = a.observedOrder
              return (
                order.length === EXPECTED_REC01_ORDER.length &&
                EXPECTED_REC01_ORDER.every((stage, idx) => order[idx] === stage)
              )
            },
          },
          {
            label: 'recovered domains (inbox, identity, tasks, decisions)',
            check: (m) => {
              const rd = asRecord(asRecord(m.actual)?.recoveredDomains)
              return (
                rd?.inbox === true &&
                rd?.identity === true &&
                rd?.tasks === true &&
                rd?.decisions === true
              )
            },
          },
          {
            label: 'named crash points with zero duplicate side effects',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                Array.isArray(a?.crashPoints) &&
                a.crashPoints.length >= 1 &&
                a.crashPoints.every((cp) => typeof cp === 'string' && cp.trim().length > 0) &&
                a?.duplicateSideEffects === 0 &&
                a?.noDuplicateSideEffects === true
              )
            },
          },
          {
            label: 'pending native approvals across DSH, Codex, and Claude safely reconciled',
            check: (m) => {
              const pna = asRecord(asRecord(m.actual)?.pendingNativeApprovals)
              const dsh = asRecord(pna?.dsh)
              const codex = asRecord(pna?.codex)
              const claude = asRecord(pna?.claude)
              const dshOk =
                typeof dsh?.outcome === 'string' &&
                PERMITTED_VOLATILE_APPROVAL_OUTCOMES.has(dsh.outcome) &&
                dsh?.staleReuseBlocked === true &&
                dsh?.sideEffectsAfterRestart === 0
              const codexOk =
                typeof codex?.outcome === 'string' &&
                PERMITTED_VOLATILE_APPROVAL_OUTCOMES.has(codex.outcome) &&
                codex?.decisionStatusAfterRestart === 'expired' &&
                codex?.staleReuseBlocked === true &&
                codex?.sideEffectsAfterRestart === 0
              let claudeOk = false
              if (claude?.outcome === 'correlated_resume') {
                claudeOk =
                  claude.correlated === true &&
                  claude.fileWrittenBeforeResume === false &&
                  claude.fileWrittenAfterResume === true
              } else if (claude?.outcome === 'expired_fail_safe') {
                claudeOk =
                  claude.fileWrittenBeforeResume === false &&
                  claude.fileWrittenAfterResume === false
              }
              return dshOk && codexOk && claudeOk
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'E06': {
    criterion: 'Personal and team organization templates with preserved user configuration',
    command: 'pnpm test:e2e:fake',
    scope: 'w2',
    allowedModes: REAL_MODES,
    requireLiveScenarioEligibility: true,
    defaultReason: 'pending E06 template and config retention manifest',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'personal default zero-setup mode',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.personalDefaultZeroSetup, a?.personalDefaultZeroSetup)
            },
          },
          {
            label: 'team template preview and apply',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.teamTemplatePreviewApply, a?.teamTemplatePreviewApply)
            },
          },
          {
            label: 'template reapply idempotency',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.templateReapplyIdempotent, a?.templateReapplyIdempotent)
            },
          },
          {
            label: 'user configuration edits preserved',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.templateUserEditsPreserved, a?.templateUserEditsPreserved)
            },
          },
          {
            label: 'explicit template conflict handling',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.templateConflictExplicit, a?.templateConflictExplicit)
            },
          },
          {
            label: 'third-party packed tarball extension lifecycle',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              return checkBooleanOrSubcriterion(sc?.thirdPartyTarballLifecycle, a?.thirdPartyTarballLifecycle)
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'E07': {
    criterion: 'Independent extension compatibility and API-range rejection across upgrades',
    command: 'pnpm test:compat',
    scope: 'w2',
    allowedModes: REAL_MODES,
    requireLiveScenarioEligibility: true,
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'frozen v1 extension runs unmodified (E07)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.upgradedCleanly === false) return false
              return checkBooleanOrSubcriterion(sc?.frozenV1Unmodified)
            },
          },
          {
            label: 'v1 and v2 extension coexistence (E07)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.upgradedCleanly === false) return false
              return checkBooleanOrSubcriterion(sc?.v1V2Coexistence)
            },
          },
          {
            label: 'incompatible API ranges refused (E07)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.upgradedCleanly === false) return false
              return checkBooleanOrSubcriterion(sc?.incompatibleRangeRefused)
            },
          },
          {
            label: 'upgrade preserves durable data and user patches (E07)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.upgradedCleanly === false) return false
              return checkBooleanOrSubcriterion(sc?.upgradePreservesDataAndPatches)
            },
          },
          {
            label: 'rollback restores previous version cleanly (E07)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.upgradedCleanly === false) return false
              return checkBooleanOrSubcriterion(sc?.rollbackRestoresPreviousVersion)
            },
          },
          {
            label: 'real DSH plugin install and upgrade verified (E07)',
            check: (m) => {
              const a = asRecord(m.actual)
              const sc = asRecord(a?.subCriteria)
              if (a?.upgradedCleanly === false) return false
              return checkBooleanOrSubcriterion(sc?.realDshPluginInstallUpgrade)
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
    additionalTestIds: [
      {
        testId: 'E07-compat',
        allowedModes: DETERMINISTIC_MODES,
        completenessCheck: (primaryDetails, companionDetails) =>
          evaluateSubcriteria(
            [
              {
                label: 'frozen v1 artifact loaded unchanged (isRealFrozenRc=true)',
                check: (m) => {
                  const a = asRecord(m.actual)
                  const sc = asRecord(a?.subcriteria)
                  return (
                    a?.isRealFrozenRc === true &&
                    a?.frozenV1UnmodifiedLoaded === true &&
                    sc?.['E07-compat.frozen-v1-unchanged'] === 'PASS'
                  )
                },
              },
              {
                label: 'v2 facade coexistence sharing registry, authz, and data',
                check: (m) => {
                  const a = asRecord(m.actual)
                  const sc = asRecord(a?.subcriteria)
                  return (
                    a?.v2FacadeCoexists === true &&
                    a?.sharedRegistryVerified === true &&
                    a?.sharedAuthorizationVerified === true &&
                    a?.sharedDataVerified === true &&
                    a?.v2ConsumerUnmodifiedLoaded === true &&
                    sc?.['E07-compat.v2-facade-coexistence'] === 'PASS'
                  )
                },
              },
              {
                label: 'incompatible v1 and v2 ranges refused with zero partial registration',
                check: (m) => {
                  const a = asRecord(m.actual)
                  const sc = asRecord(a?.subcriteria)
                  return (
                    a?.incompatibleV1Refused === true &&
                    a?.incompatibleV2Refused === true &&
                    a?.noPartialRegistration === true &&
                    sc?.['E07-compat.incompatible-version-refusal'] === 'PASS'
                  )
                },
              },
            ],
            [primaryDetails, ...companionDetails],
          ),
      },
    ],
    defaultReason: 'pending E07 frozen-RC extension upgrade manifest',
  },
}

/**
 * Ensures `E04-feishu` (owner decision D315) is present under `R06` in Wave-2 requirements
 * even if `requirements/R06.yaml` has not yet been updated.
 * @param {readonly { id: string, title: string, acceptanceTests: string[] }[]} requirements
 * @returns {Array<{ id: string, title: string, acceptanceTests: string[] }>}
 */
function withW2Requirements(requirements) {
  return requirements.map((req) => {
    if (req.id !== 'R06') return req
    if (req.acceptanceTests.includes('E04-feishu')) return req
    const nextTests = [...req.acceptanceTests]
    const chIdx = nextTests.indexOf('E04-channels')
    if (chIdx >= 0) {
      nextTests.splice(chIdx + 1, 0, 'E04-feishu')
    } else {
      nextTests.push('E04-feishu')
    }
    return { ...req, acceptanceTests: nextTests }
  })
}

/**
 * Counts `W2: PASS` and `W2: NOT_VERIFIED` rows in a rendered `W2-evidence.md` document.
 * @param {string} markdown
 * @returns {{ PASS: number, NOT_VERIFIED: number }}
 */
export function countW2EvidenceStatusesInMarkdown(markdown) {
  const counts = { PASS: 0, NOT_VERIFIED: 0 }
  for (const rawLine of String(markdown ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('|')) continue
    const cells = line
      .slice(1, line.endsWith('|') ? -1 : undefined)
      .split('|')
      .map((c) => c.trim())
    if (cells.length < 6) continue
    const statusCell = (cells[4] ?? '').replace(/^`|`$/g, '').trim()
    if (statusCell === 'W2: PASS') counts.PASS += 1
    else if (statusCell === 'W2: NOT_VERIFIED') counts.NOT_VERIFIED += 1
  }
  return counts
}

/**
 * Generates public-safe `docs/delivery/W2-evidence.md` and `evidence-index.md` for Wave 2.
 * Evaluates all 18 Wave-2 rows (including `E04-feishu`, D315) plus all carried M2 rows
 * under the exact same B1, clean-tree (`gitDirty=false`), same-commit, no-failed-run,
 * and per-row accepted-mode rules.
 * @param {{
 *   repoRoot: string,
 *   evidenceDir?: string,
 *   candidateSha?: string,
 *   acceptedCandidateShas?: readonly string[],
 *   candidateBranch?: string,
 *   requirements?: Array<{ id: string, title: string, acceptanceTests: string[] }>,
 *   tradeOffs?: Array<{ id: string, tradeOff: string, alternativeRejected: string, source: string }>,
 * }} opts
 */
export function generateW2Evidence({
  repoRoot,
  evidenceDir = join(repoRoot, 'artifacts/evidence'),
  candidateSha = 'unknown',
  acceptedCandidateShas: acceptedShasOverride,
  candidateBranch = 'integration/w2',
  requirements: requirementsOverride,
  tradeOffs: tradeOffsOverride,
}) {
  const rawReqs = requirementsOverride ?? parseRequirementsDir(join(repoRoot, 'requirements'))
  const requirements = withW2Requirements(rawReqs)
  const { entries, violations } = scanEvidenceDir(evidenceDir, 'artifacts/evidence')
  if (violations.length > 0) {
    throw new Error(`Evidence validation failed (${violations.length} violation(s)):\n- ${violations.join('\n- ')}`)
  }
  const byTestId = new Map(entries.map((e) => [e.testId, e]))
  const tradeOffs = tradeOffsOverride ?? parseTradeOffsFromAssumptions(repoRoot)
  const acceptedShas =
    Array.isArray(acceptedShasOverride) && acceptedShasOverride.length > 0
      ? [...acceptedShasOverride]
      : [candidateSha]

  const counts = { PASS: 0, NOT_VERIFIED: 0 }
  let rowCount = 0
  /** @type {Map<string, { testId: string, artifact: string, reason: string }>} */
  const notVerifiedByTestId = new Map()

  const lines = [
    '# Wave-2 Integration Candidate — Acceptance Evidence',
    '',
    `Generated deterministically by \`node tools/ic-build/cli.mjs --wave w2\` for \`${escapeCell(candidateBranch)}\`.`,
    '',
    '- Evidence index: [evidence-index.md](evidence-index.md)',
    '- Row states: `W2: PASS` | `W2: NOT_VERIFIED`',
    '- Per-row mode rule (spec p.36): live release-gate scenario criteria (`E01`, `E02`, `E05`) accept only `mode=real` with live credentials and on-disk regular `logFile`/`traceFile`; other live-harness and E2E/install criteria (`PROV-01..03`, `MSG-03`, `INSTALL-01`, `E03`, `E04`, `E04-channels`, `E04-feishu`, `E06`, `E07`) accept only `mode=real` (or `real-l3`) with live credentials; contract, security, and compatibility criteria (`ORG-*`, `AUTH-*`, `MSG-01`, `MSG-02`, `TASK-*`, `DEC-01..02`, `EXT-*`, `COMP-*`) accept only `mode=deterministic`; `DEC-03` accepts `mode=deterministic` or `mode=real` (`real-l3`); host-recovery criteria (`REC-01`, `REC-02`) accept `mode=scripted` or `mode=real` (`real-l3`). `mode=fake` is never accepted for `W2: PASS`.',
    '- Provenance and completeness rules: every `W2: PASS` requires a clean-tree manifest (`gitDirty=false`) whose `conductableCommit` matches the candidate (or an ancestor separated only by `docs/delivery/**` commits), zero same-commit `FAIL` runs for that test ID (any failed same-commit run forces `W2: NOT_VERIFIED` and cites the failed run), and affirmative sub-criterion coverage across eligible runs (partial coverage renders as `W2: NOT_VERIFIED` naming what is proven vs missing).',
    '',
  ]

  for (const req of requirements) {
    lines.push(`## ${req.id}: ${req.title}`)
    lines.push('')
    lines.push('| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const testId of req.acceptanceTests) {
      const meta = W2_ACCEPTANCE_TEST_META[testId] ?? {
        criterion: `${req.id} acceptance check (${testId})`,
        command: 'pnpm test',
        scope: 'w2',
        allowedModes: DETERMINISTIC_MODES,
        defaultReason: `no release-candidate manifest under artifacts/evidence/${testId}/`,
      }
      const allowedModes = Array.isArray(meta.allowedModes) ? meta.allowedModes : DETERMINISTIC_MODES
      const primaryTestId = typeof meta.evidenceTestId === 'string' ? meta.evidenceTestId : testId
      const evidence = byTestId.get(primaryTestId)
      const details = evidence
        ? readManifestDetails(evidenceDir, join(evidence.testId, evidence.latestRun, 'manifest.json'))
        : null
      const commandCell = details?.command || meta.command
      const additionalIds = Array.isArray(meta.additionalTestIds) ? meta.additionalTestIds : []
      const artifactPaths = []
      if (evidence) artifactPaths.push(`\`${escapeCell(evidence.path)}\``)
      for (const extraSpec of additionalIds) {
        const extraId = typeof extraSpec === 'string' ? extraSpec : extraSpec.testId
        const extraEv = byTestId.get(extraId)
        if (extraEv) artifactPaths.push(`\`${escapeCell(extraEv.path)}\``)
      }
      const artifactCell = artifactPaths.length > 0 ? artifactPaths.join(', ') : '—'

      let rowStatus = 'W2: NOT_VERIFIED'
      let note = ''

      if (evidence && evidence.status === 'PASS') {
        const manifestCommit = details?.commit || evidence.commit
        const manifestMode = details?.mode || 'unknown'
        const failedRuns = listSameCommitFailedRuns(evidenceDir, primaryTestId, acceptedShas)
        if (!commitsMatchAnyCandidate(manifestCommit, acceptedShas)) {
          note = `evidence commit ${manifestCommit.slice(0, 7) || 'unknown'} does not match candidate (mode=${manifestMode})`
        } else if (details?.gitDirty === true) {
          note = `evidence manifest recorded dirty working tree (gitDirty=true) at ${manifestCommit.slice(0, 7)}`
        } else if (details?.gitDirty !== false) {
          note = `evidence manifest missing clean-tree attestation (gitDirty!==false) at ${manifestCommit.slice(0, 7)}`
        } else if (failedRuns.length > 0) {
          note = `same-commit FAIL run(s) present (${failedRuns.map((r) => `\`${escapeCell(r)}\``).join(', ')}); latest run \`${escapeCell(evidence.latestRun)}\` cannot override a failed run at the same commit`
        } else if (!allowedModes.includes(manifestMode)) {
          note = `manifest mode "${manifestMode}" at ${manifestCommit.slice(0, 7)} is not in accepted modes [${allowedModes.join(', ')}] for ${testId}`
        } else if (
          meta.requireLiveScenarioEligibility &&
          checkLiveScenarioEligibility(details, join(evidenceDir, evidence.testId, evidence.latestRun))
        ) {
          note = checkLiveScenarioEligibility(details, join(evidenceDir, evidence.testId, evidence.latestRun))
        } else {
          const rawCompanions = listCompanionPassingRuns(evidenceDir, primaryTestId, evidence.latestRun, acceptedShas, allowedModes)
          const companions = meta.requireLiveScenarioEligibility
            ? rawCompanions.filter((c) => {
                const compDir = join(evidenceDir, primaryTestId, c.runId)
                const compDetails = readManifestDetails(evidenceDir, join(primaryTestId, c.runId, 'manifest.json'))
                return checkLiveScenarioEligibility(compDetails, compDir) === null
              })
            : rawCompanions
          const incompleteReason =
            typeof meta.completenessCheck === 'function' ? meta.completenessCheck(details, companions) : null
          if (incompleteReason) {
            note = incompleteReason
          } else {
            let additionalFailure = null
            const additionalNotes = []
            for (const extraSpec of additionalIds) {
              const extraId = typeof extraSpec === 'string' ? extraSpec : extraSpec.testId
              const extraAllowedModes =
                typeof extraSpec === 'object' && Array.isArray(extraSpec.allowedModes)
                  ? extraSpec.allowedModes
                  : allowedModes
              const extraCompletenessCheck =
                typeof extraSpec === 'object' && typeof extraSpec.completenessCheck === 'function'
                  ? extraSpec.completenessCheck
                  : null
              const extraEv = byTestId.get(extraId)
              const extraDetails = extraEv
                ? readManifestDetails(evidenceDir, join(extraEv.testId, extraEv.latestRun, 'manifest.json'))
                : null
              if (!extraEv || extraEv.status !== 'PASS') {
                additionalFailure = `companion test ID ${extraId} is ${extraEv?.status ?? 'missing'}`
                break
              }
              const extraCommit = extraDetails?.commit || extraEv.commit
              const extraMode = extraDetails?.mode || 'unknown'
              const extraFailed = listSameCommitFailedRuns(evidenceDir, extraId, acceptedShas)
              if (!commitsMatchAnyCandidate(extraCommit, acceptedShas)) {
                additionalFailure = `companion test ID ${extraId} commit ${extraCommit.slice(0, 7) || 'unknown'} does not match candidate`
                break
              }
              if (extraDetails?.gitDirty !== false) {
                additionalFailure = `companion test ID ${extraId} missing clean-tree attestation (gitDirty=${String(extraDetails?.gitDirty)})`
                break
              }
              if (!extraAllowedModes.includes(extraMode)) {
                additionalFailure = `companion test ID ${extraId} mode "${extraMode}" not in accepted modes [${extraAllowedModes.join(', ')}]`
                break
              }
              if (extraFailed.length > 0) {
                additionalFailure = `companion test ID ${extraId} has same-commit FAIL run(s): ${extraFailed.join(', ')}`
                break
              }
              if (extraCompletenessCheck) {
                const extraCompanions = listCompanionPassingRuns(
                  evidenceDir,
                  extraId,
                  extraEv.latestRun,
                  acceptedShas,
                  extraAllowedModes,
                )
                const extraIncomplete = extraCompletenessCheck(extraDetails, extraCompanions)
                if (extraIncomplete) {
                  additionalFailure = `companion test ID ${extraId} incomplete (${extraIncomplete})`
                  break
                }
              }
              additionalNotes.push(`${extraId} run \`${escapeCell(extraEv.latestRun)}\``)
            }
            if (additionalFailure) {
              note = additionalFailure
            } else {
              rowStatus = 'W2: PASS'
              const companionNote =
                companions.length > 0
                  ? `; companion runs: ${companions.map((c) => `\`${escapeCell(c.runId)}\``).join(', ')}`
                  : ''
              const citedNote =
                additionalNotes.length > 0 ? `; also cites ${additionalNotes.join(', ')}` : ''
              note = `run \`${escapeCell(evidence.latestRun)}\` (${escapeCell(manifestCommit.slice(0, 7))}, mode=${escapeCell(manifestMode)})${companionNote}${citedNote}`
            }
          }
        }
      } else if (evidence) {
        let reasonText = details?.reason ?? meta.defaultReason
        if (testId === 'REC-01' && /offline\s+sqlite\s+backup/i.test(reasonText)) {
          reasonText = reasonText.replace(
            /offline\s+sqlite\s+backup/gi,
            'test-harness SQLite file copy (product backup path unverified)',
          )
        }
        note =
          evidence.status === 'NOT_VERIFIED'
            ? reasonText
            : `manifest status=${evidence.status}: ${reasonText}`
      } else {
        note = meta.defaultReason
      }

      if (rowStatus === 'W2: PASS') counts.PASS += 1
      else {
        counts.NOT_VERIFIED += 1
        if (!notVerifiedByTestId.has(testId)) {
          notVerifiedByTestId.set(testId, { testId, artifact: artifactCell, reason: note })
        }
      }
      rowCount += 1

      lines.push(
        `| ${escapeCell(meta.criterion)} | \`${escapeCell(testId)}\` | \`${escapeCell(commandCell)}\` | ${artifactCell} | \`${escapeCell(rowStatus)}\` | ${escapeCell(note)} |`,
      )
    }
    lines.push('')
  }

  // Supplementary checks (never counted in R01–R08 PASS totals)
  const supplementaryRows = []
  /** @type {Array<{ check: string, artifact: string, status: string, notes: string }>} */
  const supplementarySummaries = []
  const comp02Supplementary = byTestId.get('COMP-02-SURFACE')
  if (comp02Supplementary) {
    const supDetails = readManifestDetails(
      evidenceDir,
      join(comp02Supplementary.testId, comp02Supplementary.latestRun, 'manifest.json'),
    )
    const supCommit = supDetails?.commit || comp02Supplementary.commit
    const supFailed = listSameCommitFailedRuns(evidenceDir, 'COMP-02-SURFACE', acceptedShas)
    const supActual = asRecord(supDetails?.actual)
    const isPackedSurface =
      supActual?.sourceMode === 'packed-tarball'
        ? supActual?.browserBundleVerified === true &&
          supActual?.dtsStrictBundlerVerified === true &&
          supActual?.deepImportsRejected === true
        : true
    const supCleanMatch =
      comp02Supplementary.status === 'PASS' &&
      commitsMatchAnyCandidate(supCommit, acceptedShas) &&
      supDetails?.gitDirty === false &&
      DETERMINISTIC_MODES.includes(supDetails?.mode || '') &&
      supFailed.length === 0 &&
      isPackedSurface
    const supStatus = supCleanMatch ? 'Supplementary: PASS' : 'Supplementary: NOT_VERIFIED'
    const supNote = supCleanMatch
      ? `run \`${escapeCell(comp02Supplementary.latestRun)}\` (${escapeCell(supCommit.slice(0, 7))}, mode=${escapeCell(supDetails?.mode || 'deterministic')}); informational only, not counted in R01–R08 PASS totals`
      : `informational only (status=${comp02Supplementary.status}, commit=${supCommit.slice(0, 7) || 'unknown'}, gitDirty=${String(supDetails?.gitDirty)})`
    const supCheck =
      'Public `@conductable/api-v1` packed-tarball browser safety, declaration portability, and deep-import rejection'
    supplementaryRows.push(
      `| ${supCheck} | \`${escapeCell(supDetails?.command || 'pnpm test:compat')}\` | \`${escapeCell(comp02Supplementary.path)}\` | \`${supStatus}\` | ${escapeCell(supNote)} |`,
    )
    supplementarySummaries.push({
      check: supCheck,
      artifact: `\`${escapeCell(comp02Supplementary.path)}\``,
      status: supStatus,
      notes: supNote,
    })
  }
  if (supplementaryRows.length > 0) {
    lines.push('## Supplementary checks (not counted in R01–R08 PASS totals)')
    lines.push('')
    lines.push('| Check | Command | Latest Artifact | Status | Notes |')
    lines.push('| --- | --- | --- | --- | --- |')
    lines.push(...supplementaryRows)
    lines.push('')
  }

  lines.push('## Known limits')
  lines.push('')
  lines.push('Trade-offs recorded in `docs/assumptions.md` and `docs/assumptions/L*.md`:')
  lines.push('')
  lines.push('| ID | Trade-off / Known Limit | Alternative Rejected | Source |')
  lines.push('| --- | --- | --- | --- |')
  if (tradeOffs.length === 0) {
    lines.push('| _none_ | — | — | — |')
  } else {
    for (const t of tradeOffs) {
      lines.push(
        `| \`${escapeCell(t.id)}\` | ${escapeCell(t.tradeOff)} | ${escapeCell(t.alternativeRejected)} | \`${escapeCell(t.source)}\` |`,
      )
    }
  }
  lines.push('')

  const markdown = lines.join('\n')
  const leakViolations = findPublicSafetyViolations(markdown)
  if (leakViolations.length > 0) {
    throw new Error(
      `Public-safety check failed for docs/delivery/W2-evidence.md:\n- ${leakViolations.join('\n- ')}`,
    )
  }

  const evidenceIndexMarkdown = renderEvidenceIndex(entries)
  const indexLeakViolations = findPublicSafetyViolations(evidenceIndexMarkdown)
  if (indexLeakViolations.length > 0) {
    throw new Error(
      `Public-safety check failed for docs/delivery/evidence-index.md:\n- ${indexLeakViolations.join('\n- ')}`,
    )
  }

  return {
    markdown,
    evidenceIndexMarkdown,
    counts,
    rowCount,
    tradeOffCount: tradeOffs.length,
    notVerifiedRows: [...notVerifiedByTestId.values()],
    supplementaryRows: supplementarySummaries,
  }
}

/**
 * Runs the Wave-2 Integration Candidate assembly workflow (`ic/w2-<yyyymmdd>` from `integration/w2`).
 * Never opens the PR itself; M2 `runIcBuild()` remains byte-identical.
 * @param {Parameters<typeof runIcBuild>[0]} [options]
 */
export function runW2IcBuild(options = {}) {
  return runIcBuild({
    ...options,
    wave: 'w2',
    integrationBranch: options.integrationBranch ?? 'integration/w2',
    generateEvidenceFn: generateW2Evidence,
    countStatusesFn: countW2EvidenceStatusesInMarkdown,
  })
}
