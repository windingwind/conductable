/**
 * Shared helpers, isolated preflight guard, correlated turn-settlement waiter, history-continuity
 * verifier, live binding verifier, and bidirectional E02 ring validator for live E01/E02 probes.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  type RequestId,
  type ResultV1,
} from '../../../packages/api-v1/src/common/index.js'
import type { BindingRecordV1 } from '../../../packages/api-v1/src/organization/index.js'
import type {
  HistoryEntryV1,
  RuntimeEventV1,
  SessionId,
  SessionRef,
} from '../../../packages/api-v1/src/session/index.js'
import {
  TMP_ROOT,
  assertNotDesignatedClaudeTestHome,
  createEphemeralClaudeConfigDir,
  hasClaudeConfigAuth,
} from '../../integration/claude/p0-b-support.mjs'
import { getDshVersion } from '../../integration/support/index.js'
import { buildIsolatedCodexEnv, isReadableDirectory } from '../codex/codex-env-isolation.mjs'
import {
  findAmbientClaudeOverrideVars,
  hasUsableDshCredentials,
  type RingHopRecord,
} from '../ring/ring-preflight.js'
import {
  resolveIsolatedHarnessHome,
  type ProbeEvidenceManifest,
  type WrittenProbeEvidence,
} from '../support/index.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
export const DEFAULT_EVIDENCE_ROOT = join(REPO_ROOT, 'artifacts', 'evidence')
export const DEFAULT_CLAUDE_MODEL = 'claude-haiku-4-5-20251001'
export const PROBE_COMMAND =
  'CONDUCTABLE_TEST_DSH_HOME=<TEST_DSH_HOME> CONDUCTABLE_TEST_CODEX_HOME=<TEST_CODEX_HOME> CONDUCTABLE_TEST_CLAUDE_HOME=<TEST_CLAUDE_HOME> pnpm test:probes tests/probes/scenarios/e01-e02-live.probe.test.ts'

/** Recorded outcome for one live harness turn or lifecycle attempt. */
export interface LiveAttemptRecord {
  readonly step: string
  readonly harness: 'dsh' | 'codex' | 'claude' | 'session'
  readonly requestId: string
  readonly status: 'ok' | 'error'
  readonly elapsedMs: number
  readonly error?: string
}

/** Return value of `runLiveE01` / `runLiveE02`. */
export interface LiveScenarioRunResult {
  readonly testId: 'E01' | 'E02'
  readonly status: 'PASS' | 'NOT_VERIFIED' | 'FAIL'
  readonly releaseGateEligible: boolean
  readonly manifest: ProbeEvidenceManifest
  readonly written: WrittenProbeEvidence
  readonly attempts: readonly LiveAttemptRecord[]
}

/** Result of isolated preflight for all three test homes. */
export type IsolatedThreeHomePreflight =
  | {
      readonly ok: true
      readonly dshHome: string
      readonly codexHome: string
      readonly claudeHome: string
      readonly versions: Readonly<Record<string, string | null>>
    }
  | {
      readonly ok: false
      readonly reasons: readonly string[]
      readonly versions: Readonly<Record<string, string | null>>
    }

/** Validation summary for E02 forward + reverse ring hops (ADR-0008). */
export interface E02RingValidation {
  readonly ok: boolean
  readonly forwardSends: number
  readonly forwardReplies: number
  readonly reverseSends: number
  readonly reverseReplies: number
  readonly distinctHarnessSenders: number
  readonly allHopsReachedProcessed: boolean
  readonly allRecipientsReadInbox: boolean
  readonly reasons: readonly string[]
}

export const EXPECTED_FORWARD_EDGES: readonly (readonly ['dsh' | 'codex' | 'claude', 'dsh' | 'codex' | 'claude'])[] = [
  ['dsh', 'codex'],
  ['codex', 'claude'],
  ['claude', 'dsh'],
]

export const EXPECTED_REVERSE_EDGES: readonly (readonly ['dsh' | 'codex' | 'claude', 'dsh' | 'codex' | 'claude'])[] = [
  ['dsh', 'claude'],
  ['claude', 'codex'],
  ['codex', 'dsh'],
]

export function makeScratchDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

export function unwrapOk<T>(res: ResultV1<T>, label: string): T {
  if (!res.ok) throw new Error(`${label} failed: ${res.error.code} ${res.error.message}`)
  return res.value
}

export async function recordAttempt<T>(
  attempts: LiveAttemptRecord[],
  step: string,
  harness: LiveAttemptRecord['harness'],
  requestId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const started = Date.now()
  try {
    const value = await fn()
    attempts.push({ step, harness, requestId, status: 'ok', elapsedMs: Date.now() - started })
    return value
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    attempts.push({
      step,
      harness,
      requestId,
      status: 'error',
      elapsedMs: Date.now() - started,
      error: message,
    })
    throw err
  }
}

function runIsolatedCli(
  cmd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): { status: number | null; stdout: string; out: string } {
  const res = spawnSync(cmd, [...args], { env, encoding: 'utf8', timeout: 15_000 })
  const stdout = (res.stdout ?? '').trim()
  return { status: res.status, stdout, out: `${res.stdout ?? ''}${res.stderr ?? ''}`.trim() }
}

/**
 * Guards all three designated isolated homes BEFORE launching any CLI binary (`codex`, `claude`, `dsh`).
 * Missing/unreadable designations or ambient Claude overrides return `ok: false` with zero subprocess launches.
 */
export function preflightThreeHomesIsolated(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): IsolatedThreeHomePreflight {
  const reasons: string[] = []
  const ambientClaude = findAmbientClaudeOverrideVars(sourceEnv)
  if (ambientClaude.length > 0) {
    reasons.push(`Ambient Claude override vars must be unset: ${ambientClaude.join(', ')}`)
  }

  // Per owner decision D309, CONDUCTABLE_TEST_DSH_HOME is used strictly as a read-only
  // `.credentials.yaml` source copied 0600 into a disposable artifacts/tmp/ host (never booted in-place).
  const rawDshHome = sourceEnv['CONDUCTABLE_TEST_DSH_HOME']?.trim() ?? ''
  const dshHome = rawDshHome.length > 0 ? resolve(rawDshHome) : null
  const codexRes = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CODEX_HOME', 'codex', sourceEnv)
  const claudeRes = resolveIsolatedHarnessHome('CONDUCTABLE_TEST_CLAUDE_HOME', 'claude', sourceEnv)

  if (!dshHome) reasons.push('CONDUCTABLE_TEST_DSH_HOME is not set')
  else if (!isReadableDirectory(dshHome)) reasons.push('Unreadable CONDUCTABLE_TEST_DSH_HOME')
  if (!codexRes.ok) reasons.push(codexRes.reason)
  else if (!isReadableDirectory(codexRes.homeDir)) reasons.push('Unreadable CONDUCTABLE_TEST_CODEX_HOME')
  if (!claudeRes.ok) reasons.push(claudeRes.reason)
  else if (!isReadableDirectory(claudeRes.homeDir)) reasons.push('Unreadable CONDUCTABLE_TEST_CLAUDE_HOME')

  if (reasons.length > 0 || !dshHome || !codexRes.ok || !claudeRes.ok) {
    return { ok: false, reasons, versions: { dsh: null, codex: null, claude: null } }
  }

  // Only after all three designated homes exist and are readable do we invoke isolated CLIs.
  if (!hasUsableDshCredentials(dshHome)) {
    reasons.push('CONDUCTABLE_TEST_DSH_HOME lacks usable .credentials.yaml')
  }
  let dshVersion: string | null = null
  try {
    dshVersion = getDshVersion(sourceEnv['DSH_CLI'])
  } catch {
    reasons.push('DSH CLI version check failed')
  }

  const codexEnv = buildIsolatedCodexEnv(codexRes.homeDir, sourceEnv)
  const codexVerRes = runIsolatedCli('codex', ['--version'], codexEnv)
  const codexVersion = codexVerRes.status === 0 && codexVerRes.out ? codexVerRes.out.split(/\r?\n/)[0] ?? null : null
  if (!codexVersion) {
    reasons.push('codex CLI unavailable in isolated env')
  } else {
    const loginRes = runIsolatedCli('codex', ['login', 'status'], codexEnv)
    if (loginRes.status !== 0 || !/logged in/i.test(loginRes.out)) {
      reasons.push('CONDUCTABLE_TEST_CODEX_HOME is not logged in')
    }
  }

  const ephemeralClaudeParent = join(TMP_ROOT, 'ephemeral-config')
  let claudeVersion: string | null = null
  let ephemeralParentSafe = true
  try {
    assertNotDesignatedClaudeTestHome(ephemeralClaudeParent, sourceEnv)
  } catch (err) {
    ephemeralParentSafe = false
    reasons.push(err instanceof Error ? err.message : String(err))
  }
  if (ephemeralParentSafe) {
    const ephemeralClaudeDir = createEphemeralClaudeConfigDir(ephemeralClaudeParent)
    try {
      const claudeEnv: NodeJS.ProcessEnv = {
        PATH: sourceEnv['PATH'] ?? '/usr/bin:/bin',
        HOME: sourceEnv['HOME'] ?? ephemeralClaudeDir,
        ...(sourceEnv['USER'] ? { USER: sourceEnv['USER'] } : {}),
        ...(sourceEnv['LOGNAME'] ? { LOGNAME: sourceEnv['LOGNAME'] } : {}),
        ...(sourceEnv['TMPDIR'] ? { TMPDIR: sourceEnv['TMPDIR'] } : {}),
        ...(sourceEnv['LANG'] ? { LANG: sourceEnv['LANG'] } : {}),
        CLAUDE_CONFIG_DIR: ephemeralClaudeDir,
      }
      const claudeVerRes = runIsolatedCli('claude', ['--version'], claudeEnv)
      claudeVersion = claudeVerRes.status === 0 && claudeVerRes.out ? claudeVerRes.out.split(/\r?\n/)[0] ?? null : null
    } finally {
      rmSync(ephemeralClaudeDir, { recursive: true, force: true })
    }
    if (!claudeVersion) {
      reasons.push('claude CLI unavailable in isolated env')
    } else if (!hasClaudeConfigAuth(claudeRes.homeDir)) {
      reasons.push('CONDUCTABLE_TEST_CLAUDE_HOME has no usable auth credentials')
    }
  }

  const versions = { dsh: dshVersion, codex: codexVersion, claude: claudeVersion }
  if (reasons.length > 0) return { ok: false, reasons, versions }
  return {
    ok: true,
    dshHome,
    codexHome: codexRes.homeDir,
    claudeHome: claudeRes.homeDir,
    versions,
  }
}

function executionsMatch(
  expected: { readonly nativeExecutionId: string; readonly turnId?: string; readonly generation: number },
  actual: { readonly nativeExecutionId: string; readonly turnId?: string; readonly generation: number },
): boolean {
  if (expected.generation !== actual.generation) return false
  if (expected.nativeExecutionId !== actual.nativeExecutionId) return false
  if (expected.turnId !== undefined && actual.turnId !== undefined && expected.turnId !== actual.turnId) {
    return false
  }
  return true
}

/** Cancellable handle returned by `createSessionTurnWaiter`. */
export interface SessionTurnWaiter {
  readonly promise: Promise<{ readonly requestId: RequestId; readonly outcome: 'completed' }>
  cancel(): void
}

/**
 * Creates a cancellable waiter correlated to `(sessionId, requestId)` and, in `turn-completed`
 * mode (Codex), strictly correlated to `command.settled.execution` (`nativeExecutionId`, `turnId`,
 * `generation`) with early-turn buffering. Rejects non-completed outcomes and ignores unrelated
 * requests or unrelated turns on the same session.
 */
export function createSessionTurnWaiter(
  subscribe: (cb: (ev: RuntimeEventV1) => void) => () => void,
  params: {
    readonly sessionId: SessionId
    readonly requestId: RequestId
    readonly label: string
    readonly waitFor?: 'command-settled' | 'turn-completed'
    readonly timeoutMs?: number
  },
): SessionTurnWaiter {
  const timeoutMs = params.timeoutMs ?? 120_000
  const waitFor = params.waitFor ?? 'command-settled'
  let disposed = false
  let disposeSub: (() => void) | null = null
  let timer: ReturnType<typeof setTimeout> | null = null

  const cleanup = () => {
    if (disposed) return
    disposed = true
    if (timer) clearTimeout(timer)
    disposeSub?.()
  }

  const promise = new Promise<{ readonly requestId: RequestId; readonly outcome: 'completed' }>(
    (resolvePromise, rejectPromise) => {
      let targetExecution: {
        readonly nativeExecutionId: string
        readonly turnId?: string
        readonly generation: number
      } | null = null
      const bufferedTurns: Array<Extract<RuntimeEventV1, { readonly kind: 'turn.completed' }>> = []

      const settleFromTurn = (turnEv: Extract<RuntimeEventV1, { readonly kind: 'turn.completed' }>) => {
        cleanup()
        if (turnEv.outcome !== 'completed') {
          rejectPromise(new Error(`${params.label} turn completed with non-completed outcome=${turnEv.outcome}`))
          return
        }
        resolvePromise({ requestId: params.requestId, outcome: 'completed' })
      }

      timer = setTimeout(() => {
        cleanup()
        rejectPromise(new Error(`Timed out after ${timeoutMs}ms waiting for ${params.label}`))
      }, timeoutMs)

      disposeSub = subscribe((ev) => {
        if (disposed) return
        if (ev.kind === 'command.settled') {
          if (ev.requestId !== params.requestId) return
          if (ev.outcome !== 'completed') {
            cleanup()
            rejectPromise(
              new Error(
                `${params.label} settled with non-completed outcome=${ev.outcome}${ev.error ? ` (${ev.error.code})` : ''}`,
              ),
            )
            return
          }
          if (waitFor === 'command-settled') {
            cleanup()
            resolvePromise({ requestId: ev.requestId, outcome: 'completed' })
            return
          }
          if (!ev.execution) {
            cleanup()
            rejectPromise(new Error(`${params.label} command.settled missing execution reference for turn correlation`))
            return
          }
          targetExecution = ev.execution
          const earlyMatch = bufferedTurns.find((t) => executionsMatch(targetExecution!, t.execution))
          if (earlyMatch) settleFromTurn(earlyMatch)
          return
        }
        if (ev.kind === 'turn.completed' && ev.sessionRef.id === params.sessionId) {
          if (waitFor === 'command-settled') {
            if (ev.outcome !== 'completed') {
              cleanup()
              rejectPromise(new Error(`${params.label} turn completed with non-completed outcome=${ev.outcome}`))
            }
            return
          }
          if (!targetExecution) {
            bufferedTurns.push(ev)
            return
          }
          if (executionsMatch(targetExecution, ev.execution)) {
            settleFromTurn(ev)
          }
        }
      })
    },
  )

  // Prevent unhandledRejection if the caller cancels after an early failed/in-doubt settlement
  // (e.g. dispatch returned a rejected receipt or threw); awaiting `promise` still rejects normally.
  promise.catch(() => {})

  return { promise, cancel: cleanup }
}

/**
 * Verifies that reloaded session history preserves EVERY original entry ID and contains the
 * seeded unique marker (so equal-length unrelated replacement history fails). When `requireRecall`
 * is true, also asserts a post-reload entry recalled the unique marker.
 */
export function verifyRetainedHistoryContinuity(
  beforeItems: readonly HistoryEntryV1[],
  afterItems: readonly HistoryEntryV1[],
  uniqueMarker: string,
  options?: { readonly requireRecallAfterIds?: readonly string[] },
): { readonly ok: boolean; readonly reasons: readonly string[] } {
  const reasons: string[] = []
  if (beforeItems.length === 0) reasons.push('beforeItems is empty')
  const afterById = new Map(afterItems.map((i) => [i.id, i]))
  for (const prev of beforeItems) {
    if (!afterById.has(prev.id)) {
      reasons.push(`original history entry ${prev.id} missing after reload`)
    }
  }
  if (!afterItems.some((i) => i.content.includes(uniqueMarker))) {
    reasons.push(`unique marker ${uniqueMarker} missing from retained history`)
  }
  if (options?.requireRecallAfterIds) {
    const priorSet = new Set(options.requireRecallAfterIds)
    const recalled = afterItems.some(
      (i) => !priorSet.has(i.id) && i.role === 'assistant' && i.content.includes(uniqueMarker),
    )
    if (!recalled) {
      reasons.push(`post-reload assistant recall entry did not reproduce ${uniqueMarker}`)
    }
  }
  return { ok: reasons.length === 0, reasons }
}

/** Verifies that an active organization binding matches the exact canonical `<providerInstanceId>:<nativeId>` encoding. */
export function verifyLiveSessionBinding(
  bindings: readonly BindingRecordV1[],
  expectedSessionRef: SessionRef,
): { readonly ok: boolean; readonly matchedEndpointRef: string | null } {
  const expectedEndpointRef = `${expectedSessionRef.providerInstanceId}:${expectedSessionRef.nativeId}`
  const match = bindings.find((b) => b.status === 'active' && b.endpointRef === expectedEndpointRef)
  return { ok: Boolean(match), matchedEndpointRef: match?.endpointRef ?? null }
}

function isProcessedHop(h: RingHopRecord): boolean {
  return (
    h.observedStates.length === 3 &&
    h.observedStates[0] === 'accepted' &&
    h.observedStates[1] === 'delivered' &&
    h.observedStates[2] === 'processed'
  )
}

/**
 * Validates that E02 exercised BOTH forward and reverse rings (12 hops), exact parent linkage,
 * `accepted -> delivered -> processed` receipt states, and actual `conductable_inbox` reads by
 * every recipient (at least 4 reads per harness across 12 hops).
 */
export function evaluateE02RingHops(
  hops: readonly RingHopRecord[],
  inboxReadCounts: Readonly<Record<'dsh' | 'codex' | 'claude', number>>,
): E02RingValidation {
  const reasons: string[] = []
  const forwardSends = hops.filter((h) => h.direction === 'forward' && h.kind === 'send')
  const forwardReplies = hops.filter((h) => h.direction === 'forward' && h.kind === 'reply')
  const reverseSends = hops.filter((h) => h.direction === 'reverse' && h.kind === 'send')
  const reverseReplies = hops.filter((h) => h.direction === 'reverse' && h.kind === 'reply')
  const distinctHarnessSenders = new Set(hops.map((h) => h.from)).size
  const allHopsReachedProcessed = hops.length > 0 && hops.every(isProcessedHop)

  const checkDirection = (
    dir: 'forward' | 'reverse',
    edges: readonly (readonly ['dsh' | 'codex' | 'claude', 'dsh' | 'codex' | 'claude'])[],
    sends: readonly RingHopRecord[],
    replies: readonly RingHopRecord[],
  ) => {
    for (const [from, to] of edges) {
      const send = sends.find((h) => h.from === from && h.to === to && h.replyTo === null)
      if (!send) {
        reasons.push(`missing ${dir} send ${from}->${to}`)
        continue
      }
      if (!isProcessedHop(send)) reasons.push(`${dir} send ${from}->${to} did not reach processed`)
      const reply = replies.find((h) => h.from === to && h.to === from && h.replyTo === send.messageId)
      if (!reply) reasons.push(`missing ${dir} linked reply ${to}->${from} for ${send.messageId}`)
      else if (!isProcessedHop(reply)) reasons.push(`${dir} reply ${to}->${from} did not reach processed`)
    }
  }

  checkDirection('forward', EXPECTED_FORWARD_EDGES, forwardSends, forwardReplies)
  checkDirection('reverse', EXPECTED_REVERSE_EDGES, reverseSends, reverseReplies)
  if (distinctHarnessSenders !== 3) reasons.push(`expected 3 distinct harness senders, got ${distinctHarnessSenders}`)

  const recipientsByHarness: Record<'dsh' | 'codex' | 'claude', number> = { dsh: 0, codex: 0, claude: 0 }
  for (const h of hops) recipientsByHarness[h.to] += 1
  let allRecipientsReadInbox = true
  for (const harness of ['dsh', 'codex', 'claude'] as const) {
    const required = Math.max(1, recipientsByHarness[harness])
    if ((inboxReadCounts[harness] ?? 0) < required) {
      allRecipientsReadInbox = false
      reasons.push(`recipient ${harness} conductable_inbox reads=${inboxReadCounts[harness] ?? 0} < required ${required}`)
    }
  }

  return {
    ok: reasons.length === 0,
    forwardSends: forwardSends.length,
    forwardReplies: forwardReplies.length,
    reverseSends: reverseSends.length,
    reverseReplies: reverseReplies.length,
    distinctHarnessSenders,
    allHopsReachedProcessed,
    allRecipientsReadInbox,
    reasons,
  }
}
