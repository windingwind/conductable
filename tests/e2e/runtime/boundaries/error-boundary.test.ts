/**
 * M2 Integration Candidate joint gate for audit m4 (`tests/e2e/runtime/boundaries/`):
 * Error boundary enforcement across `@conductable/organization`, `@conductable/messaging`,
 * `@conductable/session`, and `@conductable/agent-tools` / `AccessServiceV1`.
 *
 * Injects real SQLite errors (`SQLITE_BUSY`, constraint/trigger aborts), provider RPC errors
 * carrying native text, and thrown non-Error values into each composed package path, asserting
 * callers receive a `ConductableErrorV1` with a stable code and fixed fallback message and that
 * no raw native text, SQL, or sentinel secret leaks into errors, events, or ledgers.
 */
import { rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { IngressId, IngressVerifierV1 } from '../../../../packages/api-v1/src/access/index.js'
import {
  asRequestId,
  conductableError,
  isConductableErrorV1,
} from '../../../../packages/api-v1/src/common/index.js'
import type {
  RuntimeEventV1,
  RuntimeProviderV1,
  ToolAttachmentResolverV1,
} from '../../../../packages/api-v1/src/session/index.js'
import { AGENT_TOOLS_DSH_INGRESS_ID } from '../../../../packages/agent-tools/src/index.js'
import {
  MessagingRepository,
  createMessagingRuntime,
  openMessagingDb,
} from '../../../../packages/messaging/src/index.js'
import {
  DEFAULT_PERSONAL_SCOPE_ID,
  OrganizationRepository,
  createOrganizationRuntime,
  openOrganizationDb,
} from '../../../../packages/organization/src/index.js'
import { createAccessService } from '../../../../packages/session/src/index.js'
import {
  assertNoSecretLeak,
  composeM2Stack,
  createE2eFakeProvider,
  makeE2eTempDir,
  unwrapErr,
  unwrapOk,
  type ComposedM2Stack,
} from '../../support/compose.js'

const SENTINEL_SECRET = 'sk-sentinel-boundary-secret-987654321'
const SENTINEL_SQL = 'SELECT secret_col FROM internal_vault_table'
const SENTINEL_RPC = 'ECONNREFUSED unix:///private/harness-rpc.sock'
const FORBIDDEN_SNIPPETS = [SENTINEL_SECRET, SENTINEL_SQL, SENTINEL_RPC] as const

describe('M2 runtime joint gate: audit m4 error boundaries', () => {
  it('maps real SQLite trigger/constraint aborts and SQLITE_BUSY in organization without leaking SQL or secrets', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-m4-org' })
    const lockDir = makeE2eTempDir('l8-m4-org-busy')
    const busyDbPath = join(lockDir, 'org-busy.sqlite')
    let rawHandle: DatabaseSync | undefined
    let busyOrgDb: DatabaseSync | undefined
    let lockerDb: DatabaseSync | undefined

    try {
      const owner = await stack.authenticateOwner()

      // 1. Real SQLite abort/constraint error carrying raw SQL + secret inside composed orgDb.
      rawHandle = new DatabaseSync(stack.orgDbPath)
      rawHandle.exec(`
        CREATE TRIGGER trg_fail_participant
        BEFORE INSERT ON participants
        WHEN NEW.id = 'p_trigger_abort'
        BEGIN
          SELECT RAISE(ABORT, '${SENTINEL_SQL} ${SENTINEL_SECRET}');
        END;
      `)

      const triggerErr = unwrapErr(
        await owner.organization.command('commit', {
          requestId: asRequestId('m4-org-trigger'),
          changes: [{ kind: 'createParticipant', id: 'p_trigger_abort', participantKind: 'agent', name: 'Boom' }],
        }),
      )
      expect(isConductableErrorV1(triggerErr)).toBe(true)
      expect(triggerErr.code).toBe('UNAVAILABLE')
      expect(triggerErr.message).toBe('storage operation failed')
      assertNoSecretLeak(triggerErr, FORBIDDEN_SNIPPETS, 'org trigger error')

      // 2. Real SQLITE_BUSY (errcode 5) via an exclusive lock held by another connection.
      busyOrgDb = openOrganizationDb(busyDbPath, 'WAL')
      busyOrgDb.exec('PRAGMA busy_timeout = 10')
      const busyRepo = new OrganizationRepository(busyOrgDb, stack.clock.nowMs)
      busyRepo.ensureDefaultPersonalOrg()
      const busyRuntime = createOrganizationRuntime({ repository: busyRepo, clock: stack.clock.nowMs })
      const busyAccess = createAccessService()
      busyAccess.register('authority', busyRuntime.authority)
      busyAccess.register('view', busyRuntime.viewProvider)
      const busyOwner = unwrapOk(
        await busyAccess.authenticate({ kind: 'localOwner', secret: busyAccess.getOwnerSecret() }),
      )

      lockerDb = new DatabaseSync(busyDbPath)
      lockerDb.exec('BEGIN EXCLUSIVE')
      try {
        const busyErr = unwrapErr(
          await busyOwner.organization.command('commit', {
            requestId: asRequestId('m4-org-busy'),
            changes: [{ kind: 'createParticipant', id: 'p_busy', participantKind: 'agent', name: 'Busy' }],
          }),
        )
        expect(isConductableErrorV1(busyErr)).toBe(true)
        expect(busyErr.code).toBe('UNAVAILABLE')
        expect(busyErr.message).toBe('storage operation failed')
        expect(busyErr.detail?.['sqliteErrcode']).toBe(5)
        assertNoSecretLeak(busyErr, ['SQLITE_BUSY', 'database is locked', ...FORBIDDEN_SNIPPETS], 'org SQLITE_BUSY')
      } finally {
        lockerDb.exec('ROLLBACK')
        busyAccess.dispose()
      }
    } finally {
      lockerDb?.close()
      busyOrgDb?.close()
      rawHandle?.close()
      rmSync(lockDir, { recursive: true, force: true })
      await stack.dispose({ removeDataDir: true })
    }
  })

  it('maps real SQLite errors and thrown non-Error values in messaging without leaking SQL or secrets', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({ dirPrefix: 'l8-m4-msg' })
    const lockDir = makeE2eTempDir('l8-m4-msg-busy')
    const busyDbPath = join(lockDir, 'msg-busy.sqlite')
    let rawHandle: DatabaseSync | undefined
    let busyMsgDb: DatabaseSync | undefined
    let lockerDb: DatabaseSync | undefined

    try {
      const owner = await stack.authenticateOwner()
      unwrapOk(
        await owner.organization.command('commit', {
          requestId: asRequestId('m4-msg-seed'),
          changes: [
            { kind: 'createParticipant', id: 'p_a', participantKind: 'agent', name: 'A' },
            { kind: 'createParticipant', id: 'p_b', participantKind: 'agent', name: 'B' },
            { kind: 'grantCapability', principalId: 'p_a', capability: '*', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )
      unwrapOk(
        await owner.organization.command('bindEndpoint', {
          requestId: asRequestId('m4-msg-bind-a'),
          participantId: 'p_a',
          endpointRef: 'dsh:a',
          primary: true,
        }),
      )
      const agentA = unwrapOk(
        await stack.access.authenticate({
          kind: 'hostCall',
          ingressId: AGENT_TOOLS_DSH_INGRESS_ID,
          context: { agent: 'a' },
        }),
      )

      // 1. Real SQLite abort trigger carrying SQL + secret on messages table.
      rawHandle = new DatabaseSync(stack.msgDbPath)
      rawHandle.exec(`
        CREATE TRIGGER trg_fail_message
        BEFORE INSERT ON messages
        WHEN NEW.to_id = 'p_b'
        BEGIN
          SELECT RAISE(ABORT, '${SENTINEL_SQL} ${SENTINEL_SECRET}');
        END;
      `)

      const msgErr = unwrapErr(
        await agentA.messaging.command('send', {
          requestId: asRequestId('m4-msg-trigger'),
          to: 'p_b',
          scopeId: DEFAULT_PERSONAL_SCOPE_ID,
          kind: 'direct',
          content: [{ kind: 'text', text: 'hello' }],
          delivery: 'inbox',
        }),
      )
      expect(isConductableErrorV1(msgErr)).toBe(true)
      expect(msgErr.code).toBe('UNAVAILABLE')
      expect(msgErr.message).toBe('storage operation failed')
      assertNoSecretLeak(msgErr, FORBIDDEN_SNIPPETS, 'messaging trigger error')

      // 2. Real SQLITE_BUSY (errcode 5) on messaging SQLite DB.
      busyMsgDb = openMessagingDb(busyDbPath, 'WAL')
      busyMsgDb.exec('PRAGMA busy_timeout = 10')
      const busyMsgRepo = new MessagingRepository(busyMsgDb, stack.clock.nowMs)
      const busyMsgRuntime = createMessagingRuntime({ repository: busyMsgRepo, clock: stack.clock.nowMs })
      const busyAccess = createAccessService()
      busyAccess.register('view', busyMsgRuntime.viewProvider)
      const busyOwner = unwrapOk(
        await busyAccess.authenticate({ kind: 'localOwner', secret: busyAccess.getOwnerSecret() }),
      )

      lockerDb = new DatabaseSync(busyDbPath)
      lockerDb.exec('BEGIN EXCLUSIVE')
      try {
        const busyErr = unwrapErr(
          await busyOwner.messaging.command('send', {
            requestId: asRequestId('m4-msg-busy'),
            to: 'p_b',
            scopeId: DEFAULT_PERSONAL_SCOPE_ID,
            kind: 'direct',
            content: [{ kind: 'text', text: 'busy' }],
            delivery: 'inbox',
          }),
        )
        expect(isConductableErrorV1(busyErr)).toBe(true)
        expect(busyErr.code).toBe('UNAVAILABLE')
        expect(busyErr.message).toBe('storage operation failed')
        expect(busyErr.detail?.['sqliteErrcode']).toBe(5)
        assertNoSecretLeak(busyErr, ['SQLITE_BUSY', 'database is locked', ...FORBIDDEN_SNIPPETS], 'msg SQLITE_BUSY')
      } finally {
        lockerDb.exec('ROLLBACK')
        busyAccess.dispose()
      }
    } finally {
      lockerDb?.close()
      busyMsgDb?.close()
      rawHandle?.close()
      rmSync(lockDir, { recursive: true, force: true })
      await stack.dispose({ removeDataDir: true })
    }
  })

  it('maps provider RPC errors and thrown non-Error values in session + resolver + access without leaking into receipts, ledger, or events', async () => {
    const stack: ComposedM2Stack = await composeM2Stack({
      dirPrefix: 'l8-m4-session',
      includeAgentTools: false,
    })
    const baseProv = createE2eFakeProvider({ id: 'fake:m4-prov', harness: 'm4', clock: stack.clock })

    let throwMode: 'none' | 'rpc-error' | 'non-error-string' | 'spoofed-dto' = 'none'
    let resolverThrowMode: 'none' | 'raw-error' | 'non-error-object' = 'none'

    const faultyResolver: ToolAttachmentResolverV1 = {
      async resolve(lookup) {
        if (lookup.kind === 'sessionRef') {
          if (resolverThrowMode === 'raw-error') {
            throw new Error(`resolver native error: ${SENTINEL_RPC} ${SENTINEL_SECRET}`)
          }
          if (resolverThrowMode === 'non-error-object') {
            throw { code: 'FORBIDDEN', message: SENTINEL_SECRET, extraKey: 'invalidates-dto' }
          }
        }
        return undefined
      },
      async confirm() {
        throw conductableError('UNSUPPORTED', 'unused')
      },
      async release() {},
    }

    const faultyProvider: RuntimeProviderV1 = {
      ...baseProv.provider,
      async capabilities(ref) {
        if (throwMode === 'rpc-error') {
          throw new Error(`native provider RPC failed: ${SENTINEL_RPC} ${SENTINEL_SECRET}`)
        }
        if (throwMode === 'non-error-string') {
          throw `non-error raw string ${SENTINEL_SECRET}`
        }
        return baseProv.provider.capabilities(ref)
      },
      async execute(ref, cmd, opts) {
        if (cmd.kind === 'send') {
          if (throwMode === 'rpc-error') {
            throw new Error(`execute RPC failure: ${SENTINEL_RPC} ${SENTINEL_SECRET}`)
          }
          if (throwMode === 'non-error-string') {
            throw `raw string failure ${SENTINEL_SECRET}`
          }
          if (throwMode === 'spoofed-dto') {
            // Extra property disqualifies it as a ConductableErrorV1 DTO -> must map to fallback.
            throw { code: 'FORBIDDEN', message: SENTINEL_SECRET, nativeStack: SENTINEL_RPC }
          }
        }
        return baseProv.provider.execute(ref, cmd, opts)
      },
    }

    const receivedEvents: RuntimeEventV1[] = []
    let disposeResolver: (() => void) | undefined
    let disposeIngress1: (() => void) | undefined
    let disposeIngress2: (() => void) | undefined

    try {
      disposeResolver = stack.session.register('toolAttachmentResolver', faultyResolver)
      await stack.registerProvider(faultyProvider)
      const owner = await stack.authenticateOwner()
      const unsub = owner.session.subscribe({}, ev => receivedEvents.push(ev))

      try {
        const created = unwrapOk(
          await owner.session.command('create', {
            providerInstanceId: baseProv.providerId,
            requestId: asRequestId('m4-sess-create'),
            title: 'Error boundary session',
          }),
        )
        const sessionId = created.sessionId
        if (!sessionId) throw new Error('expected sessionId')

        // 1. Query throwing native RPC Error -> fixed fallback ConductableErrorV1.
        throwMode = 'rpc-error'
        const capErr = unwrapErr(await owner.session.query('capabilities', { sessionId }))
        expect(capErr).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
        assertNoSecretLeak(capErr, FORBIDDEN_SNIPPETS, 'capabilities RPC error')

        // 2. Query throwing raw non-Error string -> fixed fallback ConductableErrorV1.
        throwMode = 'non-error-string'
        const capStrErr = unwrapErr(await owner.session.query('capabilities', { sessionId }))
        expect(capStrErr).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
        assertNoSecretLeak(capStrErr, FORBIDDEN_SNIPPETS, 'capabilities non-Error')

        // 3. Command execute throwing native RPC Error -> IN_DOUBT with exact fixed fallback message, zero leak.
        throwMode = 'rpc-error'
        const sendRpc = unwrapOk(
          await owner.session.command('send', {
            sessionId,
            requestId: asRequestId('m4-send-rpc'),
            content: 'trigger rpc error',
          }),
        )
        expect(sendRpc.state).toBe('in-doubt')
        expect(sendRpc.error).toEqual({
          code: 'IN_DOUBT',
          message: "Uncertain outcome for 'send'; reconcile via snapshot",
        })
        assertNoSecretLeak(sendRpc, FORBIDDEN_SNIPPETS, 'send RPC receipt')

        // 4. Command execute throwing spoofed DTO with extra fields -> failed with fixed UNAVAILABLE fallback, zero secret leak.
        throwMode = 'spoofed-dto'
        const sendSpoof = unwrapOk(
          await owner.session.command('send', {
            sessionId,
            requestId: asRequestId('m4-send-spoof'),
            content: 'trigger spoofed dto',
          }),
        )
        expect(sendSpoof.state).toBe('failed')
        expect(sendSpoof.error).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
        assertNoSecretLeak(sendSpoof, FORBIDDEN_SNIPPETS, 'send spoofed DTO receipt')

        // 5. ToolAttachmentResolverV1 throwing raw Error / non-Error object -> failed with fixed UNAVAILABLE fallback.
        throwMode = 'none'
        resolverThrowMode = 'raw-error'
        const sendResolverErr = unwrapOk(
          await owner.session.command('send', {
            sessionId,
            requestId: asRequestId('m4-send-res-err'),
            content: 'trigger resolver raw error',
          }),
        )
        expect(sendResolverErr.state).toBe('failed')
        expect(sendResolverErr.error).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
        assertNoSecretLeak(sendResolverErr, FORBIDDEN_SNIPPETS, 'resolver raw error receipt')

        resolverThrowMode = 'non-error-object'
        const sendResolverObj = unwrapOk(
          await owner.session.command('send', {
            sessionId,
            requestId: asRequestId('m4-send-res-obj'),
            content: 'trigger resolver non-error',
          }),
        )
        expect(sendResolverObj.state).toBe('failed')
        expect(sendResolverObj.error).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
        assertNoSecretLeak(sendResolverObj, FORBIDDEN_SNIPPETS, 'resolver non-error receipt')

        // Verify entire persisted session command ledger and all captured events contain zero leaked text.
        assertNoSecretLeak(stack.sessionRepo.listLedger(), FORBIDDEN_SNIPPETS, 'session command ledger')
        assertNoSecretLeak(receivedEvents, FORBIDDEN_SNIPPETS, 'session events')

        // 6. AccessServiceV1 ingress verifier throwing raw Error and non-Error -> fixed UNAVAILABLE fallback.
        const errIngressId = 'test:err-ingress' as IngressId
        const nonErrIngressId = 'test:non-err-ingress' as IngressId
        const errIngress: IngressVerifierV1 = {
          id: errIngressId,
          accepts: ['hostCall'],
          async verify() {
            throw new Error(`ingress native crash: ${SENTINEL_RPC} ${SENTINEL_SECRET}`)
          },
        }
        const nonErrIngress: IngressVerifierV1 = {
          id: nonErrIngressId,
          accepts: ['hostCall'],
          async verify() {
            throw { leaked: SENTINEL_SECRET }
          },
        }
        disposeIngress1 = stack.access.register('ingress', errIngress)
        disposeIngress2 = stack.access.register('ingress', nonErrIngress)

        const authErr1 = unwrapErr(
          await stack.access.authenticate({ kind: 'hostCall', ingressId: errIngressId, context: {} }),
        )
        expect(authErr1).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
        assertNoSecretLeak(authErr1, FORBIDDEN_SNIPPETS, 'access raw Error')

        const authErr2 = unwrapErr(
          await stack.access.authenticate({ kind: 'hostCall', ingressId: nonErrIngressId, context: {} }),
        )
        expect(authErr2).toEqual({ code: 'UNAVAILABLE', message: 'internal error' })
        assertNoSecretLeak(authErr2, FORBIDDEN_SNIPPETS, 'access non-Error')
      } finally {
        unsub()
      }
    } finally {
      disposeIngress2?.()
      disposeIngress1?.()
      disposeResolver?.()
      baseProv.dispose()
      await stack.dispose({ removeDataDir: true })
    }
  })
})
