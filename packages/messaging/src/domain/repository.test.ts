/**
 * Colocated unit tests for `MessagingRepository` atomic commits, rollback,
 * requestId dedupe, forged sender rejection, and explicit-ack-only semantics.
 */
import type { SendMessageRequestV1 } from '@conductable/api-v1/messaging'
import { describe, expect, it } from 'vitest'
import { openMessagingDb, resolveMessagingDbPath } from '../infra/sqlite.js'
import { MessagingError } from './errors.js'
import { MessagingRepository } from './repository.js'

const SENDER_A = { participantId: 'p_a', endpointRef: 'dsh:sess-a', epoch: 1 }
const SENDER_B = { participantId: 'p_b', endpointRef: 'codex:sess-b', epoch: 1 }

describe('MessagingRepository', () => {
  it('fails closed when profileContext or dshPath is missing and no explicit dbPath override is set', () => {
    expect(() => resolveMessagingDbPath(undefined)).toThrowError(MessagingError)
    expect(resolveMessagingDbPath(undefined, ':memory:')).toBe(':memory:')
  })

  it('rejects payload-supplied from field and rolls back message+delivery+outbox on failure', () => {
    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => 1000)
      const spoofed = {
        requestId: 'r-spoof',
        from: 'owner',
        to: 'p_b',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'spoof' }],
        delivery: 'inbox',
      } as unknown as SendMessageRequestV1
      expect(() => repo.send(SENDER_A, spoofed)).toThrowError(MessagingError)

      expect(() =>
        repo.send(
          SENDER_A,
          {
            requestId: 'r-fail',
            to: 'p_b',
            scopeId: 'personal',
            kind: 'direct',
            content: [{ kind: 'text', text: 'will rollback' }],
            delivery: 'inbox',
          },
          () => {
            throw new Error('injected-tx-fault')
          },
        ),
      ).toThrow('injected-tx-fault')
      expect(repo.inbox({ participantId: 'p_b' })).toEqual([])
    } finally {
      db.close()
    }
  })

  it('deduplicates requestId and transitions to processed only on explicit recipient ack after delivered', () => {
    const db = openMessagingDb(':memory:')
    try {
      const repo = new MessagingRepository(db, () => 2000)
      const r1 = repo.send(SENDER_A, {
        requestId: 'r-1',
        to: 'p_b',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'hello' }],
        delivery: 'inbox',
      })
      expect(r1.state).toBe('accepted')
      expect(r1.deduplicated).toBe(false)

      const dup = repo.send(SENDER_A, {
        requestId: 'r-1',
        to: 'p_b',
        scopeId: 'personal',
        kind: 'direct',
        content: [{ kind: 'text', text: 'hello' }],
        delivery: 'inbox',
      })
      expect(dup.deduplicated).toBe(true)
      expect(dup.deliveryId).toBe(r1.deliveryId)

      // Cannot ack while still only `accepted`
      expect(() => repo.ack(SENDER_B, { requestId: 'ack-early', deliveryId: r1.deliveryId })).toThrowError(MessagingError)

      const claimed = repo.claimNextOutbox(2000, 5000)
      if (!claimed) throw new Error('expected claimed outbox')
      repo.markDelivered(r1.deliveryId, claimed.outboxId, 'inbox:p_b', undefined, 2001)

      // Non-recipient cannot ack
      expect(() => repo.ack(SENDER_A, { requestId: 'ack-wrong', deliveryId: r1.deliveryId })).toThrowError(MessagingError)

      const acked = repo.ack(SENDER_B, { requestId: 'ack-1', deliveryId: r1.deliveryId })
      expect(acked.state).toBe('processed')
      expect(repo.deliveryStatus(r1.deliveryId)?.state).toBe('processed')
    } finally {
      db.close()
    }
  })
})
