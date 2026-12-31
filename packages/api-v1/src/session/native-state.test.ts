import { describe, expect, it } from 'vitest'
import { asRequestId, conductableError, type CommandReceiptV1, type RequestId } from '../common/index.js'
import {
  NATIVE_SESSION_STATES,
  asNativeSessionId,
  asProviderInstanceId,
  makeSessionRef,
  nativeStateOf,
  type CreateSessionInputV1,
  type CreateSessionReceiptDataV1,
  type NativeSessionState,
  type OwnedSessionV1,
  type RuntimeCommandV1,
  type RuntimeProviderV1,
  type SessionCapability,
  type SessionRef,
} from './index.js'

// Scenario checks that the create contract (M13) is expressible end to end: a pre-allocating fake
// provider and a minimal ledger driver that follows ADR-0007 §7 (capability check, then reserve, then dispatch).
type ProviderCore = Pick<RuntimeProviderV1, 'create' | 'execute' | 'restoreOwnership'>
const PROVIDER = asProviderInstanceId('claude:test')

class PreallocatingProvider implements ProviderCore {
  readonly capabilities: readonly SessionCapability[] = ['session.create', 'session.createEmpty']
  creates = 0
  nativeStarts = 0
  private readonly states = new Map<string, NativeSessionState>()

  async create(input: CreateSessionInputV1): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    this.creates += 1
    const sessionRef = makeSessionRef(PROVIDER, asNativeSessionId(`uuid-${this.creates}`))
    this.states.set(sessionRef.nativeId, 'reserved')
    return { requestId: input.requestId, status: 'accepted', data: { sessionRef, nativeState: 'reserved' } }
  }

  async execute(ref: SessionRef, cmd: RuntimeCommandV1): Promise<CommandReceiptV1> {
    const state = this.states.get(ref.nativeId)
    if (state === undefined) throw conductableError('NOT_FOUND', 'unknown session')
    // First send on a reserved id starts the native session under that id instead of resuming.
    if (state === 'reserved') this.nativeStarts += 1
    this.states.set(ref.nativeId, 'created')
    return { requestId: cmd.requestId, status: 'accepted' }
  }

  async restoreOwnership(owned: readonly OwnedSessionV1[]): Promise<void> {
    for (const s of owned) this.states.set(s.nativeId, s.nativeState)
  }

  stateOf(ref: SessionRef): NativeSessionState | undefined {
    return this.states.get(ref.nativeId)
  }
}

class NonPreallocatingProvider implements ProviderCore {
  readonly capabilities: readonly SessionCapability[] = ['session.create']
  creates = 0
  async create(input: CreateSessionInputV1): Promise<CommandReceiptV1<CreateSessionReceiptDataV1>> {
    this.creates += 1
    if (input.initialPrompt === undefined) throw conductableError('UNSUPPORTED', 'create requires initialPrompt')
    throw conductableError('UNAVAILABLE', 'not exercised')
  }
  async execute(): Promise<CommandReceiptV1> {
    throw conductableError('UNAVAILABLE', 'not exercised')
  }
}

/** Durable ledger stand-in: survives a provider restart, keyed by requestId (single namespace here). */
class LedgerDriver {
  readonly records = new Map<RequestId, CreateSessionReceiptDataV1>()

  async create(provider: ProviderCore & { capabilities: readonly SessionCapability[] }, input: CreateSessionInputV1) {
    const existing = this.records.get(input.requestId)
    if (existing) return { replayed: true, data: existing }
    if (input.initialPrompt === undefined && !provider.capabilities.includes('session.createEmpty')) {
      return { error: conductableError('UNSUPPORTED', 'provider cannot create without initialPrompt') }
    }
    const receipt = await provider.create(input)
    if (receipt.data === undefined) throw new TypeError('accepted create must carry data')
    this.records.set(input.requestId, receipt.data)
    return { replayed: false, data: receipt.data }
  }

  owned(): OwnedSessionV1[] {
    return [...this.records.values()].map(d => ({ nativeId: d.sessionRef.nativeId, ownership: 'managed', nativeState: nativeStateOf(d) }))
  }
}

describe('create native state (M13)', () => {
  it('defines reserved and created and treats an absent state as created', () => {
    expect([...NATIVE_SESSION_STATES]).toEqual(['reserved', 'created'])
    const ref = makeSessionRef(PROVIDER, asNativeSessionId('n'))
    expect(nativeStateOf({ sessionRef: ref })).toBe('created')
    expect(nativeStateOf({ sessionRef: ref, nativeState: 'reserved' })).toBe('reserved')
  })

  it('goes from an empty create to reserved, then to created on the first send under the same SessionRef', async () => {
    const provider = new PreallocatingProvider()
    const ledger = new LedgerDriver()
    const created = await ledger.create(provider, { requestId: asRequestId('c1') })
    if (!created.data) throw new TypeError('expected create data')
    expect(nativeStateOf(created.data)).toBe('reserved')
    await provider.execute(created.data.sessionRef, { kind: 'send', requestId: asRequestId('s1'), content: 'hello' })
    expect(provider.nativeStarts).toBe(1)
    expect(provider.stateOf(created.data.sessionRef)).toBe('created')
  })

  it('restores a reserved session after a restart between create and first send without a second create', async () => {
    const ledger = new LedgerDriver()
    const first = new PreallocatingProvider()
    const created = await ledger.create(first, { requestId: asRequestId('c1') })
    if (!created.data) throw new TypeError('expected create data')

    const restarted = new PreallocatingProvider()
    await restarted.restoreOwnership(ledger.owned())
    const replay = await ledger.create(restarted, { requestId: asRequestId('c1') })
    expect(replay.replayed).toBe(true)
    expect(restarted.creates).toBe(0)
    await restarted.execute(created.data.sessionRef, { kind: 'send', requestId: asRequestId('s1'), content: 'hello' })
    expect(restarted.nativeStarts).toBe(1)
    expect(restarted.stateOf(created.data.sessionRef)).toBe('created')
  })

  it('rejects an empty create for a non-pre-allocating provider before any reservation or provider call', async () => {
    const provider = new NonPreallocatingProvider()
    const ledger = new LedgerDriver()
    const result = await ledger.create(provider, { requestId: asRequestId('c1') })
    expect(result.error?.code).toBe('UNSUPPORTED')
    expect(ledger.records.size).toBe(0)
    expect(provider.creates).toBe(0)
    await expect(provider.create({ requestId: asRequestId('c2') })).rejects.toMatchObject({ code: 'UNSUPPORTED' })
  })
})
