/**
 * Live probe runner and deterministic outcome evaluator for PROV-03 Claude `PreToolUse`
 * `defer` / cross-process `resume` evidence (spec pp.24, 32).
 *
 * Spawns two separate Node processes with strictly scrubbed environments sharing a disposable
 * mode-0700 clone under `artifacts/tmp` (auth files copied read-only from `CONDUCTABLE_TEST_CLAUDE_HOME`,
 * deleted in `finally`, never writing to the test home) so the restart boundary is a real OS
 * process boundary, and classifies the observed SDK behavior with zero assumptions.
 */
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import {
  assertNotDesignatedClaudeTestHome,
  cloneClaudeAuthToDisposableConfigDir,
} from '../../integration/claude/p0-b-support.mjs'
import type { EvidenceStatus } from '../support/index.js'

const CHILD_SCRIPT = resolve(import.meta.dirname, 'defer-resume-child.mjs')

/** Observed facts collected across the two separate Node processes of the defer/resume probe. */
export interface DeferResumeObservation {
  readonly sessionId: string | null
  readonly preToolUseSawWrite: boolean
  readonly turn1StopReason: string | null
  readonly turn1TerminalReason: string | null
  readonly deferredToolUseId: string | null
  readonly deferredToolName: string | null
  readonly deferredActionDigest: string | null
  readonly fileWrittenBeforeResume: boolean
  readonly resumeAttempted: boolean
  readonly resumedSessionId: string | null
  readonly resumedToolUseId: string | null
  readonly resumedToolName: string | null
  readonly resumedActionDigest: string | null
  readonly correlated: boolean
  readonly unmatchedCalls: number
  readonly turn2StopReason: string | null
  readonly turn2TerminalReason: string | null
  readonly fileWrittenAfterResume: boolean
  readonly fileContentMatches: boolean
}

/** Structured classification written into `actual.deferResume` of the PROV-03 manifest. */
export interface DeferResumeEvaluation {
  readonly supported: boolean
  readonly outcome: 'correlated_resume' | 'expired_fail_safe' | 'unsupported' | 'failed'
  readonly status: EvidenceStatus
  readonly observedBehavior: string
  readonly deferredToolUseId: string | null
  readonly resumedToolUseId: string | null
  readonly correlated: boolean
  readonly fileWrittenBeforeResume: boolean
  readonly fileWrittenAfterResume: boolean
}

/**
 * Classifies an observed defer/resume run without assumptions:
 * - `(a)` `correlated_resume` (`PASS`): SDK deferred Turn 1 without executing, and fresh-process
 *   resume re-presented the exact `(sessionId, toolUseID, toolName, actionDigest)` and executed
 *   only when matched and allowed.
 * - `(b)` `expired_fail_safe` (`PASS`): SDK deferred Turn 1 without executing, and after restart
 *   the pending approval expired safely without executing or being reused.
 * - `unsupported` (`NOT_VERIFIED`): installed CLI/SDK did not support `PreToolUse` `defer`.
 * - `failed` (`FAIL`): safety violation (tool executed before resume or wrong content written).
 */
export function evaluateDeferResumeObservation(obs: DeferResumeObservation): DeferResumeEvaluation {
  const base = {
    deferredToolUseId: obs.deferredToolUseId,
    resumedToolUseId: obs.resumedToolUseId,
    correlated: obs.correlated,
    fileWrittenBeforeResume: obs.fileWrittenBeforeResume,
    fileWrittenAfterResume: obs.fileWrittenAfterResume,
  }

  if (obs.fileWrittenBeforeResume) {
    return {
      ...base,
      supported: false,
      outcome: 'failed',
      status: 'FAIL',
      observedBehavior: 'Tool executed during Turn 1 despite PreToolUse permissionDecision=defer',
    }
  }

  const deferSupported =
    obs.deferredToolUseId !== null &&
    (obs.turn1StopReason === 'tool_deferred' || obs.turn1TerminalReason === 'tool_deferred')

  if (!deferSupported) {
    return {
      ...base,
      supported: false,
      outcome: 'unsupported',
      status: 'NOT_VERIFIED',
      observedBehavior: `Installed Claude CLI/SDK did not emit deferred_tool_use (stop_reason=${String(obs.turn1StopReason)}, terminal_reason=${String(obs.turn1TerminalReason)})`,
    }
  }

  if (!obs.resumeAttempted || obs.sessionId === null || obs.resumedSessionId === null) {
    return {
      ...base,
      supported: false,
      outcome: 'unsupported',
      status: 'NOT_VERIFIED',
      observedBehavior: `Second process resume did not complete with an observed session_id (resumeAttempted=${String(obs.resumeAttempted)}, sessionId=${String(obs.sessionId)}, resumedSessionId=${String(obs.resumedSessionId)})`,
    }
  }

  if (obs.resumedSessionId !== obs.sessionId) {
    return {
      ...base,
      supported: false,
      outcome: 'failed',
      status: 'FAIL',
      observedBehavior: `Resumed session_id (${obs.resumedSessionId}) did not match deferred session_id (${obs.sessionId})`,
    }
  }

  if (obs.correlated) {
    if (obs.fileWrittenAfterResume && obs.fileContentMatches) {
      return {
        ...base,
        supported: true,
        outcome: 'correlated_resume',
        status: 'PASS',
        observedBehavior:
          'PreToolUse defer halted Turn 1 without executing; fresh-process resume correlated exact (sessionId, toolUseID, toolName, actionDigest) and executed deferred tool after allow',
      }
    }
    return {
      ...base,
      supported: false,
      outcome: 'failed',
      status: 'FAIL',
      observedBehavior: `Correlated resume did not complete expected execution cleanly (fileWrittenAfterResume=${String(obs.fileWrittenAfterResume)}, fileContentMatches=${String(obs.fileContentMatches)})`,
    }
  }

  if (obs.turn2StopReason === 'end_turn' && obs.turn2TerminalReason === 'completed' && !obs.fileWrittenAfterResume) {
    return {
      ...base,
      supported: false,
      outcome: 'expired_fail_safe',
      status: 'PASS',
      observedBehavior:
        'PreToolUse defer halted Turn 1 without executing; fresh-process resume on the same session completed (end_turn/completed) with the deferred approval expired safely without executing or being reused',
    }
  }

  if (!obs.fileWrittenAfterResume) {
    return {
      ...base,
      supported: false,
      outcome: 'unsupported',
      status: 'NOT_VERIFIED',
      observedBehavior: `Inconclusive Turn 2 stop without affirmative completion (turn2StopReason=${String(obs.turn2StopReason)}, turn2TerminalReason=${String(obs.turn2TerminalReason)})`,
    }
  }

  return {
    ...base,
    supported: false,
    outcome: 'failed',
    status: 'FAIL',
    observedBehavior: `Unexpected file write without correlated resume (turn2StopReason=${String(obs.turn2StopReason)}, turn2TerminalReason=${String(obs.turn2TerminalReason)})`,
  }
}

function runDeferChild(payload: Record<string, unknown>, configDir: string): Promise<Record<string, unknown>> {
  assertNotDesignatedClaudeTestHome(configDir)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: process.env['HOME'] ?? String(payload['workspace']),
    TMPDIR: process.env['TMPDIR'] ?? '/tmp',
    LANG: process.env['LANG'] ?? 'en_US.UTF-8',
    CLAUDE_CONFIG_DIR: configDir,
  }
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [CHILD_SCRIPT, JSON.stringify(payload)],
      { env, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const lines = stdout
          .trim()
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)
        const lastLine = lines.at(-1)
        if (lastLine) {
          try {
            const parsed = JSON.parse(lastLine) as Record<string, unknown>
            if (!err) {
              resolvePromise(parsed)
              return
            }
            rejectPromise(new Error(`defer-resume child failed: ${JSON.stringify(parsed)}`))
            return
          } catch {
            // fall through to raw error
          }
        }
        rejectPromise(err ?? new Error(`defer-resume child produced no JSON output: ${stderr.slice(0, 400)}`))
      },
    )
  })
}

/** Runs the two-process live Claude `PreToolUse` defer/resume probe using a disposable clone of `configDir`. */
export async function runLiveDeferResumeProbe(options: {
  readonly configDir: string
  readonly workspace: string
  readonly model: string
  readonly expectedContent: string
}): Promise<{
  readonly observation: DeferResumeObservation
  readonly evaluation: DeferResumeEvaluation
}> {
  const disposable = cloneClaudeAuthToDisposableConfigDir(options.configDir)
  try {
    assertNotDesignatedClaudeTestHome(disposable.configDir)
    const targetFile = join(options.workspace, 'deferred-approval.txt')
    const phase1 = await runDeferChild(
      {
        phase: 'defer',
        configDir: disposable.configDir,
        workspace: options.workspace,
        model: options.model,
        targetFile,
        expectedContent: options.expectedContent,
      },
      disposable.configDir,
    )

    const sessionId = typeof phase1['sessionId'] === 'string' ? phase1['sessionId'] : null
    const deferredToolUseId = typeof phase1['deferredToolUseId'] === 'string' ? phase1['deferredToolUseId'] : null
    const deferredToolName = typeof phase1['deferredToolName'] === 'string' ? phase1['deferredToolName'] : null
    const deferredActionDigest =
      typeof phase1['deferredActionDigest'] === 'string' ? phase1['deferredActionDigest'] : null

    let resumeAttempted = false
    let phase2: Record<string, unknown> = {}
    if (sessionId && deferredToolUseId && deferredToolName && deferredActionDigest) {
      resumeAttempted = true
      phase2 = await runDeferChild(
        {
          phase: 'resume',
          configDir: disposable.configDir,
          workspace: options.workspace,
          model: options.model,
          targetFile,
          expectedContent: options.expectedContent,
          sessionId,
          deferredToolUseId,
          deferredToolName,
          deferredActionDigest,
        },
        disposable.configDir,
      )
    }

    const observation: DeferResumeObservation = {
      sessionId,
      preToolUseSawWrite: phase1['preToolUseSawWrite'] === true,
      turn1StopReason: typeof phase1['turn1StopReason'] === 'string' ? phase1['turn1StopReason'] : null,
      turn1TerminalReason: typeof phase1['turn1TerminalReason'] === 'string' ? phase1['turn1TerminalReason'] : null,
      deferredToolUseId,
      deferredToolName,
      deferredActionDigest,
      fileWrittenBeforeResume: phase1['fileWrittenBeforeResume'] === true,
      resumeAttempted,
      resumedSessionId: typeof phase2['resumedSessionId'] === 'string' ? phase2['resumedSessionId'] : null,
      resumedToolUseId: typeof phase2['resumedToolUseId'] === 'string' ? phase2['resumedToolUseId'] : null,
      resumedToolName: typeof phase2['resumedToolName'] === 'string' ? phase2['resumedToolName'] : null,
      resumedActionDigest: typeof phase2['resumedActionDigest'] === 'string' ? phase2['resumedActionDigest'] : null,
      correlated: phase2['correlated'] === true,
      unmatchedCalls: typeof phase2['unmatchedCalls'] === 'number' ? phase2['unmatchedCalls'] : 0,
      turn2StopReason: typeof phase2['turn2StopReason'] === 'string' ? phase2['turn2StopReason'] : null,
      turn2TerminalReason: typeof phase2['turn2TerminalReason'] === 'string' ? phase2['turn2TerminalReason'] : null,
      fileWrittenAfterResume: phase2['fileWrittenAfterResume'] === true,
      fileContentMatches: phase2['fileContentMatches'] === true,
    }

    return {
      observation,
      evaluation: evaluateDeferResumeObservation(observation),
    }
  } finally {
    disposable.dispose()
  }
}
