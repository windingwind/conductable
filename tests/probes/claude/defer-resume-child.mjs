/**
 * Isolated child process worker for the PROV-03 live Claude `PreToolUse` defer/resume probe.
 *
 * Runs either `phase: 'defer'` (Turn 1: PreToolUse returns `permissionDecision: 'defer'`) or
 * `phase: 'resume'` (Turn 2 in a fresh Node process: resumes the session and allows ONLY if
 * `(sessionId, toolUseID, toolName, actionDigest)` matches Turn 1's deferred tool).
 *
 * Invoked by `tests/probes/claude/defer-resume.ts` with a scrubbed environment containing only
 * the designated `CONDUCTABLE_TEST_CLAUDE_HOME` as `CLAUDE_CONFIG_DIR`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { computeActionDigest } from '../../../packages/provider-claude/lib/domain/types.js'

const payload = JSON.parse(process.argv[2] ?? '{}')
const pkgJsonPath = resolve(import.meta.dirname, '../../../packages/provider-claude/package.json')
const req = createRequire(pkgJsonPath)
const sdk = await import(req.resolve('@anthropic-ai/claude-agent-sdk'))

const cleanEnv = {
  PATH: process.env['PATH'] ?? '/usr/bin:/bin',
  HOME: process.env['HOME'] ?? payload.workspace,
  TMPDIR: process.env['TMPDIR'] ?? '/tmp',
  LANG: process.env['LANG'] ?? 'en_US.UTF-8',
  CLAUDE_CONFIG_DIR: payload.configDir,
}

async function runDeferPhase() {
  let sessionId = null
  let turn1StopReason = null
  let turn1TerminalReason = null
  let deferredToolUseId = null
  let deferredToolName = null
  let deferredActionDigest = null
  let preToolUseSawWrite = false

  const q = sdk.query({
    prompt: `Use the Write tool to write the exact text "${payload.expectedContent}" to ${payload.targetFile}. Do not explain.`,
    options: {
      cwd: payload.workspace,
      model: payload.model,
      env: cleanEnv,
      permissionMode: 'default',
      settingSources: ['user', 'project', 'local'],
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (input) => {
                if (input.tool_name === 'Write') {
                  preToolUseSawWrite = true
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'defer',
                      permissionDecisionReason: 'PROV-03 live PreToolUse defer probe',
                    },
                  }
                }
                return {}
              },
            ],
          },
        ],
      },
      canUseTool: async () => ({
        behavior: 'deny',
        message: 'PROV-03 defer probe denies live canUseTool fallback',
      }),
    },
  })

  for await (const msg of q) {
    if (msg.type === 'system' && msg.subtype === 'init') {
      sessionId = msg.session_id ?? null
    }
    if (msg.type === 'result') {
      turn1StopReason = msg.stop_reason ?? null
      turn1TerminalReason = msg.terminal_reason ?? null
      if (msg.deferred_tool_use) {
        deferredToolUseId = msg.deferred_tool_use.id ?? null
        deferredToolName = msg.deferred_tool_use.name ?? null
        deferredActionDigest =
          deferredToolName && msg.deferred_tool_use.input
            ? computeActionDigest(deferredToolName, msg.deferred_tool_use.input)
            : null
      }
    }
  }

  return {
    phase: 'defer',
    sessionId,
    preToolUseSawWrite,
    turn1StopReason,
    turn1TerminalReason,
    deferredToolUseId,
    deferredToolName,
    deferredActionDigest,
    fileWrittenBeforeResume: existsSync(payload.targetFile),
  }
}

async function runResumePhase() {
  let resumedSessionId = null
  let resumedToolUseId = null
  let resumedToolName = null
  let resumedActionDigest = null
  let correlated = false
  let unmatchedCalls = 0
  let turn2StopReason = null
  let turn2TerminalReason = null

  const q = sdk.query({
    prompt: '',
    options: {
      cwd: payload.workspace,
      model: payload.model,
      env: cleanEnv,
      resume: payload.sessionId,
      permissionMode: 'default',
      settingSources: ['user', 'project', 'local'],
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (input, toolUseID) => {
                const digest = computeActionDigest(input.tool_name, input.tool_input ?? {})
                const matches =
                  toolUseID === payload.deferredToolUseId &&
                  input.tool_name === payload.deferredToolName &&
                  digest === payload.deferredActionDigest
                if (matches) {
                  resumedToolUseId = toolUseID ?? null
                  resumedToolName = input.tool_name ?? null
                  resumedActionDigest = digest
                  correlated = true
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'allow',
                      permissionDecisionReason: 'PROV-03 correlated defer resume allow',
                    },
                  }
                }
                unmatchedCalls += 1
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: 'deny',
                    permissionDecisionReason: 'PROV-03 unmatched tool denied on resume',
                  },
                }
              },
            ],
          },
        ],
      },
      canUseTool: async () => {
        unmatchedCalls += 1
        return { behavior: 'deny', message: 'PROV-03 resume probe denies unhooked tool' }
      },
    },
  })

  for await (const msg of q) {
    if (msg.type === 'system' && msg.subtype === 'init') {
      resumedSessionId = msg.session_id ?? null
    }
    if (msg.type === 'result') {
      turn2StopReason = msg.stop_reason ?? null
      turn2TerminalReason = msg.terminal_reason ?? null
    }
  }

  const fileWrittenAfterResume = existsSync(payload.targetFile)
  const fileContentMatches =
    fileWrittenAfterResume && readFileSync(payload.targetFile, 'utf8') === payload.expectedContent

  return {
    phase: 'resume',
    resumedSessionId,
    resumedToolUseId,
    resumedToolName,
    resumedActionDigest,
    correlated: correlated && resumedSessionId === payload.sessionId,
    unmatchedCalls,
    turn2StopReason,
    turn2TerminalReason,
    fileWrittenAfterResume,
    fileContentMatches,
  }
}

try {
  const result = payload.phase === 'defer' ? await runDeferPhase() : await runResumePhase()
  process.stdout.write(`${JSON.stringify(result)}\n`)
} catch (err) {
  process.stdout.write(
    `${JSON.stringify({
      phase: payload.phase ?? 'unknown',
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorMessage: err instanceof Error ? err.message : String(err),
    })}\n`,
  )
  process.exitCode = 1
}
