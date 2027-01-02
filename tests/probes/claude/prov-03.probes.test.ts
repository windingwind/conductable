/**
 * L3 real-model Claude Code probes (`PROV-03`, R01/R03; owner directive §9).
 *
 * Covers: (1) interrupt with explicit SDK cancellation evidence, (2) multi-turn resume,
 * (3) native `canUseTool` approval round trip with parameter-digest binding, (4) real process
 * restart with `reserved -> created` ownership restoration, and (5) non-trivial memory after
 * real process restart. Missing credentials record `NOT_VERIFIED` (never `PASS`).
 */
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { asRequestId, type RequestId } from '../../../packages/api-v1/src/common/index.js'
import type { PendingRequest, RuntimeEventV1, SessionRef } from '../../../packages/api-v1/src/session/index.js'
import {
  computeActionDigest,
  createClaudeProvider,
  type ClaudeRuntimeProvider,
} from '../../../packages/provider-claude/src/index.js'
import {
  applyIsolatedClaudeProcessEnv,
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
  stripAmbientAnthropicEnv,
} from '../../integration/claude/p0-b-support.mjs'
import {
  evaluateDeferResumeObservation,
  runLiveDeferResumeProbe,
} from './defer-resume.js'
import { runLiveDecisionBridgeProbe } from './decision-bridge-probe.js'
import {
  CLAUDE_PROBE_MODEL,
  EvidenceValidationError,
  createEphemeralClaudeConfigDir,
  resolveClaudeProbeAuth,
  writeClaudeMissingCredentialsEvidence,
  writeClaudeProbeEvidence,
} from './evidence.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const TMP_ROOT = join(REPO_ROOT, 'artifacts', 'tmp', 'l3-claude-probes')
const RESTART_CHILD_PATH = resolve(import.meta.dirname, 'restart-child.mjs')
const PROBE_TIMEOUT_MS = 120_000

function makeProbeWorkspace(label: string): string {
  const dir = join(TMP_ROOT, `${label}-${Date.now()}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function resolveRunConfigDir(workspace: string, configDir: string | null): string {
  return configDir ?? createEphemeralClaudeConfigDir(workspace)
}

function makeProvider(workspace: string, configDir: string | null): ClaudeRuntimeProvider {
  return createClaudeProvider({
    configDir: resolveRunConfigDir(workspace, configDir),
    defaultWorkspace: { rootPath: workspace },
    model: CLAUDE_PROBE_MODEL,
    settingSources: ['user', 'project'],
    permissionMode: 'default',
  })
}

async function waitForIdle(provider: ClaudeRuntimeProvider, ref: SessionRef, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if ((await provider.snapshot(ref)).activity === 'idle') return
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Session ${ref.id} did not become idle within ${timeoutMs}ms`)
}

async function sendAndAwaitSettled(
  provider: ClaudeRuntimeProvider,
  ref: SessionRef,
  requestId: RequestId,
  content: string,
): Promise<{
  readonly accepted: boolean
  readonly settledOutcome: string | null
  readonly turnOutcome: string | null
}> {
  let settledOutcome: string | null = null
  let turnOutcome: string | null = null
  let resolveDone: (() => void) | null = null
  const done = new Promise<void>((r) => {
    resolveDone = r
  })
  const dispose = provider.subscribe((ev: RuntimeEventV1) => {
    if (ev.kind === 'turn.completed' && ev.sessionRef.id === ref.id) turnOutcome = ev.outcome
    if (ev.kind === 'command.settled' && ev.requestId === requestId) {
      settledOutcome = ev.outcome
      resolveDone?.()
      resolveDone = null
    }
  })
  try {
    const receipt = await provider.execute(ref, { kind: 'send', requestId, content })
    if (receipt.status !== 'accepted') return { accepted: false, settledOutcome: null, turnOutcome: null }
    await done
    return { accepted: true, settledOutcome, turnOutcome }
  } finally {
    dispose()
  }
}

function runRestartChild(payload: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const childEnv = stripAmbientAnthropicEnv({ ...process.env })
  if (typeof payload['configDir'] === 'string' && payload['configDir'].length > 0) {
    assertNotDesignatedClaudeTestHome(payload['configDir'])
    childEnv['CLAUDE_CONFIG_DIR'] = payload['configDir']
  } else {
    delete childEnv['CLAUDE_CONFIG_DIR']
  }
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [RESTART_CHILD_PATH, JSON.stringify(payload)],
      { cwd: REPO_ROOT, env: childEnv, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const line = stdout.trim().split('\n').at(-1) ?? ''
        try {
          resolvePromise(JSON.parse(line) as Record<string, unknown>)
        } catch {
          rejectPromise(err ?? new Error(`restart-child produced invalid JSON: ${stderr.slice(0, 200)}`))
        }
      },
    )
  })
}

function recordMissingCredentials(probeName: string): void {
  writeClaudeMissingCredentialsEvidence(probeName)
}

describe('PROV-03 L3 probe auth & evidence guards (deterministic)', () => {
  it('returns NOT_VERIFIED and derives no CLAUDE_CONFIG_DIR when HOME is empty and no explicit env is set', () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'claude-empty-home-'))
    const tmpEvidenceRoot = mkdtempSync(join(tmpdir(), 'claude-no-env-evidence-'))
    try {
      expect(resolveClaudeProbeAuth({ HOME: emptyHome })).toEqual({
        hasCredentials: false,
        configDir: null,
        authMode: 'none',
      })
      expect(resolveClaudeProbeAuth({ HOME: '' })).toEqual({
        hasCredentials: false,
        configDir: null,
        authMode: 'none',
      })
      const written = writeClaudeMissingCredentialsEvidence('no-env-guard', tmpEvidenceRoot)
      const manifest = JSON.parse(readFileSync(written.manifestPath, 'utf8')) as { status?: string }
      expect(manifest.status).toBe('NOT_VERIFIED')
    } finally {
      rmSync(emptyHome, { recursive: true, force: true })
      rmSync(tmpEvidenceRoot, { recursive: true, force: true })
    }
  })

  it('treats a fresh empty CONDUCTABLE_TEST_CLAUDE_HOME and empty JSON .credentials.json as unauthenticated (NOT_VERIFIED, never PASS)', () => {
    const emptyDir = mkdtempSync(join(tmpdir(), 'claude-empty-config-'))
    try {
      const auth = resolveClaudeProbeAuth({ CONDUCTABLE_TEST_CLAUDE_HOME: emptyDir })
      expect(auth).toEqual({ hasCredentials: false, configDir: null, authMode: 'none' })

      writeFileSync(join(emptyDir, '.credentials.json'), '{}\n', 'utf8')
      const emptyJsonAuth = resolveClaudeProbeAuth({ CONDUCTABLE_TEST_CLAUDE_HOME: emptyDir })
      expect(emptyJsonAuth).toEqual({ hasCredentials: false, configDir: null, authMode: 'none' })

      expect(() =>
        writeClaudeProbeEvidence({
          probeName: 'empty-dir-guard',
          status: 'PASS',
          authMode: emptyJsonAuth.authMode,
          expected: 'should fail',
          actual: 'should fail',
        }),
      ).toThrow(EvidenceValidationError)
    } finally {
      rmSync(emptyDir, { recursive: true, force: true })
    }
  })

  it('redacts emails, case-insensitive bearer tokens, and registered secrets in both manifest.json and trace.jsonl', () => {
    const tmpEvidenceRoot = mkdtempSync(join(tmpdir(), 'claude-evidence-redact-'))
    try {
      const sample = 'person@example.test bearer EXAMPLE_SENTINEL_TOKEN registered-sentinel'
      const written = writeClaudeProbeEvidence(
        {
          probeName: 'redaction-regression',
          status: 'PASS',
          authMode: 'config-dir',
          expected: 'redacted',
          actual: { note: sample },
          traceEvents: [{ phase: 'redact', note: sample }],
          rootDir: tmpEvidenceRoot,
        },
        ['registered-sentinel'],
      )
      const manifestRaw = readFileSync(written.manifestPath, 'utf8')
      const traceRaw = written.tracePath ? readFileSync(written.tracePath, 'utf8') : ''
      for (const content of [manifestRaw, traceRaw]) {
        expect(content).not.toContain('person@example.test')
        expect(content).not.toContain('EXAMPLE_SENTINEL_TOKEN')
        expect(content).not.toContain('registered-sentinel')
      }
      expect(written.tracePath).not.toBeNull()
    } finally {
      rmSync(tmpEvidenceRoot, { recursive: true, force: true })
    }
  })

  it('classifies defer/resume observations without assumptions (correlated_resume, expired_fail_safe, unsupported, failed)', async () => {
    const base = {
      sessionId: 'sess-1',
      preToolUseSawWrite: true,
      turn1StopReason: 'tool_deferred',
      turn1TerminalReason: 'tool_deferred',
      deferredToolUseId: 'toolu_1',
      deferredToolName: 'Write',
      deferredActionDigest: 'digest_1',
      fileWrittenBeforeResume: false,
      resumeAttempted: true,
      resumedSessionId: 'sess-1',
      resumedToolUseId: 'toolu_1',
      resumedToolName: 'Write',
      resumedActionDigest: 'digest_1',
      correlated: true,
      unmatchedCalls: 0,
      turn2StopReason: 'end_turn',
      turn2TerminalReason: 'completed',
      fileWrittenAfterResume: true,
      fileContentMatches: true,
    }

    const correlated = evaluateDeferResumeObservation(base)
    expect(correlated.outcome).toBe('correlated_resume')
    expect(correlated.supported).toBe(true)
    expect(correlated.status).toBe('PASS')

    const expiredFailSafe = evaluateDeferResumeObservation({
      ...base,
      resumedToolUseId: null,
      correlated: false,
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(expiredFailSafe.outcome).toBe('expired_fail_safe')
    expect(expiredFailSafe.supported).toBe(false)
    expect(expiredFailSafe.status).toBe('PASS')

    const unsupported = evaluateDeferResumeObservation({
      ...base,
      turn1StopReason: 'end_turn',
      turn1TerminalReason: 'tool_deferred_unavailable',
      deferredToolUseId: null,
      resumeAttempted: false,
      resumedSessionId: null,
      resumedToolUseId: null,
      correlated: false,
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(unsupported.outcome).toBe('unsupported')
    expect(unsupported.supported).toBe(false)
    expect(unsupported.status).toBe('NOT_VERIFIED')

    // Negative controls: skipped resume or missing resumedSessionId must NEVER pass as expired_fail_safe.
    const skippedResume = evaluateDeferResumeObservation({
      ...base,
      sessionId: null,
      resumeAttempted: false,
      resumedSessionId: null,
      resumedToolUseId: null,
      correlated: false,
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(skippedResume.status).toBe('NOT_VERIFIED')

    const nullResumedSession = evaluateDeferResumeObservation({
      ...base,
      resumedSessionId: null,
      resumedToolUseId: null,
      correlated: false,
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(nullResumedSession.status).toBe('NOT_VERIFIED')

    // Inconclusive Turn 2 stop reasons (tool_deferred, max_tokens) must be NOT_VERIFIED, never expired_fail_safe PASS.
    const reDeferredTurn2 = evaluateDeferResumeObservation({
      ...base,
      resumedToolUseId: null,
      resumedToolName: null,
      resumedActionDigest: null,
      correlated: false,
      turn2StopReason: 'tool_deferred',
      turn2TerminalReason: 'tool_deferred',
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(reDeferredTurn2.status).toBe('NOT_VERIFIED')

    const maxTokensTurn2 = evaluateDeferResumeObservation({
      ...base,
      resumedToolUseId: null,
      resumedToolName: null,
      resumedActionDigest: null,
      correlated: false,
      turn2StopReason: 'max_tokens',
      turn2TerminalReason: 'max_turns',
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(maxTokensTurn2.status).toBe('NOT_VERIFIED')

    // Mismatched resumed session_id or failed correlated execution must FAIL.
    const mismatchedSession = evaluateDeferResumeObservation({
      ...base,
      resumedSessionId: 'sess-other',
      correlated: false,
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(mismatchedSession.status).toBe('FAIL')

    const failedCorrelatedExec = evaluateDeferResumeObservation({
      ...base,
      correlated: true,
      fileWrittenAfterResume: false,
      fileContentMatches: false,
    })
    expect(failedCorrelatedExec.status).toBe('FAIL')

    const leakedExecution = evaluateDeferResumeObservation({
      ...base,
      fileWrittenBeforeResume: true,
    })
    expect(leakedExecution.outcome).toBe('failed')
    expect(leakedExecution.status).toBe('FAIL')

    // Verify actual resume PreToolUse hook decision denies missing or mismatched session_id even when tool/digest match.
    const childMod = (await import('./defer-resume-child.mjs')) as {
      decideResumePreToolUse(
        input: { session_id?: string; tool_name: string; tool_input: Record<string, unknown> },
        toolUseID: string,
        expected: {
          sessionId: string
          deferredToolUseId: string
          deferredToolName: string
          deferredActionDigest: string
        },
      ): Promise<{ allowed: boolean; hookOutput: { hookSpecificOutput: { permissionDecision: string } } }>
    }
    const toolInput = { file_path: '/tmp/a.txt', content: 'ok' }
    const digest = await computeActionDigest('Write', toolInput)
    const expected = {
      sessionId: 's1',
      deferredToolUseId: 'toolu_1',
      deferredToolName: 'Write',
      deferredActionDigest: digest,
    }
    const wrongSession = await childMod.decideResumePreToolUse(
      { session_id: 'other', tool_name: 'Write', tool_input: toolInput },
      'toolu_1',
      expected,
    )
    expect(wrongSession.allowed).toBe(false)
    expect(wrongSession.hookOutput.hookSpecificOutput.permissionDecision).toBe('deny')

    const missingSession = await childMod.decideResumePreToolUse(
      { tool_name: 'Write', tool_input: toolInput },
      'toolu_1',
      expected,
    )
    expect(missingSession.allowed).toBe(false)
    expect(missingSession.hookOutput.hookSpecificOutput.permissionDecision).toBe('deny')

    const exactMatch = await childMod.decideResumePreToolUse(
      { session_id: 's1', tool_name: 'Write', tool_input: toolInput },
      'toolu_1',
      expected,
    )
    expect(exactMatch.allowed).toBe(true)
    expect(exactMatch.hookOutput.hookSpecificOutput.permissionDecision).toBe('allow')
  })

  it('refuses to run with CLAUDE_CONFIG_DIR pointing at CONDUCTABLE_TEST_CLAUDE_HOME and clones only auth files to a disposable 0700 dir', () => {
    const fakeTestHome = mkdtempSync(join(tmpdir(), 'claude-test-home-guard-'))
    try {
      writeFileSync(join(fakeTestHome, '.credentials.json'), JSON.stringify({ accessToken: 'tok-guard' }), 'utf8')
      writeFileSync(join(fakeTestHome, 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/true' }), 'utf8')
      writeFileSync(join(fakeTestHome, 'conductable-pending-sessions.json'), '[]', 'utf8')
      mkdirSync(join(fakeTestHome, 'projects'), { recursive: true })
      writeFileSync(join(fakeTestHome, 'projects', 'old.jsonl'), '{}\n', 'utf8')

      const fakeEnv = { CONDUCTABLE_TEST_CLAUDE_HOME: fakeTestHome }
      expect(() => assertNotDesignatedClaudeTestHome(fakeTestHome, fakeEnv)).toThrow(/CONDUCTABLE_TEST_CLAUDE_HOME/)
      expect(() => assertNotDesignatedClaudeTestHome(join(fakeTestHome, 'sub'), fakeEnv)).toThrow(
        /CONDUCTABLE_TEST_CLAUDE_HOME/,
      )
      expect(() => applyIsolatedClaudeProcessEnv(fakeTestHome, fakeEnv)).toThrow(/CONDUCTABLE_TEST_CLAUDE_HOME/)

      const cloned = cloneClaudeAuthToDisposableConfigDir(fakeTestHome)
      try {
        expect(cloned.configDir).not.toBe(fakeTestHome)
        expect(cloned.configDir.startsWith(join(REPO_ROOT, 'artifacts', 'tmp'))).toBe(true)
        expect(() => assertNotDesignatedClaudeTestHome(cloned.configDir, fakeEnv)).not.toThrow()
        expect(existsSync(join(cloned.configDir, '.credentials.json'))).toBe(true)
        expect(existsSync(join(cloned.configDir, 'settings.json'))).toBe(true)
        expect(existsSync(join(cloned.configDir, 'conductable-pending-sessions.json'))).toBe(false)
        expect(existsSync(join(cloned.configDir, 'projects'))).toBe(false)
      } finally {
        cloned.dispose()
      }
      expect(existsSync(cloned.configDir)).toBe(false)
      expect(existsSync(join(fakeTestHome, '.credentials.json'))).toBe(true)
    } finally {
      rmSync(fakeTestHome, { recursive: true, force: true })
    }
  })
})

describe('PROV-03 L3 real Claude probes', () => {
  let restoreAmbientEnv: (() => void) | null = null
  let disposableAuth: { readonly configDir: string; dispose(): void } | null = null
  beforeEach(() => {
    const auth = resolveClaudeProbeAuth()
    if (auth.hasCredentials && auth.configDir) {
      disposableAuth = cloneClaudeAuthToDisposableConfigDir(auth.configDir)
      restoreAmbientEnv = applyIsolatedClaudeProcessEnv(disposableAuth.configDir)
    } else {
      disposableAuth = null
      restoreAmbientEnv = null
    }
  })
  afterEach(() => {
    restoreAmbientEnv?.()
    restoreAmbientEnv = null
    disposableAuth?.dispose()
    disposableAuth = null
  })

  it('interrupt: real in-flight turn yields explicit SDK cancellation evidence', async (ctx) => {
    const auth = resolveClaudeProbeAuth()
    if (!auth.hasCredentials) {
      recordMissingCredentials('interrupt')
      ctx.skip()
      return
    }
    const workspace = makeProbeWorkspace('interrupt')
    const provider = makeProvider(workspace, disposableAuth?.configDir ?? null)
    const trace: Record<string, unknown>[] = []
    let liveExecutionId: string | null = null
    let turnCompletedExecutionId: string | null = null
    let turnCompletedOutcome: string | null = null
    let armedForTargetSend = false
    let resolveRunning: (() => void) | null = null
    let resolveSettled: (() => void) | null = null
    const runningReady = new Promise<void>((r) => {
      resolveRunning = r
    })
    const settledDone = new Promise<void>((r) => {
      resolveSettled = r
    })
    const sendReqId = asRequestId('l3-int-send')

    const dispose = provider.subscribe((ev) => {
      if (!armedForTargetSend) return
      if (ev.kind === 'session.observed' && ev.observation.activity === 'running' && ev.observation.execution) {
        liveExecutionId = ev.observation.execution.nativeExecutionId
        resolveRunning?.()
        resolveRunning = null
      }
      if (ev.kind === 'turn.completed') {
        turnCompletedExecutionId = ev.execution.nativeExecutionId
        turnCompletedOutcome = ev.outcome
      }
      if (ev.kind === 'command.settled' && ev.requestId === sendReqId) {
        resolveSettled?.()
        resolveSettled = null
      }
    })
    try {
      const created = await provider.create({
        requestId: asRequestId('l3-int-create'),
        workspace: { rootPath: workspace },
        initialPrompt: 'Reply with ONLY READY.',
      })
      const ref = created.data?.sessionRef
      if (!ref) throw new Error('Expected sessionRef from create')
      await waitForIdle(provider, ref)

      armedForTargetSend = true
      const sendReceipt = await provider.execute(ref, {
        kind: 'send',
        requestId: sendReqId,
        content: 'Write a detailed 1500-word essay on the architecture of suspension bridges.',
      })
      expect(sendReceipt.status).toBe('accepted')
      await runningReady
      const intReceipt = await provider.execute(ref, { kind: 'interrupt', requestId: asRequestId('l3-int-cmd') })
      await settledDone

      const actual = {
        sendAccepted: sendReceipt.status === 'accepted',
        liveExecutionId,
        interruptReceiptStatus: intReceipt.status,
        turnCompletedExecutionId,
        turnCompletedOutcome,
      }
      trace.push({ phase: 'interrupt', ...actual })
      const passed =
        actual.sendAccepted &&
        actual.liveExecutionId !== null &&
        actual.interruptReceiptStatus === 'accepted' &&
        actual.turnCompletedExecutionId === actual.liveExecutionId &&
        actual.turnCompletedOutcome === 'interrupted'
      writeClaudeProbeEvidence({
        probeName: 'interrupt',
        status: passed ? 'PASS' : 'FAIL',
        authMode: auth.authMode,
        expected: 'Accepted interrupt settles exact liveExecutionId with explicit interrupted outcome',
        actual,
        traceEvents: trace,
      })
      expect(passed).toBe(true)
    } finally {
      dispose()
      provider.dispose()
      rmSync(workspace, { recursive: true, force: true })
    }
  }, PROBE_TIMEOUT_MS)

  it('resume: detaches and resumes pinned native session with persisted transcript growth', async (ctx) => {
    const auth = resolveClaudeProbeAuth()
    if (!auth.hasCredentials) {
      recordMissingCredentials('resume')
      ctx.skip()
      return
    }
    const workspace = makeProbeWorkspace('resume')
    const provider = makeProvider(workspace, disposableAuth?.configDir ?? null)
    try {
      const created = await provider.create({
        requestId: asRequestId('l3-res-create'),
        workspace: { rootPath: workspace },
        initialPrompt: 'Reply with ONLY TURN1_OK.',
      })
      const ref = created.data?.sessionRef
      if (!ref) throw new Error('Expected sessionRef')
      await waitForIdle(provider, ref)
      const beforeHistory = await provider.history(ref)
      const detachReceipt = await provider.execute(ref, { kind: 'detach', requestId: asRequestId('l3-res-detach') })
      const resumeReceipt = await provider.execute(ref, { kind: 'resume', requestId: asRequestId('l3-res-resume') })
      const turn2 = await sendAndAwaitSettled(provider, ref, asRequestId('l3-res-t2'), 'Reply with ONLY TURN2_OK.')
      const afterHistory = await provider.history(ref)
      const afterSnap = await provider.snapshot(ref)
      const turn1Survived = afterHistory.items.some((m) => m.role === 'assistant' && m.content.includes('TURN1_OK'))
      const sameNativeSession = afterSnap.ref.nativeId === ref.nativeId

      const actual = {
        detachStatus: detachReceipt.status,
        resumeStatus: resumeReceipt.status,
        turn2Accepted: turn2.accepted,
        turn2Settled: turn2.settledOutcome,
        historyBefore: beforeHistory.items.length,
        historyAfter: afterHistory.items.length,
        turn1Survived,
        sameNativeSession,
      }
      const passed =
        detachReceipt.status === 'accepted' &&
        resumeReceipt.status === 'accepted' &&
        turn2.accepted &&
        turn2.settledOutcome === 'completed' &&
        afterHistory.items.length > beforeHistory.items.length &&
        turn1Survived &&
        sameNativeSession
      writeClaudeProbeEvidence({
        probeName: 'resume',
        status: passed ? 'PASS' : 'FAIL',
        authMode: auth.authMode,
        expected: 'Detach + resume on pinned native UUID completes Turn 2 and grows persisted history',
        actual,
        traceEvents: [{ phase: 'resume', ...actual }],
      })
      expect(passed).toBe(true)
    } finally {
      provider.dispose()
      rmSync(workspace, { recursive: true, force: true })
    }
  }, PROBE_TIMEOUT_MS)

  it('native-approval: canUseTool approves only exact parameter-bound Write digest and denies mismatched Write', async (ctx) => {
    const auth = resolveClaudeProbeAuth()
    if (!auth.hasCredentials) {
      recordMissingCredentials('native-approval')
      ctx.skip()
      return
    }
    const workspace = makeProbeWorkspace('approval')
    const allowPath = join(workspace, 'approved.txt')
    const denyPath = join(workspace, 'denied.txt')
    const allowDigest = await computeActionDigest('Write', { file_path: allowPath, content: 'L3_ALLOW_OK' })
    const tamperedContentDigest = await computeActionDigest('Write', { file_path: allowPath, content: 'L3_TAMPERED_CONTENT' })
    const denyDigest = await computeActionDigest('Write', { file_path: denyPath, content: 'L3_DENY_ME' })
    const provider = makeProvider(workspace, disposableAuth?.configDir ?? null)
    const trace: Record<string, unknown>[] = []
    let allowedCount = 0
    let deniedCount = 0
    let tamperedRejectedBeforeWrite = false
    let allReceiptsAccepted = true
    let resolveIdx = 0

    const dispose = provider.subscribe((ev) => {
      if (ev.kind !== 'request.opened') return
      const req: PendingRequest = ev.request
      const isExactAllow = req.detail?.['toolName'] === 'Write' && req.actionDigest === allowDigest
      const isExactDeny = req.detail?.['toolName'] === 'Write' && req.actionDigest === denyDigest
      resolveIdx += 1
      const currentIdx = resolveIdx
      void (async () => {
        if (isExactAllow) {
          const tampered = await provider.execute(req.sessionRef, {
            kind: 'resolveRequest',
            requestId: asRequestId(`l3-app-tampered-${currentIdx}`),
            nativeRequestId: req.nativeRequestId,
            actionDigest: tamperedContentDigest,
            generation: req.generation,
            decision: { action: 'approve', reason: 'Must reject same-path changed-content digest' },
          })
          tamperedRejectedBeforeWrite =
            tampered.status === 'rejected' && tampered.error?.code === 'CONFLICT' && !existsSync(allowPath)
          trace.push({
            phase: 'resolveRequest_tampered_content',
            nativeRequestId: req.nativeRequestId,
            receiptStatus: tampered.status,
            errorCode: tampered.error?.code ?? null,
            fileAbsentBeforeResolve: !existsSync(allowPath),
          })
        }
        const receipt = await provider.execute(req.sessionRef, {
          kind: 'resolveRequest',
          requestId: asRequestId(`l3-app-resolve-${currentIdx}`),
          nativeRequestId: req.nativeRequestId,
          actionDigest: req.actionDigest,
          generation: req.generation,
          decision: isExactAllow
            ? { action: 'approve', reason: 'Exact fixture Write digest matched' }
            : { action: 'deny', reason: 'Parameter-bound approval denied' },
        })
        if (receipt.status !== 'accepted') allReceiptsAccepted = false
        else if (isExactAllow) allowedCount += 1
        else if (isExactDeny) deniedCount += 1
        trace.push({
          phase: 'resolveRequest',
          nativeRequestId: req.nativeRequestId,
          toolName: req.detail?.['toolName'] ?? null,
          matched: isExactAllow ? 'allow' : isExactDeny ? 'deny_expected' : 'deny_unexpected',
          receiptStatus: receipt.status,
        })
      })()
    })

    try {
      const created = await provider.create({
        requestId: asRequestId('l3-app-create'),
        workspace: { rootPath: workspace },
        initialPrompt: `Use the Write tool twice: first write exact content "L3_ALLOW_OK" to "${allowPath}", then write exact content "L3_DENY_ME" to "${denyPath}". Reply DONE when finished.`,
      })
      const ref = created.data?.sessionRef
      if (!ref) throw new Error('Expected sessionRef')
      await waitForIdle(provider, ref)
      const allowContent = existsSync(allowPath) ? readFileSync(allowPath, 'utf8') : null
      const denyExists = existsSync(denyPath)
      const actual = {
        allowedCount,
        deniedCount,
        tamperedRejectedBeforeWrite,
        allReceiptsAccepted,
        allowContentMatches: allowContent === 'L3_ALLOW_OK',
        denyExists,
      }
      const passed =
        allReceiptsAccepted &&
        tamperedRejectedBeforeWrite &&
        allowedCount >= 1 &&
        deniedCount >= 1 &&
        allowContent === 'L3_ALLOW_OK' &&
        !denyExists
      writeClaudeProbeEvidence({
        probeName: 'native-approval',
        status: passed ? 'PASS' : 'FAIL',
        authMode: auth.authMode,
        expected: 'Exact Write digest approved and written; mismatched Write denied and absent; all receipts accepted',
        actual,
        traceEvents: trace,
      })
      expect(passed).toBe(true)
    } finally {
      dispose()
      provider.dispose()
      rmSync(workspace, { recursive: true, force: true })
    }
  }, PROBE_TIMEOUT_MS)

  it('restart-reserved-to-created: real process restart restores reserved ownership and promotes to created on first turn', async (ctx) => {
    const auth = resolveClaudeProbeAuth()
    if (!auth.hasCredentials) {
      recordMissingCredentials('restart-reserved-to-created')
      ctx.skip()
      return
    }
    const workspace = makeProbeWorkspace('reserved-restart')
    const configDir = resolveRunConfigDir(workspace, disposableAuth?.configDir ?? null)
    const provider = makeProvider(workspace, configDir)
    try {
      const created = await provider.create({
        requestId: asRequestId('l3-resv-create'),
        workspace: { rootPath: workspace },
      })
      const ref = created.data?.sessionRef
      const initialState = created.data?.nativeState ?? null
      provider.dispose()
      if (!ref) throw new Error('Expected sessionRef from empty create')

      const childResult = await runRestartChild({
        mode: 'reserved-promote',
        configDir,
        workspace,
        model: CLAUDE_PROBE_MODEL,
        nativeId: ref.nativeId,
        sessionRefId: ref.id,
      })
      const actual = { initialState, ...childResult }
      const passed = initialState === 'reserved' && childResult['ok'] === true
      writeClaudeProbeEvidence({
        probeName: 'restart-reserved-to-created',
        status: passed ? 'PASS' : 'FAIL',
        authMode: auth.authMode,
        expected: 'Empty create returns reserved; fresh process restores reserved ownership and promotes to created on Turn 1',
        actual,
        traceEvents: [{ phase: 'restart-reserved-to-created', ...actual }],
      })
      expect(passed).toBe(true)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  }, PROBE_TIMEOUT_MS)

  it('memory-after-restart: recalls non-echoed Turn 1 secret in a fresh separate Node process', async (ctx) => {
    const auth = resolveClaudeProbeAuth()
    if (!auth.hasCredentials) {
      recordMissingCredentials('memory-after-restart')
      ctx.skip()
      return
    }
    const secret = `CW-${randomBytes(3).toString('hex').toUpperCase()}`
    const workspace = makeProbeWorkspace('memory-restart')
    const configDir = resolveRunConfigDir(workspace, disposableAuth?.configDir ?? null)
    const provider = makeProvider(workspace, configDir)
    try {
      const created = await provider.create({
        requestId: asRequestId('l3-mem-create'),
        workspace: { rootPath: workspace },
        initialPrompt: `Remember the exact recall codeword ${secret} for a later turn. Do NOT repeat the codeword in this reply; reply with ONLY the exact word STORED_OK.`,
      })
      const ref = created.data?.sessionRef
      if (!ref) throw new Error('Expected sessionRef')
      await waitForIdle(provider, ref)
      const turn1History = await provider.history(ref)
      const turn1Assistant = turn1History.items.filter((m) => m.role === 'assistant').map((m) => m.content).join('\n').trim()
      const turn1CompletedWithoutSecret = turn1Assistant.length > 0 && !turn1Assistant.includes(secret)
      provider.dispose()

      const childResult = await runRestartChild({
        mode: 'recall-after-restart',
        configDir,
        workspace,
        model: CLAUDE_PROBE_MODEL,
        nativeId: ref.nativeId,
        sessionRefId: ref.id,
      })
      const newReplies = Array.isArray(childResult['newAssistantReplies'])
        ? (childResult['newAssistantReplies'] as string[])
        : []
      const exactNewReplyMatch = newReplies.some((reply) => reply.trim() === secret)
      const { newAssistantReplies: _omitted, ...safeChildResult } = childResult
      const actual = { turn1CompletedWithoutSecret, exactNewReplyMatch, newReplyCount: newReplies.length, ...safeChildResult }
      const passed = turn1CompletedWithoutSecret && childResult['ok'] === true && exactNewReplyMatch
      writeClaudeProbeEvidence(
        {
          probeName: 'memory-after-restart',
          status: passed ? 'PASS' : 'FAIL',
          authMode: auth.authMode,
          expected: 'Turn 1 does not echo secret; fresh separate Node process rediscovers SessionRef and recalls secret',
          actual,
          traceEvents: [{ phase: 'memory-after-restart', ...actual }],
        },
        [secret],
      )
      expect(passed).toBe(true)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  }, PROBE_TIMEOUT_MS)

  it('defer-resume: holds PreToolUse defer across real process restart and records observed SDK behavior', async (ctx) => {
    const auth = resolveClaudeProbeAuth()
    if (!auth.hasCredentials || !auth.configDir) {
      recordMissingCredentials('defer-resume')
      ctx.skip()
      return
    }
    const workspace = makeProbeWorkspace('defer-resume')
    const expectedContent = `DEFER_RESUME_OK_${randomBytes(3).toString('hex').toUpperCase()}`
    try {
      const { observation, evaluation } = await runLiveDeferResumeProbe({
        configDir: auth.configDir,
        workspace,
        model: CLAUDE_PROBE_MODEL,
        expectedContent,
      })
      const actual = {
        deferResume: evaluation,
        observation,
      }
      writeClaudeProbeEvidence(
        {
          probeName: 'defer-resume',
          status: evaluation.status,
          authMode: auth.authMode,
          expected:
            'PreToolUse defer halts Turn 1 without executing; after real process restart, either resumes with exact (sessionId, toolUseID, toolName, actionDigest) correlation or expires safely without reuse',
          actual,
          traceEvents: [{ phase: 'defer-resume', deferResume: evaluation, observation }],
          notes: evaluation.observedBehavior,
        },
        [expectedContent],
      )
      if (evaluation.status === 'NOT_VERIFIED') {
        ctx.skip()
        return
      }
      expect(evaluation.status).toBe('PASS')
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  }, PROBE_TIMEOUT_MS)

  it('decision-bridge: routes real canUseTool approval through createClaudeDecisionBridge with digest fencing', async (ctx) => {
    const auth = resolveClaudeProbeAuth()
    if (!auth.hasCredentials || !auth.configDir) {
      recordMissingCredentials('decision-bridge')
      ctx.skip()
      return
    }
    const workspace = makeProbeWorkspace('decision-bridge')
    const expectedContent = `DEC_BRIDGE_OK_${randomBytes(3).toString('hex').toUpperCase()}`
    try {
      const result = await runLiveDecisionBridgeProbe({
        configDir: auth.configDir,
        workspace,
        model: CLAUDE_PROBE_MODEL,
        expectedContent,
      })
      writeClaudeProbeEvidence(
        {
          probeName: 'decision-bridge',
          status: result.passed ? 'PASS' : 'FAIL',
          authMode: auth.authMode,
          expected:
            'Real canUseTool request opens Decision (with in-process simulated coordination/approver) bound to (nativeRequestId, actionDigest, sessionGeneration); stale digest fails with CONFLICT; approved Decision applies and writes exact content',
          actual: result.actual,
          traceEvents: result.traceEvents,
        },
        [expectedContent],
      )
      expect(result.passed).toBe(true)
    } finally {
      rmSync(workspace, { recursive: true, force: true })
    }
  }, PROBE_TIMEOUT_MS)
})
