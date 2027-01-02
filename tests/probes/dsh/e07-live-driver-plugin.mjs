/**
 * Real-DSH-host `mode=real` E07 Cordis driver plugin (`tests/probes/dsh/`).
 *
 * Registers NO scripted LLM adapter. Uses the mounted bound session client (`owner.session`,
 * backed by `conductable-session` SQLite persistence + `conductable-provider-dsh` registered
 * as `dsh:local` on the real DSH `deepseek-account` LLM provider) to complete live model turns
 * before (`0.4.1-alpha.1`) and after (`0.4.1-alpha.2`) the cross-host DSH upgrade while verifying
 * organization + managed session registry persistence (no raw provider, no explicit
 * `restoreOwnership`, no `adopt: true`), running alongside the unmodified packed
 * `@conductable/e07-frozen-rc-consumer` (`m2-rc-fa88f94`) plugin and operator custom patch.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

export const name = 'conductable-e07-live-driver'

export const inject = [
  'conductableAccessV1',
  'conductableSessionV1',
  'conductableOrganizationV1',
  'llm',
]

export const E07_LIVE_PROVIDER_ID = 'dsh:local'
export const E07_LIVE_MODEL_ID = 'deepseek-flash'

function emit(tracePath, event, data = {}) {
  appendFileSync(
    tracePath,
    `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`,
    'utf8',
  )
}

function unwrapOk(res, label) {
  if (!res || res.ok !== true) {
    throw new Error(`${label} failed: ${res?.error?.code ?? 'UNKNOWN'} ${res?.error?.message ?? ''}`)
  }
  return res.value
}

async function selectLiveDshModel(ctx) {
  for (let i = 0; i < 40; i += 1) {
    const models = await ctx.llm.listModels('deepseek-account')
    const matched = models.find((m) => m.id === E07_LIVE_MODEL_ID)
    if (matched) return matched
    await new Promise((r) => setTimeout(r, 250))
  }
  return null
}

async function waitForMountedProvider(sessionClient, providerInstanceId, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const res = await sessionClient.query('capabilities', { providerInstanceId })
    if (res && res.ok === true) return res.value
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for mounted provider ${providerInstanceId} in conductableSessionV1`)
}

async function waitForSettled(events, sessionClient, requestId, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = events.find((e) => e.kind === 'command.settled' && e.requestId === requestId)
    if (match) return match
    const statusRes = await sessionClient.query('commandStatus', { requestId })
    const state = statusRes?.ok === true ? statusRes.value?.state : undefined
    if (state === 'completed' || state === 'failed' || state === 'rejected') {
      return { kind: 'command.settled', requestId, outcome: state }
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error(`Timed out waiting for live DSH command.settled (${requestId})`)
}

/**
 * Verifies that Boot 2's mounted `conductableSessionV1` registry retained the pre-upgrade
 * session with `ownership === 'managed'` and the exact same `nativeId`, WITHOUT calling
 * `restoreOwnership` or `adopt: true`. Exported so negative controls exercise the exact same gate.
 *
 * @param {{ query: (name: string, input: Record<string, unknown>) => Promise<any> }} sessionClient
 * @param {{ sessionId: string, nativeId: string }} prior
 */
export async function verifyBoot2ManagedSession(sessionClient, prior) {
  const res = await sessionClient.query('get', { sessionId: prior.sessionId })
  if (!res || res.ok !== true || !res.value) {
    throw new Error(
      `Boot 2 session registry missing pre-upgrade session ${prior.sessionId}: ` +
        `${res?.error?.code ?? 'NOT_FOUND'} ${res?.error?.message ?? ''}`.trim(),
    )
  }
  const obs = res.value
  if (obs.ownership !== 'managed') {
    throw new Error(
      `Boot 2 session ${prior.sessionId} has ownership=${String(obs.ownership)}; expected managed without adopt/restore`,
    )
  }
  if (obs.ref?.nativeId !== prior.nativeId) {
    throw new Error(
      `Boot 2 session ${prior.sessionId} nativeId mismatch: got ${String(obs.ref?.nativeId)}, expected ${prior.nativeId}`,
    )
  }
  return obs
}

async function runMountedLiveSend(sessionClient, sessionId, nonce, modelId) {
  const events = []
  const unsub = sessionClient.subscribe({ sessionId }, (ev) => events.push(ev))
  try {
    const sendReqId = `e07-live-send-${nonce}`
    const sendReceipt = unwrapOk(
      await sessionClient.command('send', {
        sessionId,
        requestId: sendReqId,
        content: `Reply with ONLY this exact token and nothing else: ${nonce}`,
      }),
      'session send',
    )
    if (
      sendReceipt.state !== 'dispatched' &&
      sendReceipt.state !== 'accepted' &&
      sendReceipt.state !== 'completed'
    ) {
      throw new Error(`Live DSH session send rejected: ${JSON.stringify(sendReceipt)}`)
    }
    const settled = await waitForSettled(events, sessionClient, sendReqId, 90_000)
    if (settled.outcome !== 'completed') {
      throw new Error(`Live DSH turn settled with outcome=${String(settled.outcome)}`)
    }
    const hist = unwrapOk(
      await sessionClient.query('history', { sessionId, limit: 20 }),
      'session history',
    )
    const replyContainsNonce = (hist.items ?? []).some(
      (entry) =>
        entry.role === 'assistant' &&
        typeof entry.content === 'string' &&
        entry.content.includes(nonce),
    )
    return {
      modelId,
      settledOutcome: settled.outcome,
      replyContainsNonce,
    }
  } finally {
    unsub()
  }
}

export function apply(ctx) {
  const scenario = process.env.CONDUCTABLE_E07_LIVE_SCENARIO
  const tracePath = process.env.CONDUCTABLE_E07_LIVE_TRACE
  const statePath = process.env.CONDUCTABLE_E07_LIVE_STATE
  const dshVersion = process.env.CONDUCTABLE_E07_LIVE_DSH_VERSION || '0.4.1-alpha.1'
  const liveNonce = process.env.CONDUCTABLE_E07_LIVE_NONCE || 'e07-live-token'
  if (!scenario || !tracePath || !statePath) return

  const run = async () => {
    try {
      const access = ctx.conductableAccessV1
      const owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
        'authenticate localOwner',
      )

      const chosen = await selectLiveDshModel(ctx)
      if (!chosen) {
        throw new Error(`Configured live DSH model ${E07_LIVE_MODEL_ID} not available in deepseek-account catalog`)
      }
      await waitForMountedProvider(owner.session, E07_LIVE_PROVIDER_ID)

      if (scenario === 'e07-live-boot1') {
        unwrapOk(
          await owner.organization.command('commit', {
            requestId: 'e07-live-org-seed',
            changes: [
              { kind: 'createParticipant', id: 'p_e07_lead', participantKind: 'agent', name: 'E07 Live Lead' },
              { kind: 'createScope', id: 's_e07_proj', name: 'E07 Live Project', parentUnitId: 'personal' },
              { kind: 'addMember', memberId: 'p_e07_lead', scopeId: 's_e07_proj' },
            ],
          }),
          'org seed commit',
        )
        const created = unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: E07_LIVE_PROVIDER_ID,
            requestId: `e07-live-create-${liveNonce}`,
            title: 'E07 Live Cross-Host Upgrade Session',
          }),
          'session create on boot1',
        )
        const sessionRef = created.created?.sessionRef ?? created.sessionRef
        if (!sessionRef?.id || !sessionRef?.nativeId) {
          throw new Error(`Boot 1 session create did not return sessionRef: ${JSON.stringify(created)}`)
        }
        const turn1 = await runMountedLiveSend(owner.session, sessionRef.id, liveNonce, chosen.id)
        writeFileSync(
          statePath,
          `${JSON.stringify({ sessionId: sessionRef.id, nativeId: sessionRef.nativeId, modelId: chosen.id })}\n`,
          'utf8',
        )
        emit(tracePath, 'e07/boot1', {
          dshVersion,
          orgSeeded: true,
          sessionId: sessionRef.id,
          nativeId: sessionRef.nativeId,
          liveTurn: { ...turn1, nativeId: sessionRef.nativeId },
        })
        emit(tracePath, 'probe/done', { scenario })
        return
      }

      if (scenario === 'e07-live-boot2') {
        if (!existsSync(statePath)) throw new Error('Missing boot1 state file')
        const prior = JSON.parse(readFileSync(statePath, 'utf8'))
        const participants = unwrapOk(
          await owner.organization.query('participants', {}),
          'query participants',
        )
        const scopes = unwrapOk(await owner.organization.query('scopes', {}), 'query scopes')
        const participantPersisted = participants.items.some(
          (p) => p.id === 'p_e07_lead' && p.name === 'E07 Live Lead',
        )
        const scopePersisted = scopes.items.some(
          (s) => s.id === 's_e07_proj' && s.name === 'E07 Live Project',
        )

        // Query the original canonical sessionId through mounted conductableSessionV1 and require
        // managed ownership + identical nativeId WITHOUT calling restoreOwnership or adopt: true.
        const persistedObs = await verifyBoot2ManagedSession(owner.session, prior)
        unwrapOk(
          await owner.session.command('resume', {
            sessionId: prior.sessionId,
            requestId: `e07-live-resume-${liveNonce}`,
          }),
          'session resume on boot2',
        )
        const turn2 = await runMountedLiveSend(owner.session, prior.sessionId, liveNonce, chosen.id)
        emit(tracePath, 'e07/boot2', {
          dshVersion,
          sessionId: persistedObs.ref.id,
          nativeId: persistedObs.ref.nativeId,
          ownership: persistedObs.ownership,
          participantPersisted,
          scopePersisted,
          sessionSurvivedUpgrade:
            persistedObs.ownership === 'managed' && persistedObs.ref.nativeId === prior.nativeId,
          liveTurn: { ...turn2, nativeId: persistedObs.ref.nativeId },
        })
        emit(tracePath, 'probe/done', { scenario })
        return
      }

      throw new Error(`Unknown E07 live scenario: ${scenario}`)
    } catch (err) {
      emit(tracePath, 'probe/error', {
        scenario,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  void run()
}
