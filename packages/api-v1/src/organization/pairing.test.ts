import { describe, expect, it } from 'vitest'
import {
  isValidPairingCodeTtlMs,
  MAX_PAIRING_CODE_TTL_MS,
  type IssuePairingCodeInputV1,
  type IssuePairingCodeReceiptV1,
  type OrganizationCommandsV1,
  type OrganizationRegistryV1,
  type RedeemPairingCodeInputV1,
  type RedeemPairingCodeReceiptV1,
  type RevokePairingCodeInputV1,
  type RevokePairingCodeReceiptV1,
} from './index.js'

describe('organization pairing contract (D325 / ADR-0013 Q3)', () => {
  it('caps MAX_PAIRING_CODE_TTL_MS at 15 minutes and validates TTL bounds', () => {
    expect(MAX_PAIRING_CODE_TTL_MS).toBe(15 * 60 * 1000)
    expect(isValidPairingCodeTtlMs(1)).toBe(true)
    expect(isValidPairingCodeTtlMs(60_000)).toBe(true)
    expect(isValidPairingCodeTtlMs(MAX_PAIRING_CODE_TTL_MS)).toBe(true)

    expect(isValidPairingCodeTtlMs(0)).toBe(false)
    expect(isValidPairingCodeTtlMs(-1)).toBe(false)
    expect(isValidPairingCodeTtlMs(MAX_PAIRING_CODE_TTL_MS + 1)).toBe(false)
    expect(isValidPairingCodeTtlMs(1.5)).toBe(false)
    expect(isValidPairingCodeTtlMs(Number.NaN)).toBe(false)
    expect(isValidPairingCodeTtlMs(Number.POSITIVE_INFINITY)).toBe(false)
  })

  it('exposes additive command and registry types without breaking legacy registry implementers', () => {
    const legacyRegistry: OrganizationRegistryV1 = {
      register: () => () => {},
    }
    expect(typeof legacyRegistry.register).toBe('function')
    expect(legacyRegistry.registerPairingIngress).toBeUndefined()
    expect(legacyRegistry.redeemPairingCode).toBeUndefined()

    const issueIn: IssuePairingCodeInputV1 = {
      requestId: 'req-1' as IssuePairingCodeInputV1['requestId'],
      participantId: 'p-human',
      channel: 'telegram',
      ttlMs: 300_000,
    }
    const issueOut: IssuePairingCodeReceiptV1 = {
      requestId: issueIn.requestId,
      pairingCodeId: 'pc-1',
      participantId: issueIn.participantId,
      channel: issueIn.channel,
      expiresAt: '2027-01-02T12:15:00.000Z' as IssuePairingCodeReceiptV1['expiresAt'],
      replayed: true,
    }
    const revokeIn: RevokePairingCodeInputV1 = {
      requestId: 'req-2' as RevokePairingCodeInputV1['requestId'],
      pairingCodeId: 'pc-1',
    }
    const revokeOut: RevokePairingCodeReceiptV1 = {
      requestId: revokeIn.requestId,
      pairingCodeId: revokeIn.pairingCodeId,
      revoked: true,
      replayed: false,
    }
    const redeemIn: RedeemPairingCodeInputV1 = {
      code: 'sample-code',
      credential: {
        kind: 'channelIdentity',
        ingressId: 'channel-telegram' as RedeemPairingCodeInputV1['credential']['ingressId'],
        assertion: 'sample-assertion',
      },
    }
    const redeemOut: RedeemPairingCodeReceiptV1 = {
      bindingId: 'b-1',
      participantId: 'p-human',
      endpointRef: 'telegram:bot1:123456',
      epoch: 1,
    }

    type _IssueCheck = OrganizationCommandsV1['issuePairingCode'] extends {
      readonly input: IssuePairingCodeInputV1
      readonly output: IssuePairingCodeReceiptV1
    }
      ? true
      : never
    type _RevokeCheck = OrganizationCommandsV1['revokePairingCode'] extends {
      readonly input: RevokePairingCodeInputV1
      readonly output: RevokePairingCodeReceiptV1
    }
      ? true
      : never
    const typeChecks: [_IssueCheck, _RevokeCheck] = [true, true]

    expect(typeChecks).toEqual([true, true])
    expect(issueOut.code).toBeUndefined()
    expect(revokeOut.revoked).toBe(true)
    expect(redeemIn.credential.kind).toBe('channelIdentity')
    expect(redeemOut.epoch).toBe(1)
  })
})
