/**
 * Colocated unit tests for `OrganizationRepository` transactions, rollback, CAS,
 * idempotency, binding epochs, and fail-closed profile-scoped DB path resolution.
 */
import { asRequestId, type IdentityNamespace } from '@conductable/api-v1/common'
import { describe, expect, it } from 'vitest'
import { openOrganizationDb, resolveOrganizationDbPath } from '../infra/sqlite.js'
import { OrganizationError } from './errors.js'
import {
  DEFAULT_OWNER_PARTICIPANT_ID,
  OrganizationRepository,
} from './repository.js'

const OWNER_NS = 'ns:owner' as IdentityNamespace

describe('OrganizationRepository', () => {
  it('fails closed when profileContext or dshPath is missing and no explicit dbPath override is set', () => {
    expect(() => resolveOrganizationDbPath(undefined)).toThrowError(OrganizationError)
    expect(() => resolveOrganizationDbPath({ get: () => undefined })).toThrowError(OrganizationError)
    expect(resolveOrganizationDbPath(undefined, ':memory:')).toBe(':memory:')
  })

  it('rolls back both entity and outbox rows on injected failure before commit', () => {
    const db = openOrganizationDb(':memory:')
    try {
      const repo = new OrganizationRepository(db, () => 1000)
      repo.ensureDefaultPersonalOrg()
      const beforeOutbox = repo.listOutbox().length

      expect(() =>
        repo.commit(
          OWNER_NS,
          DEFAULT_OWNER_PARTICIPANT_ID,
          {
            requestId: asRequestId('req-rollback'),
            changes: [{ kind: 'createParticipant', id: 'p_fail', participantKind: 'agent', name: 'WillRollback' }],
          },
          () => {
            throw new Error('injected-mid-tx-fault')
          },
        ),
      ).toThrow('injected-mid-tx-fault')

      expect(repo.listParticipants().some(p => p.id === 'p_fail')).toBe(false)
      expect(repo.listOutbox().length).toBe(beforeOutbox)
    } finally {
      db.close()
    }
  })

  it('enforces organization revision CAS and requestId idempotency', () => {
    const db = openOrganizationDb(':memory:')
    try {
      const repo = new OrganizationRepository(db, () => 2000)
      repo.ensureDefaultPersonalOrg()

      const r1 = repo.commit(OWNER_NS, DEFAULT_OWNER_PARTICIPANT_ID, {
        requestId: asRequestId('req-1'),
        expectedRevision: 1,
        changes: [{ kind: 'createParticipant', id: 'p_a', participantKind: 'agent', name: 'Agent A' }],
      })
      expect(r1.receipt.organizationRevision).toBe(2)
      expect(r1.receipt.replayed).toBe(false)

      const dup = repo.commit(OWNER_NS, DEFAULT_OWNER_PARTICIPANT_ID, {
        requestId: asRequestId('req-1'),
        expectedRevision: 1,
        changes: [{ kind: 'createParticipant', id: 'p_a', participantKind: 'agent', name: 'Agent A' }],
      })
      expect(dup.receipt.replayed).toBe(true)
      expect(dup.receipt.organizationRevision).toBe(2)

      expect(() =>
        repo.commit(OWNER_NS, DEFAULT_OWNER_PARTICIPANT_ID, {
          requestId: asRequestId('req-stale'),
          expectedRevision: 1,
          changes: [{ kind: 'createParticipant', id: 'p_b', participantKind: 'agent', name: 'Agent B' }],
        }),
      ).toThrowError(OrganizationError)
    } finally {
      db.close()
    }
  })
})
