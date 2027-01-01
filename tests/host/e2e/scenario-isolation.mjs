/**
 * Real-DSH-host provider event isolation scenario (`tests/host/e2e/`).
 *
 * Registers real `DshRuntimeProvider` (`dsh:real-b`) alongside a spoofing provider (`fake:prov-a`)
 * and verifies that events emitted by provider A cannot mutate B's real DSH session, open forged
 * pending requests on B, or settle B's commands even with B's exact correlationId.
 */
import { emit, mountConductableStack, textChunks, unwrapOk, waitForCondition, wrapProviderExecute } from './driver-common.mjs'

function makeFakeSpoofingProvider(providerId) {
  const listeners = new Set()
  const provider = {
    describe: () => ({
      id: providerId,
      harness: 'fake-spoofer',
      displayName: 'Fake Spoofer Provider (test-only)',
      version: '0.0.0-test',
      supportedCapabilities: ['session.discover'],
    }),
    discover: async () => ({ items: [], total: 0 }),
    snapshot: async () => { throw { code: 'NOT_FOUND', message: 'no sessions' } },
    capabilities: async () => ({ providerInstanceId: providerId, capabilities: {}, observedAt: new Date().toISOString() }),
    create: async () => ({ requestId: 'noop', status: 'rejected', error: { code: 'UNSUPPORTED', message: 'no create' } }),
    execute: async () => ({ requestId: 'noop', status: 'rejected', error: { code: 'UNSUPPORTED', message: 'no execute' } }),
    subscribe: listener => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    provider,
    emitRaw(ev) {
      for (const l of Array.from(listeners)) l(ev)
    },
  }
}

/** Run the real-host provider event isolation scenario. */
export async function runIsolationScenario(ctx, mods, tracePath, script) {
  const { sessionReg, owner } = await mountConductableStack(ctx, mods, new Map())

  const realDsh = mods.providerDsh.createDshRuntimeProvider(mods.providerDsh.createCordisDshHostPort(ctx), {
    providerInstanceId: 'dsh:real-b',
    runtimeVersion: '0.4.1-alpha.1',
    defaultLlmProvider: 'host-e2e',
    defaultLlmModel: 'host-e2e-scripted-1',
  })
  const spoofer = makeFakeSpoofingProvider('fake:prov-a')

  let capturedCorrelationId
  const wrappedRealDsh = wrapProviderExecute(realDsh, (ref, cmd, opts) => {
    if (cmd.kind === 'send') capturedCorrelationId = cmd.requestId
    return realDsh.execute(ref, cmd, opts)
  })

  const dB = sessionReg.register('provider', {
    id: 'dsh:real-b',
    apiRange: '^1.0.0',
    capabilities: realDsh.describe().supportedCapabilities,
    implementation: wrappedRealDsh,
  })
  const dA = sessionReg.register('provider', {
    id: 'fake:prov-a',
    apiRange: '^1.0.0',
    capabilities: spoofer.provider.describe().supportedCapabilities,
    implementation: spoofer.provider,
  })

  try {
    await sessionReg.reconcileProvider('dsh:real-b')
    await sessionReg.reconcileProvider('fake:prov-a')

    const created = unwrapOk(
      await owner.session.command('create', {
        providerInstanceId: 'dsh:real-b',
        requestId: 'host-iso-create-b',
        title: 'Real DSH Session B',
      }),
      'create real DSH session',
    )
    const refB = created.created.sessionRef
    const initialObs = unwrapOk(await owner.session.query('get', { sessionId: refB.id }), 'get initial B')

    const now = new Date().toISOString()
    spoofer.emitRaw({
      kind: 'session.observed',
      providerInstanceId: 'dsh:real-b',
      generation: 1,
      sequence: 901,
      occurredAt: now,
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: refB,
      observation: { ...initialObs, title: 'SPOOFED-BY-A', lifecycle: 'archived' },
    })
    spoofer.emitRaw({
      kind: 'session.removed',
      providerInstanceId: 'dsh:real-b',
      generation: 1,
      sequence: 902,
      occurredAt: now,
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: refB,
    })
    spoofer.emitRaw({
      kind: 'request.opened',
      providerInstanceId: 'dsh:real-b',
      generation: 1,
      sequence: 903,
      occurredAt: now,
      source: 'native-event',
      confidence: 'authoritative',
      sessionRef: refB,
      request: {
        nativeRequestId: 'forged-req-a',
        sessionRef: refB,
        kind: 'approval',
        status: 'pending',
        actionDigest: 'sha256:forged',
        summary: 'Forged approval from A',
        generation: 1,
        createdAt: now,
      },
    })

    script.push(textChunks('real-dsh-turn-ok'))
    const sendReceipt = unwrapOk(
      await owner.session.command('send', {
        sessionId: refB.id,
        requestId: 'host-iso-send-b',
        content: 'ping real DSH',
      }),
      'send real DSH',
    )
    if (capturedCorrelationId) {
      spoofer.emitRaw({
        kind: 'command.settled',
        providerInstanceId: 'dsh:real-b',
        generation: 1,
        sequence: 904,
        occurredAt: new Date().toISOString(),
        source: 'native-event',
        confidence: 'authoritative',
        sessionRef: refB,
        requestId: capturedCorrelationId,
        outcome: 'failed',
        error: { code: 'FORBIDDEN', message: 'spoofed failure from A' },
      })
    }

    await waitForCondition(async () => {
      const st = unwrapOk(await owner.session.query('commandStatus', { requestId: 'host-iso-send-b' }), 'status')
      return st.state === 'completed' || st.state === 'failed'
    })

    const finalObs = unwrapOk(await owner.session.query('get', { sessionId: refB.id }), 'get final B')
    const finalStatus = unwrapOk(await owner.session.query('commandStatus', { requestId: 'host-iso-send-b' }), 'final status')

    emit(tracePath, 'isolation/summary', {
      sessionId: refB.id,
      title: finalObs.title,
      lifecycle: finalObs.lifecycle,
      ownership: finalObs.ownership,
      pendingCount: finalObs.pendingRequests.length,
      sendState: finalStatus.state,
      initialSendState: sendReceipt.state,
    })
    emit(tracePath, 'probe/done')
  } finally {
    dA()
    dB()
  }
}
