/**
 * Real-DSH-host `mode=real` E06 Cordis driver plugin (`tests/probes/scenarios/`).
 *
 * Registers NO scripted LLM adapter. Uses the real DSH `deepseek-account` LLM provider to
 * complete a live model turn alongside `runE06Boot1` and `runE06Boot2` (zero-setup personal mode,
 * team template lifecycle, restart persistence, and packed third-party extension tarballs).
 */
import { emit } from '../../host/e2e/driver-common.mjs'
import { runE06Boot1, runE06Boot2 } from '../../host/e2e/scenario-e06.mjs'

export const name = 'conductable-e06-live-driver'

export const inject = [
  'agents',
  'sessions',
  'sessionPersistence',
  'llm',
  'tools',
  'approval',
  'profileContext',
  'dshPath',
]

async function selectLiveDshModel(ctx) {
  let models = []
  for (let i = 0; i < 40; i += 1) {
    models = await ctx.llm.listModels('deepseek-account')
    if (models.length > 0) break
    await new Promise(r => setTimeout(r, 250))
  }
  return models.find(m => m.id === 'deepseek-flash') ?? models[0] ?? null
}

async function waitForSettled(events, requestId, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = events.find(e => e.kind === 'command.settled' && e.requestId === requestId)
    if (match) return match
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for live DSH command.settled (${requestId})`)
}

async function runLiveDshTurn(ctx, providerDshMod, dshVersion, nonce) {
  const chosen = await selectLiveDshModel(ctx)
  if (!chosen) {
    throw new Error('No deepseek-account models available in live DSH host')
  }
  const provider = providerDshMod.createDshRuntimeProvider(
    providerDshMod.createCordisDshHostPort(ctx),
    {
      providerInstanceId: 'dsh:e06-live',
      runtimeVersion: dshVersion,
      defaultLlmProvider: 'deepseek-account',
      defaultLlmModel: chosen.id,
    },
  )
  const events = []
  const unsub = provider.subscribe(ev => events.push(ev))
  try {
    const created = await provider.create({
      requestId: `e06-live-create-${nonce}`,
      title: 'E06 Live Real-DSH Verification Session',
    })
    const ref = created.data?.sessionRef
    if (!ref) throw new Error('Live DSH session create did not return sessionRef')

    const sendReqId = `e06-live-send-${nonce}`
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
        entry =>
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
  }
}

export function apply(ctx) {
  const scenario = process.env.CONDUCTABLE_E06_LIVE_SCENARIO
  const tracePath = process.env.CONDUCTABLE_E06_LIVE_TRACE
  const statePath = process.env.CONDUCTABLE_E06_LIVE_STATE
  const dshVersion = process.env.CONDUCTABLE_E06_LIVE_DSH_VERSION || '0.4.1-alpha.1'
  const liveNonce = process.env.CONDUCTABLE_E06_LIVE_NONCE || 'e06-live-token'
  if (!scenario || !tracePath) return

  const run = async () => {
    try {
      const mods = {
        session: await import(process.env.CONDUCTABLE_MOD_SESSION),
        organization: await import(process.env.CONDUCTABLE_MOD_ORG),
        messaging: await import(process.env.CONDUCTABLE_MOD_MSG),
        agentTools: await import(process.env.CONDUCTABLE_MOD_TOOLS),
        providerDsh: await import(process.env.CONDUCTABLE_MOD_PROVIDER_DSH),
      }
      if (scenario === 'e06-live-boot1') {
        await runE06Boot1(ctx, mods, tracePath, statePath)
        const liveTurn = await runLiveDshTurn(ctx, mods.providerDsh, dshVersion, liveNonce)
        emit(tracePath, 'e06-live/turn', liveTurn)
        emit(tracePath, 'e06-live/done', { scenario })
      } else if (scenario === 'e06-live-boot2') {
        await runE06Boot2(ctx, mods, tracePath, statePath)
        emit(tracePath, 'e06-live/done', { scenario })
      } else {
        throw new Error(`Unknown CONDUCTABLE_E06_LIVE_SCENARIO: ${scenario}`)
      }
    } catch (err) {
      emit(tracePath, 'probe/error', {
        message: err instanceof Error ? err.message : JSON.stringify(err),
        stack: err instanceof Error ? err.stack : undefined,
      })
    }
  }
  void run()
}
