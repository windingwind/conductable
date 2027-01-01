/**
 * M2 Integration Candidate R08 crash-injection matrix (`tests/e2e/runtime/crash-matrix/`).
 *
 * Table-driven suite: each row pairs `(operation × crashPoint)` with expected post-restart
 * durable state and external side-effect counts — proving exactly-once where provable,
 * `IN_DOUBT` / `in-doubt` where not (spec p.32), and zero duplicate external side effects
 * across simulated in-process restarts over the same persisted storage.
 */
import { describe, it } from 'vitest'
import {
  runMessagingCase,
  runOrgCommitCase,
  runSessionCommandCase,
} from './runners.js'

/** Single row in the R08 crash-injection matrix. */
export interface CrashMatrixRow {
  readonly id: string
  readonly operation:
    | 'org.commit'
    | 'messaging.send'
    | 'messaging.deliver'
    | 'session.resolveRequest'
    | 'session.send'
  readonly crashPoint: string
  readonly expectedPostRestartState: string
  readonly expectedEffects: string
  readonly run: () => Promise<void>
}

/** Table-driven R08 crash matrix: crash point × operation → expected durable state & effect count. */
export const CRASH_MATRIX: readonly CrashMatrixRow[] = [
  {
    id: 'CM-01',
    operation: 'org.commit',
    crashPoint: 'before-durable-commit',
    expectedPostRestartState: 'rolled back; retry commits cleanly',
    expectedEffects: '0 before retry, 1 after retry (exactly once)',
    run: () => runOrgCommitCase('before-durable-commit'),
  },
  {
    id: 'CM-02',
    operation: 'org.commit',
    crashPoint: 'after-durable-commit',
    expectedPostRestartState: 'committed; replay returns replayed=true',
    expectedEffects: '1 (exactly once, no duplicate)',
    run: () => runOrgCommitCase('after-durable-commit'),
  },
  {
    id: 'CM-03',
    operation: 'messaging.send',
    crashPoint: 'after-durable-commit-before-transport',
    expectedPostRestartState: 'accepted; replay deduplicates; worker delivers',
    expectedEffects: '1 transport delivery (exactly once)',
    run: () => runMessagingCase('after-send-commit-before-transport'),
  },
  {
    id: 'CM-04',
    operation: 'messaging.deliver',
    crashPoint: 'before-external-send',
    expectedPostRestartState: 'IN_DOUBT; no blind resend; non-retryable reconcile -> dead_letter',
    expectedEffects: '0 remote effects (never duplicated)',
    run: () => runMessagingCase('before-external-send'),
  },
  {
    id: 'CM-05',
    operation: 'messaging.deliver',
    crashPoint: 'after-external-send-before-receipt-commit',
    expectedPostRestartState: 'IN_DOUBT; no blind resend; reconciles to delivered',
    expectedEffects: '1 remote effect (never duplicated)',
    run: () => runMessagingCase('after-external-send-before-receipt-commit'),
  },
  {
    id: 'CM-06',
    operation: 'messaging.deliver',
    crashPoint: 'mid-batch-peer-settle-rollback',
    expectedPostRestartState: 'both batch members IN_DOUBT atomically; reconcile settles both',
    expectedEffects: '2 remote effects total (1 per member, never duplicated)',
    run: () => runMessagingCase('mid-batch-peer-settle-rollback'),
  },
  {
    id: 'CM-07',
    operation: 'messaging.deliver',
    crashPoint: 'after-receipt-commit-before-ack',
    expectedPostRestartState: 'delivered; worker idle; ack transitions to processed once',
    expectedEffects: '1 remote effect (exactly once)',
    run: () => runMessagingCase('after-receipt-commit-before-ack'),
  },
  {
    id: 'CM-08',
    operation: 'session.resolveRequest',
    crashPoint: 'after-reserve-before-dispatch',
    expectedPostRestartState: 'in-doubt; replay returns in-doubt; fresh req EXPIRED',
    expectedEffects: '0 provider dispatches / 0 approval effects',
    run: () => runSessionCommandCase('resolveRequest', 'after-reserve-before-dispatch'),
  },
  {
    id: 'CM-09',
    operation: 'session.resolveRequest',
    crashPoint: 'after-dispatch-before-effect',
    expectedPostRestartState: 'in-doubt; replay returns in-doubt; fresh req EXPIRED',
    expectedEffects: '1 dispatch / 0 approval effects (no duplicate)',
    run: () => runSessionCommandCase('resolveRequest', 'after-dispatch-before-effect'),
  },
  {
    id: 'CM-10',
    operation: 'session.resolveRequest',
    crashPoint: 'after-effect-before-settlement',
    expectedPostRestartState: 'in-doubt; replay returns in-doubt; fresh req EXPIRED',
    expectedEffects: '1 approval effect (never duplicated)',
    run: () => runSessionCommandCase('resolveRequest', 'after-effect-before-settlement'),
  },
  {
    id: 'CM-11',
    operation: 'session.resolveRequest',
    crashPoint: 'after-settlement',
    expectedPostRestartState: 'completed; replay returns completed; mismatched payload CONFLICT',
    expectedEffects: '1 approval effect (exactly once)',
    run: () => runSessionCommandCase('resolveRequest', 'after-settlement'),
  },
  {
    id: 'CM-12',
    operation: 'session.send',
    crashPoint: 'after-reserve-before-dispatch',
    expectedPostRestartState: 'in-doubt; replay returns in-doubt',
    expectedEffects: '0 provider dispatches / 0 effects',
    run: () => runSessionCommandCase('send', 'after-reserve-before-dispatch'),
  },
  {
    id: 'CM-13',
    operation: 'session.send',
    crashPoint: 'after-effect-before-settlement',
    expectedPostRestartState: 'in-doubt; replay returns in-doubt',
    expectedEffects: '1 provider effect (never duplicated)',
    run: () => runSessionCommandCase('send', 'after-effect-before-settlement'),
  },
  {
    id: 'CM-14',
    operation: 'session.send',
    crashPoint: 'after-settlement',
    expectedPostRestartState: 'completed; replay returns completed; mismatched payload CONFLICT',
    expectedEffects: '1 provider effect (exactly once)',
    run: () => runSessionCommandCase('send', 'after-settlement'),
  },
]

describe('R08 crash-injection matrix (crash point × operation → durable state & effect count)', () => {
  it.each(CRASH_MATRIX)(
    '$id: $operation @ $crashPoint -> $expectedPostRestartState ($expectedEffects)',
    async row => {
      await row.run()
    },
  )
})
