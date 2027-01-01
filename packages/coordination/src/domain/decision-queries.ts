/**
 * Read-only query handlers for `DecisionClientView.query` (`listPendingDecisions`, `getDecision`,
 * `explainDecisionRoute`), enforcing per-resource read authorization before pagination (ADR-0011).
 */
import type { AccessPrincipalV1 } from '@conductable/api-v1/access'
import {
  conductableError,
  fail,
  ok,
  type Cursor,
  type ResultV1,
} from '@conductable/api-v1/common'
import {
  validateDecisionIdQuery,
  validateListPendingDecisionsQuery,
  type CoordinationQueriesV1,
  type DecisionV1,
} from '@conductable/api-v1/coordination'
import type { DecisionRepository } from '../infra/decision-repository.js'
import type { DecisionQueryName } from './decision-types.js'

/** Executes an authorized Decision query against `repo` for `principal`. */
export async function executeDecisionQuery<K extends DecisionQueryName>(
  repo: DecisionRepository,
  principal: AccessPrincipalV1,
  name: K,
  input: CoordinationQueriesV1[K]['input'],
): Promise<ResultV1<CoordinationQueriesV1[K]['output']>> {
  const valid = principal.check()
  if (!valid.ok) return valid
  if (name === 'listPendingDecisions') {
    const parsed = validateListPendingDecisionsQuery(input)
    if (!parsed.ok) return parsed
    const candidates = repo.listAllMatching(parsed.value)
    const visible: DecisionV1[] = []
    for (const d of candidates) {
      const auth = await principal.authorize({ action: 'coordination.decision.read', scopeId: d.scopeId, resourceRef: d.id })
      if (auth.ok) visible.push(d)
    }
    const offset = parsed.value.cursor ? Math.max(0, Number.parseInt(parsed.value.cursor, 10) || 0) : 0
    const limit = parsed.value.limit ?? 50
    const items = visible.slice(offset, offset + limit)
    const nextOffset = offset + items.length
    return ok({
      items,
      total: visible.length,
      ...(nextOffset < visible.length ? { nextCursor: String(nextOffset) as Cursor } : {}),
    }) as ResultV1<CoordinationQueriesV1[K]['output']>
  }
  const parsed = validateDecisionIdQuery(input, name)
  if (!parsed.ok) return parsed
  const dec = repo.getDecision(parsed.value.decisionId)
  if (!dec) return fail(conductableError('NOT_FOUND', `Decision not found: ${parsed.value.decisionId}`))
  const auth = await principal.authorize({ action: 'coordination.decision.read', scopeId: dec.scopeId, resourceRef: dec.id })
  if (!auth.ok) return fail(conductableError('NOT_FOUND', `Decision not found: ${parsed.value.decisionId}`))
  if (name === 'getDecision') return ok(dec) as ResultV1<CoordinationQueriesV1[K]['output']>
  const exp = repo.getRouteExplanation(dec.id)
  if (!exp) return fail(conductableError('NOT_FOUND', `Route explanation not found: ${dec.id}`))
  return ok({ ...exp, currentStage: dec.currentStage }) as ResultV1<CoordinationQueriesV1[K]['output']>
}
