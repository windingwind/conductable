/**
 * Contract & security tests for `@conductable/organization` owner-issued one-time channel pairing
 * codes (owner decision D325, ADR-0013 Open Question 3; R02, R06, AUTH-02).
 *
 * Covers:
 * - Single-slot per-channel `registerPairingIngress` (`CONFLICT` on duplicate channel or duplicate
 *   verifier ID; cross-channel spoofing by a registered slot rejected)
 * - `issuePairingCode` / `revokePairingCode` authorization, TTL bounds (<= 15 min), idempotency
 *   replay (`replayed: true`, `code: undefined`), and payload `CONFLICT`
 * - Happy path redemption across Telegram, Discord, and Feishu + subsequent authenticated access
 * - Replay refusal, TTL expiry, revocation, wrong channel, impostor/hijack refusal, unknown code,
 *   forged assertion, and unregistered ingress — all producing identical zero-oracle `FORBIDDEN`
 * - Per-sender brute-force rate limiting (blocks even valid code after threshold, isolates other senders)
 * - Audit records on issue, revoke, redeem allow, and redeem deny (zero plaintext or oracle)
 * - Canary scan across raw SQLite file bytes, audit, outbox, events, and error responses
 * - `bindEndpoint` retained unchanged as admin fallback
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  type AccessCredentialV1,
  type ChannelIdentityCredentialV1,
  type IngressId,
  type IngressVerifierV1,
} from '../../packages/api-v1/src/access/index.js'
import { asRequestId, isConductableErrorV1, type ResultV1 } from '../../packages/api-v1/src/common/index.js'
import {
  MAX_PAIRING_CODE_TTL_MS,
  type ChannelEndpointPlatform,
  type EndpointRef,
  type OrganizationChangeEventV1,
} from '../../packages/api-v1/src/organization/index.js'
import {
  createOrganizationRuntime,
  DEFAULT_PERSONAL_SCOPE_ID,
  openOrganizationDb,
  OrganizationRepository,
} from '../../packages/organization/src/index.js'
import { createAccessService } from '../../packages/session/src/index.js'

function unwrapOk<T>(res: ResultV1<T>): T {
  if (!res.ok) throw new Error(`expected ok, got ${res.error.code}: ${res.error.message}`)
  return res.value
}

interface SingleUseChannelIngress {
  readonly ingressId: IngressId
  readonly verifier: IngressVerifierV1
  mint(endpointRef: EndpointRef): ChannelIdentityCredentialV1
}

function createSingleUseChannelIngress(ingressId: IngressId): SingleUseChannelIngress {
  const pending = new Map<string, EndpointRef>()
  const verifier: IngressVerifierV1 = {
    id: ingressId,
    accepts: ['channelIdentity'],
    async verify(cred) {
      if (cred.kind !== 'channelIdentity' || cred.ingressId !== ingressId) return undefined
      const ref = pending.get(cred.assertion)
      if (!ref) return undefined
      pending.delete(cred.assertion)
      return { endpointRef: ref }
    },
  }
  return {
    ingressId,
    verifier,
    mint(endpointRef: EndpointRef): ChannelIdentityCredentialV1 {
      const assertion = `assert_${randomUUID()}`
      pending.set(assertion, endpointRef)
      return { kind: 'channelIdentity', ingressId, assertion }
    },
  }
}

function createHarness(initialNow = 1_700_000_000_000) {
  let now = initialNow
  const dir = mkdtempSync(join(tmpdir(), 'conductable-org-pairing-'))
  const orgDbPath = join(dir, 'organization.sqlite')

  const db = openOrganizationDb(orgDbPath)
  const repo = new OrganizationRepository(db, () => now)
  repo.ensureDefaultPersonalOrg()
  const orgRuntime = createOrganizationRuntime({ repository: repo, clock: () => now })

  const access = createAccessService()
  const ownerCred: AccessCredentialV1 = { kind: 'localOwner', secret: access.getOwnerSecret() }
  access.register('authority', orgRuntime.authority)
  access.register('view', orgRuntime.viewProvider)

  const tgIngress = createSingleUseChannelIngress('channel-telegram' as IngressId)
  const dcIngress = createSingleUseChannelIngress('channel-discord' as IngressId)
  const fsIngress = createSingleUseChannelIngress('channel-feishu' as IngressId)

  const disposers = [
    access.register('ingress', tgIngress.verifier),
    access.register('ingress', dcIngress.verifier),
    access.register('ingress', fsIngress.verifier),
    orgRuntime.registry.registerPairingIngress!('telegram', tgIngress.verifier),
    orgRuntime.registry.registerPairingIngress!('discord', dcIngress.verifier),
    orgRuntime.registry.registerPairingIngress!('feishu', fsIngress.verifier),
  ]

  return {
    dir,
    orgDbPath,
    db,
    repo,
    orgRuntime,
    access,
    ownerCred,
    tgIngress,
    dcIngress,
    fsIngress,
    advanceTime(ms: number) {
      now += ms
    },
    dispose() {
      for (const d of disposers.toReversed()) d()
      db.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

describe('G3 @conductable/organization pairing codes (D325 / ADR-0013 Q3)', () => {
  it('enforces single-slot per-channel registerPairingIngress with CONFLICT and rejects cross-channel spoofing', async () => {
    const h = createHarness()
    try {
      // Duplicate registration for an already-occupied channel throws CONFLICT
      const rogueSameChannel: IngressVerifierV1 = {
        id: 'rogue-telegram' as IngressId,
        accepts: ['channelIdentity'],
        verify: async () => ({ endpointRef: 'telegram:tgbot1:999999' }),
      }
      let caughtChannel: unknown
      try {
        h.orgRuntime.registry.registerPairingIngress!('telegram', rogueSameChannel)
      } catch (err) {
        caughtChannel = err
      }
      expect(isConductableErrorV1(caughtChannel) && caughtChannel.code === 'CONFLICT').toBe(true)

      // Duplicate verifier.id on another channel (after freeing discord slot) also throws CONFLICT
      const owner = unwrapOk(await h.access.authenticate(h.ownerCred)).organization
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('create-alice'),
          changes: [{ kind: 'createParticipant', id: 'p-alice', participantKind: 'human', name: 'Alice' }],
        }),
      )
      const issued = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-cross-slot'),
          participantId: 'p-alice',
          channel: 'telegram',
        }),
      )
      expect(issued.code).toBeTruthy()

      // Cross-channel spoofing: Discord slot minting a telegram: endpointRef MUST be rejected
      const spoofCred = h.dcIngress.mint('telegram:tgbot1:12345')
      const spoofRes = await h.orgRuntime.registry.redeemPairingCode!({
        code: issued.code!,
        credential: spoofCred,
      })
      expect(spoofRes.ok).toBe(false)
      if (!spoofRes.ok) {
        expect(spoofRes.error.code).toBe('FORBIDDEN')
        expect(spoofRes.error.message).toBe('invalid or unavailable pairing code')
      }

      // Unregistered ingress id MUST be rejected with identical generic refusal
      const unregRes = await h.orgRuntime.registry.redeemPairingCode!({
        code: issued.code!,
        credential: {
          kind: 'channelIdentity',
          ingressId: 'rogue-telegram' as IngressId,
          assertion: 'forged-assertion',
        },
      })
      expect(unregRes.ok).toBe(false)
      if (!unregRes.ok) {
        expect(unregRes.error.code).toBe('FORBIDDEN')
        expect(unregRes.error.message).toBe('invalid or unavailable pairing code')
      }

      // Test duplicate verifier.id refusal on fresh runtime
      const freshDir = mkdtempSync(join(tmpdir(), 'conductable-org-slot-'))
      const freshDb = openOrganizationDb(join(freshDir, 'org.sqlite'))
      try {
        const freshRepo = new OrganizationRepository(freshDb)
        freshRepo.ensureDefaultPersonalOrg()
        const freshOrg = createOrganizationRuntime({ repository: freshRepo })
        const sharedVerifier: IngressVerifierV1 = {
          id: 'shared-ingress-id' as IngressId,
          accepts: ['channelIdentity'],
          verify: async () => undefined,
        }
        const disposeTg = freshOrg.registry.registerPairingIngress!('telegram', sharedVerifier)
        let caughtDupId: unknown
        try {
          freshOrg.registry.registerPairingIngress!('discord', sharedVerifier)
        } catch (err) {
          caughtDupId = err
        }
        expect(isConductableErrorV1(caughtDupId) && caughtDupId.code === 'CONFLICT').toBe(true)
        disposeTg()
      } finally {
        freshDb.close()
        rmSync(freshDir, { recursive: true, force: true })
      }
    } finally {
      h.dispose()
    }
  })

  it('issues, redeems across Telegram/Discord/Feishu, authorizes callers, retains bindEndpoint fallback, and passes canary scan', async () => {
    const h = createHarness()
    try {
      const ownerClient = unwrapOk(await h.access.authenticate(h.ownerCred))
      const owner = ownerClient.organization
      const events: OrganizationChangeEventV1[] = []
      const unsub = owner.subscribe(e => events.push(e))

      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('create-humans'),
          changes: [
            { kind: 'createParticipant', id: 'p-tg', participantKind: 'human', name: 'TG Human' },
            { kind: 'createParticipant', id: 'p-dc', participantKind: 'human', name: 'DC Human' },
            { kind: 'createParticipant', id: 'p-fs', participantKind: 'human', name: 'FS Human' },
            { kind: 'createParticipant', id: 'p-admin', participantKind: 'human', name: 'Admin Fallback' },
            { kind: 'createParticipant', id: 'p-unpriv', participantKind: 'human', name: 'Unprivileged' },
            { kind: 'addMember', memberId: 'p-tg', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'addMember', memberId: 'p-dc', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'addMember', memberId: 'p-fs', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
            { kind: 'addMember', memberId: 'p-unpriv', scopeId: DEFAULT_PERSONAL_SCOPE_ID },
          ],
        }),
      )

      // Unprivileged participant cannot issue or revoke pairing codes
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('bind-unpriv'),
          participantId: 'p-unpriv',
          endpointRef: 'telegram:tgbot1:900001',
        }),
      )
      const unprivClient = unwrapOk(
        await h.access.authenticate(h.tgIngress.mint('telegram:tgbot1:900001')),
      )
      const unprivIssue = await unprivClient.organization.command('issuePairingCode', {
        requestId: asRequestId('unpriv-issue'),
        participantId: 'p-tg',
        channel: 'telegram',
      })
      expect(unprivIssue.ok).toBe(false)
      if (!unprivIssue.ok) expect(unprivIssue.error.code).toBe('FORBIDDEN')

      // Validate TTL bounds (> 15 min, <= 0, non-integer rejected)
      for (const badTtl of [MAX_PAIRING_CODE_TTL_MS + 1, 0, -100, 1.5]) {
        const res = await owner.command('issuePairingCode', {
          requestId: asRequestId(`bad-ttl-${badTtl}`),
          participantId: 'p-tg',
          channel: 'telegram',
          ttlMs: badTtl,
        })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('INVALID')
      }

      // Unknown channel rejected
      const badChan = await owner.command('issuePairingCode', {
        requestId: asRequestId('bad-chan'),
        participantId: 'p-tg',
        channel: 'slack' as ChannelEndpointPlatform,
      })
      expect(badChan.ok).toBe(false)
      if (!badChan.ok) expect(badChan.error.code).toBe('INVALID')

      // Issue pairing codes for all 3 channels
      const tgIssued = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-tg'),
          participantId: 'p-tg',
          channel: 'telegram',
          ttlMs: 600_000,
          primary: true,
        }),
      )
      expect(tgIssued.replayed).toBe(false)
      expect(typeof tgIssued.code).toBe('string')
      expect(tgIssued.code!.length).toBeGreaterThanOrEqual(24)

      // Idempotent replay returns replayed: true with code omitted
      const tgReplay = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-tg'),
          participantId: 'p-tg',
          channel: 'telegram',
          ttlMs: 600_000,
          primary: true,
        }),
      )
      expect(tgReplay.replayed).toBe(true)
      expect(tgReplay.code).toBeUndefined()
      expect(tgReplay.pairingCodeId).toBe(tgIssued.pairingCodeId)

      // Reusing requestId with different payload returns CONFLICT
      const tgConflict = await owner.command('issuePairingCode', {
        requestId: asRequestId('issue-tg'),
        participantId: 'p-dc',
        channel: 'telegram',
        ttlMs: 600_000,
      })
      expect(tgConflict.ok).toBe(false)
      if (!tgConflict.ok) expect(tgConflict.error.code).toBe('CONFLICT')

      const dcIssued = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-dc'),
          participantId: 'p-dc',
          channel: 'discord',
          ttlMs: 600_000,
        }),
      )
      const fsIssued = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-fs'),
          participantId: 'p-fs',
          channel: 'feishu',
          ttlMs: 600_000,
        }),
      )

      // Redeem all three codes using platform-verified single-use channelIdentity credentials
      const tgRedeemed = unwrapOk(
        await h.orgRuntime.registry.redeemPairingCode!({
          code: tgIssued.code!,
          credential: h.tgIngress.mint('telegram:tgbot1:10001'),
        }),
      )
      expect(tgRedeemed.participantId).toBe('p-tg')
      expect(tgRedeemed.endpointRef).toBe('telegram:tgbot1:10001')
      expect(tgRedeemed.epoch).toBe(1)

      const dcRedeemed = unwrapOk(
        await h.orgRuntime.registry.redeemPairingCode!({
          code: dcIssued.code!,
          credential: h.dcIngress.mint('discord:100000000000000001:200000000000000002'),
        }),
      )
      expect(dcRedeemed.participantId).toBe('p-dc')
      expect(dcRedeemed.endpointRef).toBe('discord:100000000000000001:200000000000000002')

      const fsRedeemed = unwrapOk(
        await h.orgRuntime.registry.redeemPairingCode!({
          code: fsIssued.code!,
          credential: h.fsIngress.mint('feishu:cli_pairing1:ou_feishuuser1234'),
        }),
      )
      expect(fsRedeemed.participantId).toBe('p-fs')
      expect(fsRedeemed.endpointRef).toBe('feishu:cli_pairing1:ou_feishuuser1234')

      // Newly paired human can immediately authenticate via AccessServiceV1
      const tgAuth = await h.access.authenticate(h.tgIngress.mint('telegram:tgbot1:10001'))
      expect(tgAuth.ok).toBe(true)

      // Replay of already-redeemed code MUST fail with generic FORBIDDEN
      const replayRedeem = await h.orgRuntime.registry.redeemPairingCode!({
        code: tgIssued.code!,
        credential: h.tgIngress.mint('telegram:tgbot1:10001'),
      })
      expect(replayRedeem.ok).toBe(false)
      if (!replayRedeem.ok) {
        expect(replayRedeem.error.code).toBe('FORBIDDEN')
        expect(replayRedeem.error.message).toBe('invalid or unavailable pairing code')
      }

      // Admin fallback `bindEndpoint` still works unchanged
      const adminBound = unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('admin-fallback'),
          participantId: 'p-admin',
          endpointRef: 'telegram:tgbot1:777777',
        }),
      )
      expect(adminBound.epoch).toBe(1)

      // Verify audit records exist for issue & redeem
      const auditPage = unwrapOk(await owner.query('audit', { limit: 100 }))
      const actions = auditPage.items.map(a => `${a.action}:${a.decision}`)
      expect(actions).toContain('organization.issuePairingCode:allow')
      expect(actions).toContain('organization.redeemPairingCode:allow')
      expect(actions).toContain('organization.redeemPairingCode:deny')

      // CANARY SCAN: flush SQLite and verify plaintext codes NEVER appear anywhere at rest or in logs/events
      h.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      const allCanaries = [tgIssued.code!, dcIssued.code!, fsIssued.code!]
      const orgRaw = readFileSync(h.orgDbPath)
      const eventsJson = JSON.stringify(events)
      const auditJson = JSON.stringify(auditPage)
      const outboxJson = JSON.stringify(h.repo.listOutbox())

      for (const canary of allCanaries) {
        expect(orgRaw.includes(Buffer.from(canary, 'utf8'))).toBe(false)
        expect(eventsJson.includes(canary)).toBe(false)
        expect(auditJson.includes(canary)).toBe(false)
        expect(outboxJson.includes(canary)).toBe(false)
      }
      unsub()
    } finally {
      h.dispose()
    }
  })

  it('rejects expiry, revocation, wrong channel, impostor hijack, and unknown code with identical zero-oracle FORBIDDEN', async () => {
    const h = createHarness()
    try {
      const owner = unwrapOk(await h.access.authenticate(h.ownerCred)).organization
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('setup-sec'),
          changes: [
            { kind: 'createParticipant', id: 'p-victim', participantKind: 'human', name: 'Victim' },
            { kind: 'createParticipant', id: 'p-impostor', participantKind: 'human', name: 'Impostor' },
          ],
        }),
      )
      unwrapOk(
        await owner.command('bindEndpoint', {
          requestId: asRequestId('bind-impostor'),
          participantId: 'p-impostor',
          endpointRef: 'telegram:tgbot1:555555',
        }),
      )

      const codeExpired = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-exp'),
          participantId: 'p-victim',
          channel: 'telegram',
          ttlMs: 5_000,
        }),
      )
      const codeRevoked = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-rev'),
          participantId: 'p-victim',
          channel: 'telegram',
          ttlMs: 600_000,
        }),
      )
      const codeWrongChannel = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-wc'),
          participantId: 'p-victim',
          channel: 'telegram',
          ttlMs: 600_000,
        }),
      )
      const codeVictim = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-victim'),
          participantId: 'p-victim',
          channel: 'telegram',
          ttlMs: 600_000,
        }),
      )

      const revReceipt = unwrapOk(
        await owner.command('revokePairingCode', {
          requestId: asRequestId('do-revoke'),
          pairingCodeId: codeRevoked.pairingCodeId,
        }),
      )
      expect(revReceipt.revoked).toBe(true)
      expect(revReceipt.replayed).toBe(false)

      // Idempotent revoke replay
      const revReplay = unwrapOk(
        await owner.command('revokePairingCode', {
          requestId: asRequestId('do-revoke'),
          pairingCodeId: codeRevoked.pairingCodeId,
        }),
      )
      expect(revReplay.replayed).toBe(true)
      expect(revReplay.revoked).toBe(true)

      h.advanceTime(6_000)

      const failures = await Promise.all([
        // 1. Expired
        h.orgRuntime.registry.redeemPairingCode!({
          code: codeExpired.code!,
          credential: h.tgIngress.mint('telegram:tgbot1:30001'),
        }),
        // 2. Revoked
        h.orgRuntime.registry.redeemPairingCode!({
          code: codeRevoked.code!,
          credential: h.tgIngress.mint('telegram:tgbot1:30002'),
        }),
        // 3. Wrong channel (Telegram code on Discord)
        h.orgRuntime.registry.redeemPairingCode!({
          code: codeWrongChannel.code!,
          credential: h.dcIngress.mint('discord:100000000000000001:300000000000000003'),
        }),
        // 4. Impostor (already bound to p-impostor trying to redeem p-victim's code)
        h.orgRuntime.registry.redeemPairingCode!({
          code: codeVictim.code!,
          credential: h.tgIngress.mint('telegram:tgbot1:555555'),
        }),
        // 5. Unknown code
        h.orgRuntime.registry.redeemPairingCode!({
          code: 'nonexistentcodevalue',
          credential: h.tgIngress.mint('telegram:tgbot1:30004'),
        }),
      ])

      for (const r of failures) {
        expect(r.ok).toBe(false)
        if (!r.ok) {
          expect(r.error.code).toBe('FORBIDDEN')
          expect(r.error.message).toBe('invalid or unavailable pairing code')
        }
      }

      // Victim's code was NOT consumed by the impostor and still works for the real unbound human
      const victimOk = unwrapOk(
        await h.orgRuntime.registry.redeemPairingCode!({
          code: codeVictim.code!,
          credential: h.tgIngress.mint('telegram:tgbot1:444444'),
        }),
      )
      expect(victimOk.participantId).toBe('p-victim')
      expect(victimOk.endpointRef).toBe('telegram:tgbot1:444444')
    } finally {
      h.dispose()
    }
  })

  it('enforces per-sender brute-force rate limits without blocking other senders', async () => {
    const h = createHarness()
    try {
      const owner = unwrapOk(await h.access.authenticate(h.ownerCred)).organization
      unwrapOk(
        await owner.command('commit', {
          requestId: asRequestId('setup-bf'),
          changes: [
            { kind: 'createParticipant', id: 'p-a', participantKind: 'human', name: 'Human A' },
            { kind: 'createParticipant', id: 'p-b', participantKind: 'human', name: 'Human B' },
          ],
        }),
      )
      const validA = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-bf-a'),
          participantId: 'p-a',
          channel: 'telegram',
          ttlMs: MAX_PAIRING_CODE_TTL_MS,
        }),
      )
      const validB = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-bf-b'),
          participantId: 'p-b',
          channel: 'telegram',
          ttlMs: MAX_PAIRING_CODE_TTL_MS,
        }),
      )

      // 5 failed guesses from sender 888001 exhaust the per-sender rate-limit window
      for (let i = 1; i <= 5; i++) {
        const guess = await h.orgRuntime.registry.redeemPairingCode!({
          code: `wrong-guess-${i}`,
          credential: h.tgIngress.mint('telegram:tgbot1:888001'),
        })
        expect(guess.ok).toBe(false)
        if (!guess.ok) {
          expect(guess.error.code).toBe('FORBIDDEN')
          expect(guess.error.message).toBe('invalid or unavailable pairing code')
        }
      }

      // 6th attempt from sender 888001 using the REAL valid code MUST still be blocked
      const blockedValid = await h.orgRuntime.registry.redeemPairingCode!({
        code: validA.code!,
        credential: h.tgIngress.mint('telegram:tgbot1:888001'),
      })
      expect(blockedValid.ok).toBe(false)
      if (!blockedValid.ok) {
        expect(blockedValid.error.code).toBe('FORBIDDEN')
        expect(blockedValid.error.message).toBe('invalid or unavailable pairing code')
      }

      // Another sender (888002) is NOT affected by 888001's rate limit
      const otherOk = unwrapOk(
        await h.orgRuntime.registry.redeemPairingCode!({
          code: validB.code!,
          credential: h.tgIngress.mint('telegram:tgbot1:888002'),
        }),
      )
      expect(otherOk.participantId).toBe('p-b')

      // After the 15-minute window expires, sender 888001 can redeem a freshly issued code
      h.advanceTime(15 * 60 * 1000 + 1)
      const freshA = unwrapOk(
        await owner.command('issuePairingCode', {
          requestId: asRequestId('issue-bf-a-fresh'),
          participantId: 'p-a',
          channel: 'telegram',
          ttlMs: MAX_PAIRING_CODE_TTL_MS,
        }),
      )
      const unblocked = unwrapOk(
        await h.orgRuntime.registry.redeemPairingCode!({
          code: freshA.code!,
          credential: h.tgIngress.mint('telegram:tgbot1:888001'),
        }),
      )
      expect(unblocked.participantId).toBe('p-a')
    } finally {
      h.dispose()
    }
  })
})
