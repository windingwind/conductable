/**
 * Colocated unit tests for organization graph algorithms (N-level trees >= 4 depth,
 * cycle detection, and deterministic report-recipient resolution).
 */
import type { RelationV1, ScopeV1 } from '@conductable/api-v1/organization'
import { describe, expect, it } from 'vitest'
import {
  isManagerOf,
  resolveReportRecipients,
  scopeLineage,
  wouldCreateManagementCycle,
  wouldCreateScopeCycle,
  type ManagesEdge,
} from './graph.js'

function buildNLevelScopeTree(depth: number): Map<string, ScopeV1> {
  const scopes = new Map<string, ScopeV1>()
  for (let i = 0; i < depth; i++) {
    const id = `s_${i}`
    scopes.set(id, {
      id,
      name: `Level ${i}`,
      ...(i > 0 ? { parentUnitId: `s_${i - 1}` } : {}),
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
    })
  }
  return scopes
}

function buildNLevelManagementChain(depth: number, scopeId: string): ManagesEdge[] {
  const edges: ManagesEdge[] = []
  for (let i = 0; i < depth - 1; i++) {
    edges.push({ scopeId, managerId: `p_${i}`, memberId: `p_${i + 1}` })
  }
  return edges
}

describe('organization graph algorithms', () => {
  it('detects cycles in an N-level scope tree (depth 5)', () => {
    const scopes = buildNLevelScopeTree(5)
    expect(scopeLineage(scopes, 's_4')).toEqual(['s_4', 's_3', 's_2', 's_1', 's_0'])
    expect(wouldCreateScopeCycle(scopes, 's_0', 's_4')).toBe(true)
    expect(wouldCreateScopeCycle(scopes, 's_2', 's_2')).toBe(true)
    expect(wouldCreateScopeCycle(scopes, 's_5', 's_4')).toBe(false)
  })

  it('rejects management cycles per scope while allowing different hierarchies across scopes (depth 5)', () => {
    const edges = buildNLevelManagementChain(5, 's_a')
    expect(isManagerOf(edges, 's_a', 'p_0', 'p_4')).toBe(true)
    expect(isManagerOf(edges, 's_a', 'p_4', 'p_0')).toBe(false)
    expect(wouldCreateManagementCycle(edges, 's_a', 'p_0', 'p_4')).toBe(true)
    expect(wouldCreateManagementCycle(edges, 's_a', 'p_2', 'p_2')).toBe(true)
    // In a different scope s_b, p_4 managing p_0 is completely legal!
    expect(wouldCreateManagementCycle(edges, 's_b', 'p_0', 'p_4')).toBe(false)
  })

  it('resolves report recipients in deterministic spec p.19 order and dead-letters when none match', () => {
    const scopes = buildNLevelScopeTree(4)
    const relations: RelationV1[] = [
      { id: 'r1', from: 'p_mgr', kind: 'manages', to: 'p_worker', scopeId: 's_3', rev: 1, createdAt: 1 },
      {
        id: 'r2',
        from: 'p_worker',
        kind: 'reportsRoute',
        to: 'p_human_sec',
        scopeId: 's_0',
        rev: 1,
        metadata: { eventCategory: 'security', mandatoryHumanReview: true, priority: 10 },
        createdAt: 1,
      },
      {
        id: 'r3',
        from: 'p_worker',
        kind: 'reportsRoute',
        to: 'p_reviewer_b',
        scopeId: 's_3',
        rev: 1,
        metadata: { eventCategory: 'security', priority: 5 },
        createdAt: 1,
      },
      {
        id: 'r4',
        from: 'p_worker',
        kind: 'reportsRoute',
        to: 'p_reviewer_a',
        scopeId: 's_3',
        rev: 1,
        metadata: { eventCategory: 'security', priority: 5 },
        createdAt: 1,
      },
    ]

    const sec = resolveReportRecipients({
      scopes,
      relations,
      scopeId: 's_3',
      subjectParticipantId: 'p_worker',
      eventCategory: 'security',
      taskExplicitRecipients: ['p_explicit'],
    })
    expect(sec.deadLetter).toBe(false)
    // Mandatory human review first, then task explicit, then scope routes sorted by priority + stable ID
    expect(sec.recipients).toEqual(['p_human_sec', 'p_explicit', 'p_reviewer_a', 'p_reviewer_b'])

    // Fallback to task requester, then primary manager, then dead-letter
    const fallbackRequester = resolveReportRecipients({
      scopes,
      relations,
      scopeId: 's_3',
      subjectParticipantId: 'p_worker',
      eventCategory: 'status',
      taskRequesterId: 'p_req',
    })
    expect(fallbackRequester.recipients).toEqual(['p_req'])

    const fallbackManager = resolveReportRecipients({
      scopes,
      relations,
      scopeId: 's_3',
      subjectParticipantId: 'p_worker',
      eventCategory: 'status',
    })
    expect(fallbackManager.recipients).toEqual(['p_mgr'])

    const deadLetter = resolveReportRecipients({
      scopes,
      relations,
      scopeId: 's_3',
      subjectParticipantId: 'p_orphan',
      eventCategory: 'status',
    })
    expect(deadLetter.deadLetter).toBe(true)
    expect(deadLetter.recipients).toEqual([])
  })
})
