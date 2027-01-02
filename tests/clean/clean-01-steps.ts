/**
 * CLEAN-01 (D326 §4, R08) step definitions, strict status reducer, and explicit stub builders.
 *
 * Every one of the 9 D326 §4 acceptance steps is represented as a first-class step descriptor.
 * Unimplemented steps MUST report `NOT_VERIFIED` naming their blocking `PI-*` item(s) — never `PASS`.
 * Aggregate `CLEAN-01` status is `PASS` only when all 9 steps return `PASS`.
 */

export type Clean01Status = 'PASS' | 'FAIL' | 'NOT_VERIFIED'

const VALID_CLEAN_01_STATUSES = new Set<Clean01Status>(['PASS', 'FAIL', 'NOT_VERIFIED'])

/** Exact 7 bundle-as-shipped assertion IDs required for Step 2 PASS (D326 P0). */
export const REQUIRED_BUNDLE_ASSERTION_IDS = [
  'session-tools-present',
  'agent-message-delivery',
  'task-report-delivered',
  'request-decision-works',
  'conductor-wake',
  'channel-inbound',
  'ui-reachable',
] as const

/** Core Cordis services that must be mounted for Step 1 install/boot PASS. */
export const REQUIRED_MOUNTED_SERVICES = [
  'conductableAccessV1',
  'conductableSessionV1',
  'conductableOrganizationV1',
  'conductableMessagingV1',
  'conductableCoordinationV1',
] as const

export const CLEAN_01_STEP_IDS = [
  'isolated-packaged-install',
  'ordinary-user-config-only',
  'native-ui-sessions',
  'org-and-cross-harness-messaging',
  'conductor-delegation-and-escalation',
  'multi-human-channels-and-isolation',
  'restart-and-in-doubt-safety',
  'third-party-extension-lifecycle',
  'record-versions-commits-hashes',
] as const

export type Clean01StepId = (typeof CLEAN_01_STEP_IDS)[number]

/** Static metadata for a D326 §4 acceptance step. */
export interface Clean01StepDescriptor {
  readonly stepNumber: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  readonly id: Clean01StepId
  readonly title: string
  readonly summary: string
  readonly defaultBlockingPi: readonly string[]
  readonly seam: string
}

/** Runtime outcome of a single CLEAN-01 step. */
export interface Clean01StepResult {
  readonly stepNumber: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
  readonly id: Clean01StepId
  readonly title: string
  readonly status: Clean01Status
  readonly blockingPi: readonly string[]
  readonly reason: string
  readonly seam: string
  readonly evidence?: Readonly<Record<string, unknown>>
}

/** Ordered catalog of all 9 D326 §4 CLEAN-01 acceptance steps. */
export const CLEAN_01_STEPS: readonly Clean01StepDescriptor[] = [
  {
    stepNumber: 1,
    id: 'isolated-packaged-install',
    title: 'Isolated data dir + unmodified packaged DSH Desktop + packed @conductable/bundle install',
    summary:
      'Verify official unmodified DSH Desktop .app, isolate DSH_HOME and Electron --user-data-dir under artifacts/tmp/, and install packed @conductable/bundle via L10 bundle-as-shipped harness.',
    defaultBlockingPi: ['PI-01'],
    seam: 'scripts/lib/install-gate.mjs + tests/host/ui/bundle-as-shipped-scenario.ts',
  },
  {
    stepNumber: 2,
    id: 'ordinary-user-config-only',
    title: 'Ordinary serializable user config and credentials only (zero injected JS callbacks)',
    summary:
      'Confirm the shipped bundle boots and satisfies all production wiring assertions with serializable YAML user config only and zero test-only JS callback injection.',
    defaultBlockingPi: ['PI-01', 'PI-02', 'PI-03'],
    seam: 'tests/host/ui/bundle-as-shipped-scenario.ts',
  },
  {
    stepNumber: 3,
    id: 'native-ui-sessions',
    title: 'Create DSH, Codex, and Claude Code sessions from native UI, inspect state, and resume',
    summary:
      'Drive session creation, real state inspection, and resume for DSH, Codex, and Claude Code through L4 example UI client and the PI-04 UI seam.',
    defaultBlockingPi: ['PI-04', 'PI-01'],
    seam: 'examples/custom-client (L4 UI client) + PI-04 UI seam',
  },
  {
    stepNumber: 4,
    id: 'org-and-cross-harness-messaging',
    title: 'Establish organization, management/reporting paths, and cross-harness active two-way messaging',
    summary:
      'Configure organization hierarchy and independent reporting paths, then verify active two-way communication across DSH, Codex, and Claude Code without Conductor relay.',
    defaultBlockingPi: ['PI-01', 'PI-03'],
    seam: 'packages/organization + packages/messaging + packages/agent-tools',
  },
  {
    stepNumber: 5,
    id: 'conductor-delegation-and-escalation',
    title: 'Conductor task delegation, routine decisions, and out-of-authority escalation',
    summary:
      'Exercise Conductor task delegation, result handling, routine decision resolution, and escalation of out-of-authority decisions to higher tiers and humans.',
    defaultBlockingPi: ['PI-01', 'PI-03'],
    seam: 'packages/conductor + packages/coordination',
  },
  {
    stepNumber: 6,
    id: 'multi-human-channels-and-isolation',
    title: 'Multi-human interaction and approvals across Telegram, Discord, and Feishu with permission isolation',
    summary:
      'Run multi-human interaction, pairing/commands, approvals, and permission-isolation checks across distinct channels via L7 guided channel-session.',
    defaultBlockingPi: ['PI-01', 'PI-06'],
    seam: 'tests/smoke/channel-session.mjs (L7 channel-session)',
  },
  {
    stepNumber: 7,
    id: 'restart-and-in-doubt-safety',
    title: 'Host restart continuity and zero replay of uncertain (in_doubt) operations',
    summary:
      'Restart the packaged Host and verify organization, task, message, execution, and approval state continuity without replaying uncertain (in_doubt) operations.',
    defaultBlockingPi: ['PI-01', 'PI-07'],
    seam: 'scripts/lib/install-gate.mjs + packages/coordination + packages/messaging',
  },
  {
    stepNumber: 8,
    id: 'third-party-extension-lifecycle',
    title: 'Independent third-party extension install, uninstall, and config preservation',
    summary:
      'Install an independent third-party provider/feature/tool extension without modifying core, then verify clean uninstall and user config preservation.',
    defaultBlockingPi: ['PI-05'],
    seam: 'examples/{provider,policy,custom-client} + PI-05 extension registry',
  },
  {
    stepNumber: 9,
    id: 'record-versions-commits-hashes',
    title: 'Record host, plugin, and provider versions, commits, artifact SHA-256 hashes, and manual evidence',
    summary:
      'Collect verified host/bundled-runtime versions, Conductable commit/dirty state, provider CLI versions, packed plugin tarball SHA-256 hashes, per-step results, and required manual evidence.',
    defaultBlockingPi: [],
    seam: 'scripts/lib/evidence.mjs + artifacts/evidence/CLEAN-01/',
  },
] as const

/** Looks up a CLEAN-01 step descriptor by step number (1..9). */
export function getClean01StepDescriptor(
  stepNumber: Clean01StepDescriptor['stepNumber'],
): Clean01StepDescriptor {
  const found = CLEAN_01_STEPS.find((s) => s.stepNumber === stepNumber)
  if (!found) {
    throw new Error(`Unknown CLEAN-01 step number: ${String(stepNumber)}`)
  }
  return found
}

/**
 * Builds an explicit `NOT_VERIFIED` stub result for an unimplemented D326 §4 step.
 * Refuses to emit a stub without at least one blocking `PI-*` item.
 */
export function buildUnimplementedStubResult(
  stepNumber: 3 | 4 | 5 | 6 | 7 | 8,
  detail: string,
  extraEvidence?: Readonly<Record<string, unknown>>,
): Clean01StepResult {
  const desc = getClean01StepDescriptor(stepNumber)
  if (desc.defaultBlockingPi.length === 0) {
    throw new Error(`Stub step ${stepNumber} (${desc.id}) must declare at least one blocking PI item`)
  }
  return {
    stepNumber: desc.stepNumber,
    id: desc.id,
    title: desc.title,
    status: 'NOT_VERIFIED',
    blockingPi: [...desc.defaultBlockingPi],
    reason: detail,
    seam: desc.seam,
    ...(extraEvidence !== undefined ? { evidence: extraEvidence } : {}),
  }
}

/**
 * Strict aggregate status reducer for CLEAN-01:
 * - Validates that all 9 steps (1..9) are present in order.
 * - Any `FAIL` -> `'FAIL'`.
 * - Any `NOT_VERIFIED` -> `'NOT_VERIFIED'`.
 * - Only all 9 `PASS` -> `'PASS'`.
 */
export function resolveClean01AggregateStatus(steps: readonly Clean01StepResult[]): Clean01Status {
  if (steps.length !== CLEAN_01_STEPS.length) {
    throw new Error(`Expected ${CLEAN_01_STEPS.length} CLEAN-01 steps, got ${steps.length}`)
  }
  for (let i = 0; i < CLEAN_01_STEPS.length; i++) {
    const expected = CLEAN_01_STEPS[i]
    const actual = steps[i]
    if (!expected || !actual || actual.stepNumber !== expected.stepNumber || actual.id !== expected.id) {
      throw new Error(
        `CLEAN-01 step order mismatch at index ${i}: expected ${expected?.stepNumber}:${expected?.id}, got ${actual?.stepNumber}:${actual?.id}`,
      )
    }
    if (!VALID_CLEAN_01_STATUSES.has(actual.status)) {
      throw new Error(`Invalid CLEAN-01 status for step ${actual.stepNumber} (${actual.id}): ${String(actual.status)}`)
    }
  }
  if (steps.some((s) => s.status === 'FAIL')) return 'FAIL'
  if (steps.some((s) => s.status === 'NOT_VERIFIED')) return 'NOT_VERIFIED'
  if (steps.every((s) => s.status === 'PASS')) return 'PASS'
  throw new Error('Unexpected CLEAN-01 step status combination')
}

/** Required manual evidence checklist items recorded in Step 9 (D326 §4). */
export const CLEAN_01_REQUIRED_MANUAL_EVIDENCE: readonly string[] = [
  'Redacted Desktop UI screenshots showing DSH, Codex, and Claude Code sessions created and resumed (Step 3)',
  'Redacted Telegram, Discord, and Feishu DM approval/command transcripts from two distinct human accounts (Step 6)',
  'Post-restart verification log confirming zero replayed in_doubt operations (Step 7)',
] as const
