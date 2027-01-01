/**
 * Test-only Cordis plugin wrapper for REC-02 Crash Point 1 (`before-outbox-write`).
 *
 * Delegates directly to the built `@conductable/messaging` plugin while injecting an
 * `onBeforeOutboxInsert` barrier that fires inside `insertMessageAndOutbox`'s SQLite
 * transaction AFTER `INSERT INTO messages` and `INSERT INTO deliveries` and strictly
 * BEFORE `INSERT INTO outbox`. Emits the observable trace marker and blocks synchronously
 * so the test harness can deliver `SIGKILL` mid-transaction.
 */
import { appendFileSync } from 'node:fs'
import { apply as applyMessaging, inject, name } from '../../../packages/messaging/lib/index.js'

export { inject, name }

export function apply(ctx, config) {
  const tracePath = process.env.CONDUCTABLE_REC_TRACE
  return applyMessaging(ctx, {
    ...config,
    onBeforeOutboxInsert() {
      if (tracePath) {
        appendFileSync(
          tracePath,
          `${JSON.stringify({
            ts: new Date().toISOString(),
            event: 'rec02/cp1-before-outbox-insert',
            outboxCommitted: false,
          })}\n`,
          'utf8',
        )
      }
      // Freeze inside the uncommitted SQLite transaction until SIGKILL terminates the host.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
    },
  })
}
