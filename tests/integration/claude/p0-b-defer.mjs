/**
 * P0-B.3 real probe: PreToolUse defer and cross-process resume linkage.
 *
 * Binds cross-process approval strictly to `(sessionId, toolUseId, toolName, actionDigest)` in
 * both resumed `PreToolUse` and `canUseTool` callbacks, and verifies exact target file/content.
 */
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  EXPECTED_BUNDLED_CLI_VERSION,
  assertAllChecksPassed,
  canonicalActionDigest,
  createDeferredApprovalGate,
  createInitialDeferHookPolicy,
} from './p0-b-policy.mjs'
import {
  PROBE_MODEL,
  REPO_ROOT,
  TMP_ROOT,
  assertNotDesignatedClaudeTestHome,
  loadPinnedSdk,
  prepareDisposableProbeEnv,
  stripAmbientAnthropicEnv,
  summarizeMessage,
  writeLine,
  writeTrace,
} from './p0-b-support.mjs'

/** Run P0-B.3: defer a Write via PreToolUse, then resume and approve by digest in a fresh child process. */
export async function runDeferRestartProbe(entryScriptPath, promoteTraces = false, providedEnv = null) {
  const { sdk } = await loadPinnedSdk()
  const ws = join(TMP_ROOT, `ws3-${Date.now()}`)
  mkdirSync(ws, { recursive: true })
  const deferFile = join(ws, 'deferred.txt')
  const fixturePolicy = createInitialDeferHookPolicy({
    workspaceRoot: ws,
    targetPath: 'deferred.txt',
    expectedContent: 'DEFERRED_OK',
  })
  const prepared = providedEnv ? null : prepareDisposableProbeEnv()
  const env = providedEnv ?? prepared.env
  assertNotDesignatedClaudeTestHome(env.CLAUDE_CONFIG_DIR)
  const trace = []
  try {
    writeLine('[P0-B.3] Part A: trigger PreToolUse defer on exact fixture Write')
    const partA = await runDeferTurn(sdk, ws, env, deferFile, fixturePolicy, trace)
    const fileExistedWhileDeferred = existsSync(deferFile)
    const deferred = partA.result?.deferred_tool_use ?? null
    const deferredDigest = deferred ? canonicalActionDigest(deferred.name, deferred.input ?? {}) : null
    const digestMatchesFixture =
      deferred?.name === 'Write' && deferredDigest === fixturePolicy.expectedDigest
    writeLine(
      `[P0-B.3] Part A done: sessionId=${partA.sessionId} terminal_reason=${partA.result?.terminal_reason} fileExisted=${fileExistedWhileDeferred}`,
    )

    const child =
      partA.sessionId && deferred?.id && digestMatchesFixture
        ? await spawnResumeChild(entryScriptPath, {
            ws,
            sessionId: partA.sessionId,
            toolUseId: deferred.id,
            toolName: 'Write',
            actionDigest: fixturePolicy.expectedDigest,
            env,
          })
        : { events: [], errorCode: 'DEFERRED_FIXTURE_MISMATCH' }
    for (const ev of child.events) trace.push(ev)
    if (child.errorCode) trace.push({ phase: 'child_resume_error', errorCode: child.errorCode })

    const fileExistsAfterResume = existsSync(deferFile)
    const fileContent = fileExistsAfterResume ? readFileSync(deferFile, 'utf8') : null
    trace.push({ phase: 'post_resume_verify', fileExistedWhileDeferred, fileExistsAfterResume, exactContent: fileContent === 'DEFERRED_OK' })

    const checks = evaluateDeferChecks(
      partA,
      deferred,
      fixturePolicy.expectedDigest,
      digestMatchesFixture,
      fileExistedWhileDeferred,
      child,
      fileContent,
    )
    assertAllChecksPassed('P0-B.3', checks)
    const tracePath = writeTrace('p0-b-3-defer-and-restart.jsonl', trace, [ws, REPO_ROOT], promoteTraces)
    writeLine(`[P0-B.3] Checks: ${JSON.stringify(checks)} | trace: ${tracePath}`)
    return { checks, tracePath }
  } finally {
    prepared?.dispose()
  }
}

/** Child-process entry point: resume a deferred session with digest-bound single-use approval gate. */
export async function runDeferredResumeChild(params) {
  const { sdk } = await loadPinnedSdk()
  const env = params.env ?? stripAmbientAnthropicEnv({ ...process.env })
  if (!env.CLAUDE_CONFIG_DIR) {
    throw new Error('runDeferredResumeChild requires inherited disposable CLAUDE_CONFIG_DIR from parent')
  }
  assertNotDesignatedClaudeTestHome(env.CLAUDE_CONFIG_DIR)
  const events = []
  const gate = createDeferredApprovalGate(params)

  const q = sdk.query({
    prompt: '',
    options: {
      cwd: params.ws,
      env,
      model: PROBE_MODEL,
      resume: params.sessionId,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user'],
      permissionMode: 'default',
      persistSession: true,
      maxTurns: 3,
      hooks: { PreToolUse: [{ hooks: [createResumeHook(params.sessionId, gate, events)] }] },
      canUseTool: createChildCanUseTool(params.sessionId, gate, events),
    },
  })
  for await (const msg of q) events.push({ phase: 'child_resume_msg', ...summarizeMessage(msg) })
  process.stdout.write(JSON.stringify(events))
}

async function runDeferTurn(sdk, ws, env, deferFile, fixturePolicy, trace) {
  let sessionId = null
  let cliVersion = null
  let preToolUseId = null
  let preToolDigest = null
  let result = null
  const hook = async (input, toolUseID) => {
    const toolInput = input.tool_input ?? {}
    const digest = canonicalActionDigest(input.tool_name, toolInput)
    const verdict = fixturePolicy.evaluate(input.tool_name, toolInput)
    trace.push({ phase: 'defer_preToolUse', tool_name: input.tool_name, toolUseID, actionDigest: digest, decision: verdict.decision, reason: verdict.reason })
    if (verdict.decision !== 'defer') {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: `Denied non-fixture action in P0-B.3: ${verdict.reason}`,
        },
      }
    }
    preToolUseId = toolUseID ?? null
    preToolDigest = digest
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'defer',
        permissionDecisionReason: 'Deferred exact fixture Write for cross-process approval',
      },
    }
  }
  const q = sdk.query({
    prompt: `Use the Write tool to create "${deferFile}" with content "DEFERRED_OK".`,
    options: {
      cwd: ws,
      env,
      model: PROBE_MODEL,
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      settingSources: ['user'],
      permissionMode: 'default',
      persistSession: true,
      maxTurns: 3,
      hooks: { PreToolUse: [{ hooks: [hook] }] },
      canUseTool: async () => ({ behavior: 'deny', message: 'Denied: Part A only defers exact fixture Write.' }),
    },
  })
  for await (const msg of q) {
    trace.push({ phase: 'defer_turn', ...summarizeMessage(msg) })
    if (msg.type === 'system' && msg.subtype === 'init') {
      sessionId = msg.session_id
      cliVersion = msg.claude_code_version ?? null
    }
    if (msg.type === 'result') result = msg
  }
  return { sessionId, cliVersion, preToolUseId, preToolDigest, result }
}

function createResumeHook(sessionId, gate, events) {
  return async (input, toolUseID) => {
    const check = gate.evaluatePreToolUse(sessionId, toolUseID ?? '', input.tool_name, input.tool_input ?? {})
    events.push({
      phase: 'child_resume_preToolUse',
      session_id: sessionId,
      tool_name: input.tool_name,
      toolUseID,
      actionDigest: canonicalActionDigest(input.tool_name, input.tool_input ?? {}),
      allowed: check.allowed,
      reason: check.reason,
    })
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: check.allowed ? 'allow' : 'deny',
        permissionDecisionReason: check.allowed
          ? 'Matched deferred (sessionId, toolUseId, toolName, actionDigest).'
          : `Rejected deferred resume: ${check.reason}`,
      },
    }
  }
}

function createChildCanUseTool(sessionId, gate, events) {
  return async (toolName, input, opts) => {
    const check = gate.evaluateCanUseTool(sessionId, opts.toolUseID, toolName, input ?? {})
    events.push({
      phase: 'child_resume_canUseTool',
      session_id: sessionId,
      toolName,
      toolUseID: opts.toolUseID,
      requestId: opts.requestId,
      allowed: check.allowed,
      reason: check.reason,
    })
    return check.allowed
      ? { behavior: 'allow' }
      : { behavior: 'deny', message: `Denied by conductable deferred gate: ${check.reason}` }
  }
}

function spawnResumeChild(entryScriptPath, params) {
  writeLine('[P0-B.3] Part B: spawning separate Node process to resume deferred tool call')
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [entryScriptPath, '--resume-child', params.ws, params.sessionId, params.toolUseId, params.toolName, params.actionDigest],
      { env: params.env, maxBuffer: 10 * 1024 * 1024 },
      (err, stdout) => {
        // Never write raw child stderr/stdout diagnostics into traces.
        if (err) {
          resolvePromise({ events: [], errorCode: 'CHILD_EXEC_FAILED' })
          return
        }
        try {
          resolvePromise({ events: JSON.parse(stdout), errorCode: null })
        } catch {
          resolvePromise({ events: [], errorCode: 'CHILD_PARSE_FAILED' })
        }
      },
    )
  })
}

function evaluateDeferChecks(
  partA,
  deferred,
  trustedFixtureDigest,
  digestMatchesFixture,
  fileExistedWhileDeferred,
  child,
  fileContent,
) {
  const childInit = child.events.find((e) => e.phase === 'child_resume_msg' && e.type === 'system' && e.subtype === 'init')
  const childPreTool = child.events.find((e) => e.phase === 'child_resume_preToolUse')
  return {
    bundledCliVersionMatched:
      partA.cliVersion === EXPECTED_BUNDLED_CLI_VERSION &&
      childInit?.claude_code_version === EXPECTED_BUNDLED_CLI_VERSION,
    deferredCleanly:
      partA.result?.terminal_reason === 'tool_deferred' &&
      Boolean(deferred?.id) &&
      deferred?.name === 'Write' &&
      !fileExistedWhileDeferred,
    deferredMatchesTrustedFixtureDigest:
      digestMatchesFixture &&
      Boolean(partA.preToolUseId && deferred?.id === partA.preToolUseId) &&
      partA.preToolDigest === trustedFixtureDigest,
    resumedSameSessionInChild: Boolean(childInit && !child.errorCode && childInit.session_id === partA.sessionId),
    sameActionDigestAcrossRestart: childPreTool?.allowed === true && childPreTool?.actionDigest === trustedFixtureDigest,
    exactFileWrittenAfterApproval: fileContent === 'DEFERRED_OK',
  }
}
