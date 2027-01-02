/**
 * In-host Cordis driver plugin for `tests/host/claude/provider-claude-host.test.ts`.
 *
 * Runs `@conductable/provider-claude` inside a real isolated DSH 0.4.1-alpha.1 host paired with
 * `@conductable/session` (SQLite repository, ADR-0005) and a clearly labelled scripted fake of
 * the Claude upstream (`mode: 'scripted'`, zero real Claude calls, zero credentials, never `~/.claude`).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { asRequestId } from '../../../packages/api-v1/lib/common/index.js'
import { ACCESS_SERVICE_KEY } from '../../../packages/api-v1/lib/access/index.js'
import {
  asProviderInstanceId,
  SESSION_SERVICE_KEY,
} from '../../../packages/api-v1/lib/session/index.js'

/** Cordis plugin name for the scripted Claude host test driver. */
export const name = 'conductable-claude-host-driver'

/** Cordis services required by this driver. */
export const inject = [ACCESS_SERVICE_KEY, SESSION_SERVICE_KEY]

const PROVIDER_ID = asProviderInstanceId('claude:host-scripted')
const CRASH_SECRET_SENTINEL = 'RAW_UPSTREAM_CRASH_SECRET_42'

function recordTrace(tracePath, event, data = {}) {
  appendFileSync(tracePath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8')
}

function readPersistedSessions(storePath) {
  if (!existsSync(storePath)) return []
  try {
    return JSON.parse(readFileSync(storePath, 'utf8'))
  } catch {
    return []
  }
}

function writePersistedSessions(storePath, items) {
  writeFileSync(storePath, `${JSON.stringify(items, null, 2)}\n`, 'utf8')
}

/**
 * Clearly labelled scripted fake `ClaudeRuntimeTransport` (mode: 'scripted', no real Claude).
 * Simulates pinned UUID init, live `canUseTool` permission round trip, upstream crash, and held turn.
 */
function createScriptedClaudeTransport(storePath) {
  const stats = { startedTurns: 0, heldReleases: [] }

  const upsertSession = (entry) => {
    const list = readPersistedSessions(storePath).filter((s) => s.nativeId !== entry.nativeId)
    list.push(entry)
    writePersistedSessions(storePath, list)
  }

  return {
    stats,
    transport: {
      startTurn(params) {
        stats.startedTurns += 1
        const nativeId = params.sessionId ?? params.resumeNativeId ?? 'scripted-claude-sess'
        let closed = false
        let releaseHeld = null

        const events = {
          async *[Symbol.asyncIterator]() {
            yield {
              kind: 'init',
              nativeSessionId: nativeId,
              model: 'scripted-claude-fake-1',
              claudeCodeVersion: 'scripted-0.0.0',
            }
            upsertSession({ nativeId, cwd: params.cwd, title: 'Scripted Claude Session', pending: false })

            if (params.prompt === 'trigger-crash') {
              throw new Error(CRASH_SECRET_SENTINEL)
            }

            if (params.prompt === 'trigger-approval') {
              const ac = new AbortController()
              const decision = await params.onPermissionRequest({
                requestId: `scripted-req-${stats.startedTurns}`,
                toolUseId: `scripted-toolu-${stats.startedTurns}`,
                toolName: 'Write',
                input: { file_path: join(params.cwd, 'approved.txt'), content: 'SCRIPTED_OK' },
                title: 'Scripted Write permission',
                signal: ac.signal,
              })
              if (decision.kind !== 'allow') {
                yield { kind: 'result', isError: true, stopReason: 'denied', terminalReason: 'completed' }
                return
              }
              yield { kind: 'assistant_text', text: 'SCRIPTED_APPROVAL_DONE' }
              yield { kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' }
              return
            }

            if (params.prompt === 'hold-in-flight') {
              await new Promise((resolve) => {
                releaseHeld = resolve
                stats.heldReleases.push(resolve)
                if (closed) resolve()
              })
              return
            }

            yield { kind: 'assistant_text', text: `scripted-echo:${params.prompt}` }
            yield { kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' }
          },
        }

        return {
          events,
          interrupt: async () => {
            closed = true
            releaseHeld?.()
          },
          close: () => {
            closed = true
            releaseHeld?.()
          },
        }
      },
      listHistory: async () => [],
      discoverPersisted: async (workspaceRoot) => {
        const all = readPersistedSessions(storePath)
        return workspaceRoot ? all.filter((s) => s.cwd === workspaceRoot) : all
      },
      persistPendingSession: async (session) => {
        upsertSession({ ...session, pending: true })
      },
      clearPendingSession: async () => undefined,
    },
  }
}

function unwrapOk(res, label) {
  if (!res || !res.ok) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

async function waitForCondition(checkFn, timeoutMs = 15_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await checkFn()
    if (val) return val
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function runBoot1(session, provider, computeActionDigest, scripted, workspace, statePath, tracePath) {
  // 1. Verify registration and capabilities through @conductable/session.
  const capRes = await session.query('capabilities', { providerInstanceId: PROVIDER_ID })
  const capSet = unwrapOk(capRes, 'capabilities')
  const caps = {
    createEmpty: capSet.capabilities['session.createEmpty']?.supported === true,
    toolAttachment: capSet.capabilities['session.toolAttachment']?.supported === true,
    approval: capSet.capabilities['request.approval']?.supported === true,
    send: capSet.capabilities['session.send']?.supported === true,
  }
  recordTrace(tracePath, 'boot1/capabilities', { caps })

  // 2. Managed create -> send -> bound approval (mismatch rejected, exact approved) -> completion + ledger retry.
  const createReceipt = unwrapOk(
    await session.command('create', {
      providerInstanceId: PROVIDER_ID,
      requestId: asRequestId('host-create-1'),
      workspace: { rootPath: workspace },
      title: 'Host Scripted Claude',
    }),
    'create',
  )
  const sessionId = createReceipt.created.sessionRef.id
  const nativeId = createReceipt.created.sessionRef.nativeId

  let pendingReq = null
  const unsub = session.subscribe({ sessionId }, (ev) => {
    if (ev.kind === 'request.opened') pendingReq = ev.request
  })
  try {
    const sendReceipt1 = unwrapOk(
      await session.command('send', {
        sessionId,
        requestId: asRequestId('host-send-1'),
        content: 'trigger-approval',
      }),
      'send-approval',
    )
    const opened = await waitForCondition(() => pendingReq, 10_000, 'request.opened')

    const scriptedInput = { file_path: join(workspace, 'approved.txt'), content: 'SCRIPTED_OK' }
    const expectedDigest = await computeActionDigest('Write', scriptedInput)
    const tamperedContentDigest = await computeActionDigest('Write', { ...scriptedInput, content: 'SCRIPTED_TAMPERED' })
    const openedDigestMatchesExpected = opened.actionDigest === expectedDigest
    const tamperedContentDigestDistinct = tamperedContentDigest !== expectedDigest

    // Same-path, changed-content digest MUST be rejected before approving the independently computed expected digest.
    const wrongDigestRes = await session.command('resolveRequest', {
      sessionId,
      requestId: asRequestId('host-resolve-wrong'),
      nativeRequestId: opened.nativeRequestId,
      actionDigest: tamperedContentDigest,
      generation: opened.generation,
      decision: { action: 'approve' },
    })

    const approveReceipt = unwrapOk(
      await session.command('resolveRequest', {
        sessionId,
        requestId: asRequestId('host-resolve-ok'),
        nativeRequestId: opened.nativeRequestId,
        actionDigest: expectedDigest,
        generation: opened.generation,
        decision: { action: 'approve', reason: 'Bound digest matched' },
      }),
      'resolveRequest-approve',
    )

    const completedStatus = await waitForCondition(async () => {
      const r = await session.query('commandStatus', { requestId: asRequestId('host-send-1') })
      return r.ok && r.value.state === 'completed' ? r.value : null
    }, 10_000, 'host-send-1 completed')

    const turnsAfterFirst = scripted.stats.startedTurns
    const retryReceipt = unwrapOk(
      await session.command('send', {
        sessionId,
        requestId: asRequestId('host-send-1'),
        content: 'trigger-approval',
      }),
      'send-retry',
    )
    const turnsAfterRetry = scripted.stats.startedTurns

    // 3. Upstream crash mapped to a structured ConductableErrorV1 without leaking raw upstream text.
    await session.command('send', {
      sessionId,
      requestId: asRequestId('host-send-crash'),
      content: 'trigger-crash',
    })
    const crashStatus = await waitForCondition(async () => {
      const r = await session.query('commandStatus', { requestId: asRequestId('host-send-crash') })
      return r.ok && (r.value.state === 'in-doubt' || r.value.state === 'failed') ? r.value : null
    }, 10_000, 'host-send-crash settled')
    const crashSerialized = JSON.stringify(crashStatus)

    // 4. Start a held in-flight command so host restart transitions it to IN_DOUBT while restoring managed ownership.
    const inFlightReceipt = unwrapOk(
      await session.command('send', {
        sessionId,
        requestId: asRequestId('host-send-inflight'),
        content: 'hold-in-flight',
      }),
      'send-inflight',
    )
    await waitForCondition(async () => {
      const obs = await session.query('get', { sessionId })
      return obs.ok && obs.value.activity === 'running' ? obs.value : null
    }, 10_000, 'session running')

    writeFileSync(
      statePath,
      JSON.stringify({ sessionId, nativeId, inFlightRequestId: 'host-send-inflight', completedRequestId: 'host-send-1' }, null, 2),
      'utf8',
    )
    recordTrace(tracePath, 'boot1/summary', {
      caps,
      createNativeState: createReceipt.created.nativeState ?? null,
      sendState: sendReceipt1.state,
      openedDigestMatchesExpected,
      tamperedContentDigestDistinct,
      wrongDigestRejected: wrongDigestRes.ok === false && wrongDigestRes.error?.code === 'CONFLICT',
      approveState: approveReceipt.state,
      completedState: completedStatus.state,
      retryStableReceipt:
        retryReceipt.replayed === true &&
        retryReceipt.requestId === sendReceipt1.requestId &&
        retryReceipt.payloadDigest === sendReceipt1.payloadDigest &&
        retryReceipt.state === 'completed',
      turnsAfterFirst,
      turnsAfterRetry,
      crashState: crashStatus.state,
      crashErrorCode: crashStatus.error?.code ?? null,
      crashLeakedRawText: crashSerialized.includes(CRASH_SECRET_SENTINEL),
      inFlightDispatched: inFlightReceipt.state === 'dispatched',
    })
    recordTrace(tracePath, 'boot1/ready-for-restart', { sessionId })
  } finally {
    unsub()
  }
}

async function runBoot2(session, statePath, tracePath) {
  const saved = JSON.parse(readFileSync(statePath, 'utf8'))
  const obs = await waitForCondition(async () => {
    const r = await session.query('get', { sessionId: saved.sessionId })
    return r.ok && r.value.ownership === 'managed' && r.value.lifecycle === 'cold' && r.value.activity === 'idle'
      ? r.value
      : null
  }, 10_000, 'restored managed cold/idle ownership after reconcile')

  const inFlightStatus = unwrapOk(
    await session.query('commandStatus', { requestId: asRequestId(saved.inFlightRequestId) }),
    'commandStatus-inflight',
  )
  const completedStatus = unwrapOk(
    await session.query('commandStatus', { requestId: asRequestId(saved.completedRequestId) }),
    'commandStatus-completed',
  )

  recordTrace(tracePath, 'boot2/summary', {
    ownership: obs.ownership,
    lifecycle: obs.lifecycle,
    activity: obs.activity,
    inFlightStateAfterRestart: inFlightStatus.state,
    inFlightErrorCode: inFlightStatus.error?.code ?? null,
    completedStateAfterRestart: completedStatus.state,
  })
  recordTrace(tracePath, 'probe/done', { ok: true })
}

/** Activates the scripted Claude host driver inside the real DSH host. */
export function apply(ctx) {
  const access = ctx[ACCESS_SERVICE_KEY]
  const sessionRegistry = ctx[SESSION_SERVICE_KEY]
  const phase = process.env['CONDUCTABLE_CLAUDE_HOST_PHASE'] ?? 'boot1'
  const tracePath = process.env['CONDUCTABLE_CLAUDE_HOST_TRACE']
  const statePath = process.env['CONDUCTABLE_CLAUDE_HOST_STATE']
  const storePath = process.env['CONDUCTABLE_CLAUDE_HOST_STORE']
  const workspace = process.env['CONDUCTABLE_CLAUDE_HOST_WORKSPACE']
  const configDir = process.env['CONDUCTABLE_CLAUDE_HOST_CONFIG_DIR']
  const providerModule = process.env['CONDUCTABLE_PROVIDER_CLAUDE_MODULE']

  if (!tracePath || !statePath || !storePath || !workspace || !configDir || !providerModule) return
  mkdirSync(workspace, { recursive: true })
  mkdirSync(configDir, { recursive: true })

  let unregister = null
  let provider = null
  let scripted = null

  ctx.effect(() => () => {
    for (const rel of scripted?.stats.heldReleases ?? []) rel()
    unregister?.()
    provider?.dispose()
  })

  void (async () => {
    try {
      const mod = await import(pathToFileURL(providerModule).href)
      scripted = createScriptedClaudeTransport(storePath)
      provider = mod.createClaudeProvider(
        {
          providerInstanceId: PROVIDER_ID,
          configDir,
          defaultWorkspace: { rootPath: workspace },
        },
        scripted.transport,
      )
      const desc = provider.describe()
      unregister = sessionRegistry.register('provider', {
        id: desc.id,
        apiRange: '^1.0.0',
        capabilities: desc.supportedCapabilities,
        namespace: name,
        implementation: provider,
      })
      const bound = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
        'authenticate localOwner',
      )
      if (phase === 'boot1') {
        await runBoot1(bound.session, provider, mod.computeActionDigest, scripted, workspace, statePath, tracePath)
      } else {
        await runBoot2(bound.session, statePath, tracePath)
      }
    } catch (err) {
      recordTrace(tracePath, 'probe/error', {
        name: err instanceof Error ? err.name : 'Error',
        message: err instanceof Error ? err.message : String(err),
      })
    }
  })()
}
