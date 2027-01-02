/**
 * Real-DSH-host `mode=real` E07 Cordis driver plugin (`tests/probes/dsh/`).
 *
 * Registers NO scripted LLM adapter. Uses the real DSH `deepseek-account` LLM provider to
 * complete live model turns before (`0.4.1-alpha.1`) and after (`0.4.1-alpha.2`) the cross-host
 * DSH upgrade while verifying organization + managed session persistence and running alongside
 * the unmodified packed `@conductable/e07-frozen-rc-consumer` (`m2-rc-fa88f94`) plugin and
 * operator custom patch.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

export const name = 'conductable-e07-live-driver'

export const inject = [
  'conductableAccessV1',
  'conductableSessionV1',
  'conductableOrganizationV1',
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
]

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
  let models = []
  for (let i = 0; i < 40; i += 1) {
    models = await ctx.llm.listModels('deepseek-account')
    if (models.length > 0) break
    await new Promise((r) => setTimeout(r, 250))
  }
  return models.find((m) => m.id === 'deepseek-flash') ?? models[0] ?? null
}

async function waitForSettled(events, requestId, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = events.find((e) => e.kind === 'command.settled' && e.requestId === requestId)
    if (match) return match
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for live DSH command.settled (${requestId})`)
}

async function runLiveTurn(ctx, providerDshMod, dshVersion, nonce, existingNativeId) {
  const chosen = await selectLiveDshModel(ctx)
  if (!chosen) {
    throw new Error('No deepseek-account models available in live DSH host')
  }
  const provider = providerDshMod.createDshRuntimeProvider(
    providerDshMod.createCordisDshHostPort(ctx),
    {
      providerInstanceId: 'dsh:e07-live',
      runtimeVersion: dshVersion,
      defaultLlmProvider: 'deepseek-account',
      defaultLlmModel: chosen.id,
    },
  )
  const events = []
  const unsub = provider.subscribe((ev) => events.push(ev))
  try {
    let ref
    if (existingNativeId) {
      await provider.restoreOwnership([
        { nativeId: existingNativeId, ownership: 'managed', nativeState: 'created' },
      ])
      const discovered = await provider.discover()
      const matched = discovered.items.find((s) => s.ref.nativeId === existingNativeId)
      if (!matched) {
        throw new Error(`Pre-upgrade session ${existingNativeId} not found after alpha.1 -> alpha.2 upgrade`)
      }
      ref = matched.ref
      const resumeReceipt = await provider.execute(ref, {
        kind: 'resume',
        requestId: `e07-live-resume-${nonce}`,
      })
      if (resumeReceipt.status !== 'accepted' && resumeReceipt.status !== 'completed') {
        throw new Error(`Live DSH resume rejected: ${JSON.stringify(resumeReceipt.error ?? resumeReceipt)}`)
      }
    } else {
      const created = await provider.create({
        requestId: `e07-live-create-${nonce}`,
        title: 'E07 Live Cross-Host Upgrade Session',
      })
      ref = created.data?.sessionRef
      if (!ref) throw new Error('Live DSH session create did not return sessionRef')
    }

    const sendReqId = `e07-live-send-${nonce}`
    const receipt = await provider.execute(ref, {
      kind: 'send',
      requestId: sendReqId,
      content: `Reply with ONLY this exact token and nothing else: ${nonce}`,
    })
    if (receipt.status !== 'accepted') {
      throw new Error(`Live DSH send rejected: ${JSON.stringify(receipt.error ?? receipt)}`)
    }
    const settled = await waitForSettled(events, sendReqId, 90_000)
    if (settled.outcome !== 'completed') {
      throw new Error(`Live DSH turn settled with outcome=${String(settled.outcome)}`)
    }
    let replyContainsNonce = false
    if (typeof provider.history === 'function') {
      const hist = await provider.history(ref, { limit: 20 })
      replyContainsNonce = hist.items.some(
        (entry) =>
          entry.role === 'assistant' &&
          typeof entry.content === 'string' &&
          entry.content.includes(nonce),
      )
    }
    return {
      modelId: chosen.id,
      nativeId: ref.nativeId,
      settledOutcome: settled.outcome,
      replyContainsNonce,
    }
  } finally {
    unsub()
    await provider.dispose()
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
      const providerDshMod = await import(process.env.CONDUCTABLE_MOD_PROVIDER_DSH)
      const access = ctx.conductableAccessV1
      const owner = unwrapOk(
        await access.authenticate({ kind: 'localOwner', secret: access.getOwnerSecret() }),
        'authenticate localOwner',
      )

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
        const turn1 = await runLiveTurn(ctx, providerDshMod, dshVersion, liveNonce, null)
        writeFileSync(
          statePath,
          `${JSON.stringify({ nativeId: turn1.nativeId, modelId: turn1.modelId })}\n`,
          'utf8',
        )
        emit(tracePath, 'e07/boot1', {
          dshVersion,
          orgSeeded: true,
          liveTurn: turn1,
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
        const turn2 = await runLiveTurn(ctx, providerDshMod, dshVersion, liveNonce, prior.nativeId)
        emit(tracePath, 'e07/boot2', {
          dshVersion,
          participantPersisted,
          scopePersisted,
          sessionSurvivedUpgrade: turn2.nativeId === prior.nativeId,
          liveTurn: turn2,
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
