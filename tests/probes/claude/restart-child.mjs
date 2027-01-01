/**
 * Real separate-process restart child for L3 Claude probes (`tests/probes/claude/prov-03.probes.test.ts`).
 *
 * Runs in a fresh Node process with zero shared memory so `restoreOwnership`, `reserved -> created`
 * promotion, `discover`, and post-restart memory recall are proven across genuine process boundaries.
 */
import { asRequestId } from '../../../packages/api-v1/lib/common/index.js'
import { asNativeSessionId } from '../../../packages/api-v1/lib/session/index.js'
import { createClaudeProvider } from '../../../packages/provider-claude/lib/index.js'

const payload = JSON.parse(process.argv[2] ?? '{}')

async function sendAndAwaitSettled(provider, ref, requestId, content, timeoutMs = 60_000) {
  let resolveSettled = null
  const settledPromise = new Promise((r) => {
    resolveSettled = r
  })
  const dispose = provider.subscribe((ev) => {
    if (ev.kind === 'command.settled' && ev.requestId === requestId && resolveSettled) {
      resolveSettled(ev)
      resolveSettled = null
    }
  })
  let timer = null
  try {
    const receipt = await provider.execute(ref, { kind: 'send', requestId, content })
    if (receipt.status !== 'accepted') {
      return { receipt, settled: null }
    }
    const timeout = new Promise((r) => {
      timer = setTimeout(() => r(null), timeoutMs)
    })
    const settled = await Promise.race([settledPromise, timeout])
    return { receipt, settled }
  } finally {
    if (timer) clearTimeout(timer)
    dispose()
  }
}

async function runReservedPromote(provider, args) {
  const nativeId = asNativeSessionId(args.nativeId)
  if (typeof provider.restoreOwnership !== 'function') {
    return { ok: false, error: 'restoreOwnership_missing' }
  }
  await provider.restoreOwnership([{ nativeId, ownership: 'managed', nativeState: 'reserved' }])
  const beforePage = await provider.discover({ workspaceRoot: args.workspace })
  const beforeObs = beforePage.items.find((i) => i.ref.id === args.sessionRefId)
  if (!beforeObs) return { ok: false, error: 'session_not_found_after_restore' }

  const { receipt, settled } = await sendAndAwaitSettled(
    provider,
    beforeObs.ref,
    asRequestId('l3-reserved-first-turn'),
    'Reply with ONLY the exact word PROMOTED_OK.',
  )
  const afterObs = await provider.snapshot(beforeObs.ref)
  const history = await provider.history(beforeObs.ref)
  return {
    ok:
      beforeObs.ownership === 'managed' &&
      beforeObs.nativeState === 'reserved' &&
      receipt.status === 'accepted' &&
      settled?.outcome === 'completed' &&
      afterObs.nativeState === 'created',
    beforeOwnership: beforeObs.ownership,
    beforeNativeState: beforeObs.nativeState ?? null,
    afterOwnership: afterObs.ownership,
    afterNativeState: afterObs.nativeState ?? null,
    settledOutcome: settled?.outcome ?? null,
    historyCount: history.items.length,
  }
}

async function runRecallAfterRestart(provider, args) {
  const nativeId = asNativeSessionId(args.nativeId)
  if (typeof provider.restoreOwnership === 'function') {
    await provider.restoreOwnership([{ nativeId, ownership: 'managed', nativeState: 'created' }])
  }
  const page = await provider.discover({ workspaceRoot: args.workspace })
  const found = page.items.find((i) => i.ref.id === args.sessionRefId)
  if (!found) {
    return { ok: false, rediscovered: false, error: 'session_not_rediscovered' }
  }
  if (found.ownership === 'observed') {
    const adopt = await provider.execute(found.ref, {
      kind: 'resume',
      requestId: asRequestId('l3-restart-adopt'),
      adopt: true,
    })
    if (adopt.status !== 'accepted') return { ok: false, rediscovered: true, error: 'adopt_rejected' }
  }
  const before = await provider.history(found.ref)
  const { receipt, settled } = await sendAndAwaitSettled(
    provider,
    found.ref,
    asRequestId('l3-restart-recall'),
    'What exact recall codeword did I ask you to remember earlier? Reply with ONLY the exact codeword and nothing else.',
  )
  const after = await provider.history(found.ref)
  // Return only newly appended assistant replies after the recall prompt; parent checks exact match.
  const newAssistantReplies = after.items
    .slice(before.items.length)
    .filter((m) => m.role === 'assistant')
    .map((m) => m.content)
  return {
    ok:
      receipt.status === 'accepted' &&
      settled?.outcome === 'completed' &&
      after.items.length > before.items.length &&
      newAssistantReplies.length > 0,
    rediscovered: true,
    ownership: (await provider.snapshot(found.ref)).ownership,
    nativeState: (await provider.snapshot(found.ref)).nativeState ?? null,
    historyBefore: before.items.length,
    historyAfter: after.items.length,
    settledOutcome: settled?.outcome ?? null,
    newAssistantReplies,
  }
}

const provider = createClaudeProvider({
  configDir: payload.configDir ?? undefined,
  defaultWorkspace: { rootPath: payload.workspace },
  model: payload.model,
  settingSources: ['user', 'project'],
  permissionMode: 'default',
})

try {
  const result =
    payload.mode === 'reserved-promote'
      ? await runReservedPromote(provider, payload)
      : await runRecallAfterRestart(provider, payload)
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.exitCode = result.ok ? 0 : 1
} finally {
  provider.dispose()
}
