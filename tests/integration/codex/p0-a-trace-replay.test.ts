/**
 * Deterministic P0-A trace-replay integration test for `@conductable/provider-codex` (`codex-cli 0.180.0`).
 *
 * Verifies the committed redacted P0-A fixture's redaction hygiene, approval capture,
 * and scoped-binding audit invariants without requiring live Codex credentials.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'
const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const FIXTURE_TRACE = resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0/p0-a-active-comms.jsonl')

describe('P0-A(codex): deterministic redacted trace replay', () => {
  it('replays committed redacted trace fixture and verifies redaction, approval, and audit invariants', () => {
    const raw = readFileSync(FIXTURE_TRACE, 'utf8')
    expect(raw).not.toMatch(/\/Users\/|\/Volumes\/|fritz\.box|account\/rateLimits|cua_repl|node_repl/)

    const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const meta = lines[0]?.['meta'] as Record<string, unknown> | undefined
    expect(meta?.['codexVersion']).toBe(PINNED_CODEX_VERSION)

    const audit = (meta?.['auditSummary'] ?? []) as Array<Record<string, unknown>>
    expect(
      audit.some(
        (a) =>
          a['participantId'] === 'participant-a' &&
          a['tool'] === 'conductable_send_message' &&
          a['status'] === 'ACCEPTED',
      ),
    ).toBe(true)
    expect(
      audit.some(
        (a) =>
          a['participantId'] === 'participant-b' &&
          a['tool'] === 'conductable_read_inbox' &&
          a['status'] === 'ACCEPTED',
      ),
    ).toBe(true)
    expect(
      audit.some(
        (a) =>
          a['participantId'] === 'participant-b' &&
          a['tool'] === 'conductable_send_message' &&
          a['status'] === 'ACCEPTED',
      ),
    ).toBe(true)
    const forbiddens = audit.filter(
      (a) =>
        a['participantId'] === 'participant-a' &&
        a['status'] === 'FORBIDDEN' &&
        a['reason'] === 'binding_revoked',
    )
    expect(forbiddens.length).toBeGreaterThanOrEqual(2)
  })
})
