/**
 * Real PROV-02 smoke driver for `@conductable/provider-codex` (`codex-cli 0.180.0`).
 *
 * Requires an explicit isolated test `CONDUCTABLE_TEST_CODEX_HOME` (never `~/.codex`),
 * verifies the exact pinned CLI version before connecting, exercises create, send,
 * detach + resume, interrupt (requiring `interrupted` outcome), and a real native
 * approval round trip, and records the current run's redacted trace.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { relative, resolve, dirname, basename, sep } from 'node:path'
import { asRequestId } from '../../packages/api-v1/lib/common/index.js'
import { asProviderInstanceId } from '../../packages/api-v1/lib/session/index.js'
import { CodexRuntimeProvider } from '../../packages/provider-codex/lib/index.js'
import {
  buildIsolatedCodexEnv,
  isReadableDirectory,
} from '../probes/codex/codex-env-isolation.mjs'

/** Requirement ID covered by this smoke driver. */
export const requirement = 'R01'

/** Acceptance test ID covered by this smoke driver. */
export const test = 'PROV-02'

const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'
const REPO_ROOT = resolve(import.meta.dirname, '../..')
const MCP_BRIDGE_PATH = resolve(REPO_ROOT, 'tests/probes/codex/p0-a-mcp-bridge.mjs')
const WORK_DIR = resolve(REPO_ROOT, 'artifacts/tmp/smoke-codex')
const LOG_DIR = resolve(WORK_DIR, 'logs')

class SmokeTimeoutError extends Error {
  code = 'SMOKE_TIMEOUT'

  constructor(message) {
    super(message)
    this.name = 'SmokeTimeoutError'
  }
}

function canonicalPath(p) {
  let cur = resolve(p)
  const suffix = []
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) break
    suffix.unshift(basename(cur))
    cur = parent
  }
  let base = cur
  try {
    base = realpathSync(cur)
  } catch {
    base = cur
  }
  return suffix.length > 0 ? resolve(base, ...suffix) : base
}

/** Resolves an explicit `CONDUCTABLE_TEST_CODEX_HOME`, rejecting unset, ambient-only, or `~/.codex` paths. */
export function resolveDedicatedTestCodexHome(env = process.env) {
  const raw = env['CONDUCTABLE_TEST_CODEX_HOME']?.trim()
  if (!raw) return null
  const resolvedHome = canonicalPath(raw)
  const ownerDefault = canonicalPath(resolve(homedir(), '.codex'))
  if (resolvedHome === ownerDefault || resolvedHome.startsWith(`${ownerDefault}${sep}`)) {
    return null
  }
  return resolvedHome
}

/** Builds a minimal allowlisted child environment pinned to `testCodexHome` via the shared isolation helper. */
export function buildIsolatedSmokeCodexEnv(testCodexHome, sourceEnv = process.env) {
  return buildIsolatedCodexEnv(testCodexHome, sourceEnv)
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

function writeCurrentRunTrace(rawTraces, secretToken) {
  const tracePath = resolve(WORK_DIR, `prov-02-${Date.now()}.jsonl`)
  const scrub = (text) =>
    text
      .split(secretToken)
      .join('<REDACTED_TOKEN>')
      .replace(/\/(?:Users|Volumes|private|var\/folders|home|tmp)\/[^\s"',}\]\\]+/g, '<REDACTED_PATH>')
  const lines = rawTraces.map((frame) => scrub(JSON.stringify(frame)))
  writeFileSync(tracePath, `${lines.join('\n')}\n`, 'utf8')
  return relative(REPO_ROOT, tracePath)
}

function createSmokeProvider(cliVersion, childEnv, broker, rawTraces) {
  return new CodexRuntimeProvider({
    providerInstanceId: asProviderInstanceId('codex:smoke-prov02'),
    runtimeVersion: cliVersion,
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
    onTrace: (frame) => rawTraces.push(frame),
  })
}

async function exerciseResumeAndInterrupt(provider, ref) {
  const detachRes = await provider.execute(ref, { kind: 'detach', requestId: asRequestId(`smoke-detach-${Date.now()}`) })
  const resumeRes = await provider.execute(ref, { kind: 'resume', requestId: asRequestId(`smoke-resume-${Date.now()}`) })
  const donePromise = waitForEvent(provider, 'turn.completed', (e) => e.sessionRef.id === ref.id)
  const longSend = await provider.execute(ref, {
    kind: 'send',
    requestId: asRequestId(`smoke-long-${Date.now()}`),
    content: 'Write a detailed 800-word essay explaining distributed consensus step by step.',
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

/** Evaluates isolated Codex home, CLI version pin, and login state; reports `NOT_VERIFIED` when undesignated. */
export function preflightChecks(expected, sourceEnv = process.env) {
  const testCodexHome = resolveDedicatedTestCodexHome(sourceEnv)
  if (!testCodexHome) {
    return {
      blocked: {
        status: 'NOT_VERIFIED',
        expected,
        actual: { testCodexHomeConfigured: false },
        versions: { node: process.version },
        notes: 'Set CONDUCTABLE_TEST_CODEX_HOME to a dedicated authenticated test Codex home (never ~/.codex or ambient CODEX_HOME/OPENAI_API_KEY)',
      },
    }
  }
  if (!isReadableDirectory(testCodexHome)) {
    return {
      blocked: {
        status: 'NOT_VERIFIED',
        expected,
        actual: { testCodexHomeConfigured: true, testCodexHomeReadableDir: false },
        versions: { node: process.version },
        notes: 'CONDUCTABLE_TEST_CODEX_HOME is missing, not a directory, or unreadable',
      },
    }
  }
  const childEnv = buildIsolatedSmokeCodexEnv(testCodexHome, sourceEnv)
  const cli = detectCodexCli(childEnv)
  if (!cli.available || !/logged in/i.test(cli.login)) {
    return {
      blocked: {
        status: 'NOT_VERIFIED',
        expected,
        actual: { codexVersion: cli.version, loginStatus: cli.login },
        versions: { codexCli: cli.version, node: process.version },
        notes: 'Codex CLI missing or not logged in within CONDUCTABLE_TEST_CODEX_HOME',
      },
    }
  }
  if (cli.version !== PINNED_CODEX_VERSION) {
    return {
      blocked: {
        status: 'NOT_VERIFIED',
        expected,
        actual: { codexVersion: cli.version, pinnedVersion: PINNED_CODEX_VERSION },
        versions: { codexCli: cli.version, node: process.version },
        notes: `Observed Codex CLI version (${cli.version}) does not match pinned ${PINNED_CODEX_VERSION}`,
      },
    }
  }
  return { childEnv, cli }
}

/**
 * Runs the real PROV-02 Codex smoke test in a dedicated test CODEX_HOME.
 * Kept as a single try/finally block (~65 lines) so broker, provider, and trace teardown stay co-located (CODE_STYLE §3).
 */
export async function run() {
  const expected = {
    codexVersion: PINNED_CODEX_VERSION,
    createAccepted: true,
    nativeIdPreserved: true,
    turnOutcome: 'completed',
    detachAccepted: true,
    resumeAccepted: true,
    longSendAccepted: true,
    interruptAccepted: true,
    interruptOutcome: 'interrupted',
    approvalRoundTripAccepted: true,
    approvedToolCallsAtLeast: 1,
    historyEntriesAtLeast: 1,
    ownership: 'managed',
  }

  const preflight = preflightChecks(expected)
  if (preflight.blocked) return preflight.blocked

  mkdirSync(LOG_DIR, { recursive: true })
  const rawTraces = []
  const broker = await startSmokeBroker()
  const provider = createSmokeProvider(preflight.cli.version, preflight.childEnv, broker, rawTraces)

  try {
    await provider.connect()
    const created = await provider.create({
      requestId: asRequestId(`smoke-create-${Date.now()}`),
      workspace: { rootPath: WORK_DIR },
      title: 'conductable prov-02 smoke',
    })
    const ref = created.data?.sessionRef
    if (created.status !== 'accepted' || !ref) {
      return { status: 'FAIL', expected, actual: { createStatus: created.status }, versions: { codexCli: preflight.cli.version, node: process.version } }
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
    const currentRunTrace = writeCurrentRunTrace(rawTraces, broker.token)

    const actual = {
      codexVersion: preflight.cli.version,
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
      actual.detachAccepted &&
      actual.resumeAccepted &&
      actual.longSendAccepted &&
      actual.interruptAccepted &&
      actual.interruptOutcome === 'interrupted' &&
      actual.approvalRoundTripAccepted &&
      actual.approvedToolCalls >= 1 &&
      actual.historyEntriesCount >= 1 &&
      actual.ownership === 'managed'

    return {
      status: ok ? 'PASS' : 'FAIL',
      expected,
      actual,
      versions: { codexCli: preflight.cli.version, node: process.version },
      environment: { platform: process.platform, arch: process.arch, isolatedWorkDir: 'artifacts/tmp/smoke-codex', dedicatedCodexHome: true },
      trace: [currentRunTrace],
      notes: 'Real PROV-02 Codex smoke covering create, send, detach/resume, interrupt (interrupted), and approval round trip',
    }
  } finally {
    await provider.dispose()
    await broker.close()
  }
}
