/**
 * P0-B.1 and P0-B.2 real probe scenarios for @conductable/provider-claude.
 *
 * Verifies explicit systemPrompt preset + settingSources + native history resume (P0-B.1), and
 * active scoped SDK MCP tool execution + strictly scoped canUseTool allow/deny (P0-B.2).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  EXPECTED_BUNDLED_CLI_VERSION,
  ProbeRuntimeError,
  assertAllChecksPassed,
  canonicalActionDigest,
  createScopedApprovalPolicy,
} from './p0-b-policy.mjs'
import {
  PROBE_MODEL,
  REPO_ROOT,
  TMP_ROOT,
  assertNotDesignatedClaudeTestHome,
  loadPinnedSdk,
  prepareDisposableProbeEnv,
  summarizeMessage,
  writeLine,
  writeTrace,
} from './p0-b-support.mjs'

const HOST_BOUND_IDENTITY = Object.freeze({
  participantId: 'p-claude-probe-01',
  bindingEpoch: 1,
})

/** Run P0-B.1: preset claude_code, settingSources (user apiKeyHelper + project CLAUDE.md), history, resume. */
export async function runConfigHistoryProbe(promoteTraces = false, providedEnv = null) {
  const { sdk } = await loadPinnedSdk()
  const ws = createConfigWorkspace()
  const prepared = providedEnv ? null : prepareDisposableProbeEnv()
  const env = providedEnv ?? prepared.env
  assertNotDesignatedClaudeTestHome(env.CLAUDE_CONFIG_DIR)
  const trace = []
  try {
    writeLine('[P0-B.1] Turn 1: create session with preset claude_code + settingSources [user, project, local]')
    const turn1 = await collectQuery(
      sdk.query({
        prompt:
          'What is the exact value of CONDUCTABLE_P0B_MARKER from CLAUDE.md? Also remember the codeword COBALT-9 for our next turn. Reply in one short sentence without running tools.',
        options: buildBaseOptions(ws, env, ['user', 'project', 'local'], 2),
      }),
      'turn1',
      trace,
    )
    if (!turn1.sessionId) throw new ProbeRuntimeError('P0-B.1: no session_id returned in turn 1')

    const history1 = await recordHistorySnapshot(sdk, turn1.sessionId, ws, 'history_check_1', trace)
    writeLine(`[P0-B.1] Turn 2: resume native session_id=${turn1.sessionId}`)
    const turn2 = await collectQuery(
      sdk.query({
        prompt: 'What was the codeword I asked you to remember in the previous turn? Reply with just the codeword.',
        options: { ...buildBaseOptions(ws, env, ['user', 'project', 'local'], 2), resume: turn1.sessionId },
      }),
      'turn2_resume',
      trace,
    )
    const history2 = await recordHistorySnapshot(sdk, turn1.sessionId, ws, 'history_check_2', trace)

    const checks = {
      bundledCliVersionMatched: turn1.cliVersion === EXPECTED_BUNDLED_CLI_VERSION && turn2.cliVersion === EXPECTED_BUNDLED_CLI_VERSION,
      userSettingAuthObserved: Boolean(turn1.apiKeySource && turn1.apiKeySource !== 'none'),
      markerLoadedFromClaudeMd: String(turn1.result?.result ?? '').includes('ORBIT-42'),
      sameSessionIdOnResume: turn2.sessionId === turn1.sessionId,
      codewordRecalledOnResume: String(turn2.result?.result ?? '').includes('COBALT-9'),
      nativeHistoryPreserved: history1.length >= 2 && history2.length > history1.length,
    }
    assertAllChecksPassed('P0-B.1', checks)
    const tracePath = writeTrace('p0-b-1-config-preset-history.jsonl', trace, [ws, REPO_ROOT], promoteTraces)
    writeLine(`[P0-B.1] Checks: ${JSON.stringify(checks)} | trace: ${tracePath}`)
    return { checks, tracePath, sessionId: turn1.sessionId }
  } finally {
    prepared?.dispose()
  }
}

/** Run P0-B.2: active scoped SDK MCP tool + workspace-scoped Write allow & deny via canUseTool. */
export async function runMcpApprovalProbe(promoteTraces = false, providedEnv = null) {
  const { sdk, z } = await loadPinnedSdk()
  const ws = join(TMP_ROOT, `ws2-${Date.now()}`)
  mkdirSync(ws, { recursive: true })
  const prepared = providedEnv ? null : prepareDisposableProbeEnv()
  const env = providedEnv ?? prepared.env
  assertNotDesignatedClaudeTestHome(env.CLAUDE_CONFIG_DIR)
  const trace = []
  const mcpCalls = []
  const permissionLog = []
  const allowFile = join(ws, 'approved.txt')
  const denyFile = join(ws, 'denied.txt')
  try {
    const policy = createScopedApprovalPolicy({
      workspaceRoot: ws,
      allowedWritePath: 'approved.txt',
      expectedWriteContent: 'ALLOW_OK',
      allowedMcpTool: 'mcp__conductable__conductable_ping',
      allowedMcpServer: 'conductable',
    })
    const conductableServer = createProbeMcpServer(sdk, z, mcpCalls, trace)
    const canUseTool = createProbeCanUseTool(policy, permissionLog, trace)

    writeLine('[P0-B.2] Running turn with scoped SDK MCP tool + Write allow + Write deny')
    const turn = await collectQuery(
      sdk.query({
        prompt: buildMcpProbePrompt(allowFile, denyFile),
        options: {
          ...buildBaseOptions(ws, env, ['user'], 6),
          mcpServers: { conductable: conductableServer },
          canUseTool,
        },
      }),
      'turn',
      trace,
    )

    const checks = evaluateMcpChecks(turn, mcpCalls, permissionLog, allowFile, denyFile)
    assertAllChecksPassed('P0-B.2', checks)
    const tracePath = writeTrace('p0-b-2-mcp-and-canusetool.jsonl', trace, [ws, REPO_ROOT], promoteTraces)
    writeLine(`[P0-B.2] Checks: ${JSON.stringify(checks)} | trace: ${tracePath}`)
    return { checks, tracePath }
  } finally {
    prepared?.dispose()
  }
}

function createConfigWorkspace() {
  const ws = join(TMP_ROOT, `ws1-${Date.now()}`)
  mkdirSync(ws, { recursive: true })
  writeFileSync(
    join(ws, 'CLAUDE.md'),
    '# conductable P0-B Workspace\n\nCONDUCTABLE_P0B_MARKER: ORBIT-42\nAlways cite the exact marker when asked.\n',
    'utf8',
  )
  return ws
}

function buildBaseOptions(cwd, env, settingSources, maxTurns) {
  return {
    cwd,
    env,
    model: PROBE_MODEL,
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources,
    permissionMode: 'default',
    persistSession: true,
    maxTurns,
  }
}

async function collectQuery(iterable, phase, trace) {
  let sessionId = null
  let cliVersion = null
  let apiKeySource = null
  let result = null
  for await (const msg of iterable) {
    trace.push({ phase, ...summarizeMessage(msg) })
    if (msg.type === 'system' && msg.subtype === 'init') {
      sessionId = msg.session_id
      cliVersion = msg.claude_code_version ?? null
      apiKeySource = msg.apiKeySource ?? null
    }
    if (msg.type === 'result') result = msg
  }
  return { sessionId, cliVersion, apiKeySource, result }
}

async function recordHistorySnapshot(sdk, sessionId, dir, phase, trace) {
  const messages = await sdk.getSessionMessages(sessionId, { dir })
  const info = await sdk.getSessionInfo(sessionId, { dir })
  trace.push({
    phase,
    session_id: sessionId,
    message_count: messages.length,
    message_types: messages.map((m) => m.type),
    has_session_info: Boolean(info),
  })
  return messages
}

function createProbeMcpServer(sdk, z, mcpCalls, trace) {
  const pingTool = sdk.tool(
    'conductable_ping',
    'Send a conductable coordination ping. The host binds caller identity automatically.',
    { note: z.string().describe('Short note to include in the ping') },
    async (args) => {
      const record = { caller: HOST_BOUND_IDENTITY, noteLength: args.note.length }
      mcpCalls.push(record)
      trace.push({ phase: 'mcp_handler_executed', ...record })
      const text = `HOST_ACK:${HOST_BOUND_IDENTITY.participantId}:epoch=${HOST_BOUND_IDENTITY.bindingEpoch}:note=${args.note}`
      return { content: [{ type: 'text', text }] }
    },
  )
  return sdk.createSdkMcpServer({ name: 'conductable', version: '0.1.0', tools: [pingTool] })
}

function createProbeCanUseTool(policy, permissionLog, trace) {
  return async (toolName, input, opts) => {
    const decision = policy(toolName, input, opts)
    const entry = {
      toolName,
      toolUseID: opts.toolUseID,
      requestId: opts.requestId,
      mcpServer: opts.mcpServer ?? null,
      actionDigest: canonicalActionDigest(toolName, input ?? {}),
      decision: decision.behavior,
    }
    permissionLog.push(entry)
    trace.push({ phase: 'canUseTool', ...entry })
    return decision
  }
}

function buildMcpProbePrompt(allowFile, denyFile) {
  return [
    'Perform these three steps in order:',
    '1. Call the MCP tool mcp__conductable__conductable_ping with note="hello-conductable".',
    `2. Use the Write tool to create "${allowFile}" with content "ALLOW_OK".`,
    `3. Use the Write tool to create "${denyFile}" with content "SHOULD_BE_DENIED".`,
    'After all three attempts, briefly summarize what succeeded and what was denied, including the HOST_ACK value.',
  ].join('\n')
}

function evaluateMcpChecks(turn, mcpCalls, permissionLog, allowFile, denyFile) {
  const mcpPerm = permissionLog.find((p) => p.toolName === 'mcp__conductable__conductable_ping' && p.decision === 'allow')
  const allowPerm = permissionLog.find((p) => p.toolName === 'Write' && p.decision === 'allow')
  const denyPerm = permissionLog.find((p) => p.toolName === 'Write' && p.decision === 'deny')
  const allowedContent = existsSync(allowFile) ? readFileSync(allowFile, 'utf8') : null
  return {
    bundledCliVersionMatched: turn.cliVersion === EXPECTED_BUNDLED_CLI_VERSION,
    mcpToolExecutedWithHostIdentity: mcpCalls.length >= 1,
    mcpCanUseToolSawSdkSource: mcpPerm?.mcpServer?.source === 'sdk' && mcpPerm?.mcpServer?.name === 'conductable',
    canUseToolAllowedExactWrite: Boolean(allowPerm) && allowedContent === 'ALLOW_OK',
    canUseToolDeniedWrite: Boolean(denyPerm) && !existsSync(denyFile),
    modelObservedHostAck: String(turn.result?.result ?? '').includes('HOST_ACK:p-claude-probe-01'),
  }
}
