/**
 * Real PROV-02 smoke driver for `@conductable/provider-codex` (`codex-cli 0.180.0`).
 *
 * Requires an explicit isolated test `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex`),
 * verifies the exact pinned CLI version before connecting, and exercises:
 * create, send, detach + resume, interrupt, and a real native approval round trip.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { asRequestId } from '../../packages/api-v1/lib/common/index.js'
import { asProviderInstanceId } from '../../packages/api-v1/lib/session/index.js'
import { CodexRuntimeProvider } from '../../packages/provider-codex/lib/index.js'

/** Requirement ID covered by this smoke driver. */
export const requirement = 'R01'

/** Acceptance test ID covered by this smoke driver. */
export const test = 'PROV-02'

const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'
const REPO_ROOT = resolve(import.meta.dirname, '../..')
const MCP_BRIDGE_PATH = resolve(REPO_ROOT, 'tests/integration/codex/p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/smoke-codex')
const LOG_DIR = resolve(WORK_DIR, 'logs')

class SmokeTimeoutError extends Error {
  code = 'SMOKE_TIMEOUT'

  constructor(message) {
    super(message)
    this.name = 'SmokeTimeoutError'
  }
}

function resolveDedicatedTestCodexHome() {
  const raw = process.env['CONDUCTABLE_TEST_CODEX_HOME']?.trim()
  if (!raw) return null
  const resolvedHome = resolve(raw)
  return resolvedHome === resolve(homedir(), '.codex') ? null : resolvedHome
}

function detectCodexCli(env) {
  try {
    const version = execFileSync('codex', ['--version'], { encoding: 'utf8', env }).trim()
    const status = spawnSync('codex', ['login', 'status'], { encoding: 'utf8', env })
    const login = `${status.stdout ?? ''} ${status.stderr ?? ''}`.trim()
    return { available: status.status === 0, version, login }
  } catch {
    return { available: false, version: 'unavailable', login: 'unavailable' }
  }
}

async function startSmokeBroker() {
  const token = randomBytes(24).toString('hex')
  let acceptedCalls = 0
  const server = createServer((req, res) => {
    const okAuth = req.headers.authorization === `Bearer ${token}`
    const body = okAuth
      ? JSON.stringify({ ok: true, status: 'accepted', messageId: `smoke-${++acceptedCalls}` })
      : JSON.stringify({ error: { code: 'FORBIDDEN', message: 'Invalid token' } })
    res.writeHead(okAuth ? 200 : 403, { 'content-type': 'application/json' })
    res.end(body)
  })
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', resolveListen)
  })
  const addr = server.address()
  return {
    url: `http://127.0.0.1:${addr.port}`,
    token,
    getAcceptedCalls: () => acceptedCalls,
    close: () => new Promise((done) => server.close(() => done())),
  }
}

function waitForEvent(provider, kind, predicate, timeoutMs = 90_000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      dispose()
      rejectPromise(new SmokeTimeoutError(`Timed out waiting for ${kind}`))
    }, timeoutMs)
    const dispose = provider.subscribe((ev) => {
      if (ev.kind !== kind || !predicate(ev)) return
      clearTimeout(timer)
      dispose()
      resolvePromise(ev)
    })
  })
}

async function exerciseResumeAndInterrupt(provider, ref) {
  const detachRes = await provider.execute(ref, { kind: 'detach', requestId: asRequestId(`smoke-detach-${Date.now()}`) })
  const resumeRes = await provider.execute(ref, { kind: 'resume', requestId: asRequestId(`smoke-resume-${Date.now()}`) })
  const donePromise = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
  const longSend = await provider.execute(ref, {
    kind: 'send',
    requestId: asRequestId(`smoke-long-${Date.now()}`),
    content: 'Write a 300-word essay about deterministic software engineering.',
  })
  const interruptRes = await provider.execute(ref, { kind: 'interrupt', requestId: asRequestId(`smoke-int-${Date.now()}`) })
  const done = await donePromise
  return {
    detachAccepted: detachRes.status === 'accepted',
    resumeAccepted: resumeRes.status === 'accepted',
    longSendAccepted: longSend.status === 'accepted',
    interruptAccepted: interruptRes.status === 'accepted',
    interruptOutcome: done.outcome,
  }
}

async function exerciseApprovalRoundTrip(provider, ref, getAcceptedCalls) {
  const approvalPromise = waitForEvent(
    provider,
    'request.opened',
    (e) =>
      e.request.sessionRef.id === ref.id &&
      e.request.detail?.['serverName'] === 'conductable' &&
      e.request.detail?.['toolName'] === 'conductable_send_message',
  )
  const donePromise = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
  await provider.execute(ref, {
    kind: 'send',
    requestId: asRequestId(`smoke-approve-send-${Date.now()}`),
    content: 'Call the MCP tool conductable_send_message with to="smoke-peer" and body="PROV02-APPROVE".',
  })
  const opened = await approvalPromise
  const resolved = await provider.execute(ref, {
    kind: 'resolveRequest',
    requestId: asRequestId(`smoke-resolve-${Date.now()}`),
    nativeRequestId: opened.request.nativeRequestId,
    actionDigest: opened.request.actionDigest,
    generation: opened.request.generation,
    decision: { action: 'approve', decisionId: 'smoke-dec-1' },
  })
  await donePromise
  return { approvalRoundTripAccepted: resolved.status === 'accepted', approvedToolCalls: getAcceptedCalls() }
}

/** Runs the real PROV-02 Codex smoke test in a dedicated test CODEX_HOME and returns a manifest result. */
export async function run() {
  const expected = {
    codexVersion: PINNED_CODEX_VERSION,
    createAccepted: true,
    nativeIdPreserved: true,
    turnOutcome: 'completed',
    resumeAccepted: true,
    interruptAccepted: true,
    approvalRoundTripAccepted: true,
    approvedToolCallsAtLeast: 1,
    historyEntriesAtLeast: 1,
    ownership: 'managed',
  }

  const testCodexHome = resolveDedicatedTestCodexHome()
  if (!testCodexHome) {
    return {
      status: 'BLOCKED',
      expected,
      actual: { testCodexHomeConfigured: false },
      versions: { node: process.version },
      notes: 'Set CONDUCTABLE_TEST_CODEX_HOME to a dedicated authenticated test Codex home (never ~/.codex)',
    }
  }

  const childEnv = { ...process.env, CODEX_HOME: testCodexHome }
  const cli = detectCodexCli(childEnv)
  if (!cli.available || !/logged in/i.test(cli.login)) {
    return {
      status: 'BLOCKED',
      expected,
      actual: { codexVersion: cli.version, loginStatus: cli.login },
      versions: { codexCli: cli.version, node: process.version },
      notes: 'Codex CLI missing or not logged in within CONDUCTABLE_TEST_CODEX_HOME',
    }
  }
  if (cli.version !== PINNED_CODEX_VERSION) {
    return {
      status: 'BLOCKED',
      expected,
      actual: { codexVersion: cli.version, pinnedVersion: PINNED_CODEX_VERSION },
      versions: { codexCli: cli.version, node: process.version },
      notes: `Observed Codex CLI version (${cli.version}) does not match pinned ${PINNED_CODEX_VERSION}`,
    }
  }

  mkdirSync(LOG_DIR, { recursive: true })
  const broker = await startSmokeBroker()
  const provider = new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId('codex:smoke-prov02'),
    runtimeVersion: cli.version,
    defaultCwd: WORK_DIR,
    spawnOptions: {
      cwd: WORK_DIR,
      env: childEnv,
      args: [
        '--log-dir', LOG_DIR,
        '-c', `mcp_servers.conductable.command="${process.execPath}"`,
        '-c', `mcp_servers.conductable.args=["${MCP_BRIDGE_PATH}"]`,
        '-c', `mcp_servers.conductable.env.CONDUCTABLE_BROKER_URL="${broker.url}"`,
        '-c', `mcp_servers.conductable.env.CONDUCTABLE_BINDING_TOKEN="${broker.token}"`,
      ],
    },
  })

  try {
    await provider.connect()
    const created = await provider.create({
      requestId: asRequestId(`smoke-create-${Date.now()}`),
      workspace: { rootPath: WORK_DIR },
      title: 'conductable prov-02 smoke',
    })
    const ref = created.data?.sessionRef
    if (created.status !== 'accepted' || !ref) {
      return { status: 'FAIL', expected, actual: { createStatus: created.status }, versions: { codexCli: cli.version, node: process.version } }
    }

    const done1 = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
    const sent = await provider.execute(ref, {
      kind: 'send',
      requestId: asRequestId(`smoke-send-${Date.now()}`),
      content: 'Reply with exactly: PROV02-OK. Do not call any tool.',
    })
    const completed1 = await done1
    const resumeInt = await exerciseResumeAndInterrupt(provider, ref)
    const approval = await exerciseApprovalRoundTrip(provider, ref, broker.getAcceptedCalls)
    const snap = await provider.snapshot(ref)
    const hist = await provider.history(ref)

    const actual = {
      codexVersion: cli.version,
      createAccepted: created.status === 'accepted',
      sendAccepted: sent.status === 'accepted',
      nativeIdPreserved: snap.ref.nativeId === ref.nativeId && ref.nativeId.length > 0,
      turnOutcome: completed1.outcome,
      ...resumeInt,
      ...approval,
      historyEntriesCount: hist.items.length,
      ownership: snap.ownership,
    }
    const ok =
      actual.codexVersion === PINNED_CODEX_VERSION &&
      actual.createAccepted &&
      actual.sendAccepted &&
      actual.nativeIdPreserved &&
      actual.turnOutcome === 'completed' &&
      actual.resumeAccepted &&
      actual.interruptAccepted &&
      actual.approvalRoundTripAccepted &&
      actual.approvedToolCalls >= 1 &&
      actual.historyEntriesCount >= 1 &&
      actual.ownership === 'managed'

    return {
      status: ok ? 'PASS' : 'FAIL',
      expected,
      actual,
      versions: { codexCli: cli.version, node: process.version },
      environment: { platform: process.platform, arch: process.arch, isolatedWorkDir: 'artifacts/tmp/smoke-codex', dedicatedCodexHome: true },
      trace: ['fixtures/traces/codex/0.180.0/p0-a-active-comms.jsonl', 'fixtures/traces/codex/0.180.0/p0-e-lifecycle.jsonl'],
      notes: 'Real PROV-02 Codex smoke covering create, send, detach/resume, interrupt, and approval round trip',
    }
  } finally {
    await provider.dispose()
    await broker.close()
  }
}
