/**
 * Deterministic P0-E(codex) integration tests: committed redacted trace replay and
 * turn-scoped post-restart recall verification (`codex-cli 0.180.0`).
 *
 * The live credentialed `codex-cli 0.180.0` probe lives in `tests/probes/codex/p0-e-lifecycle.test.ts`.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { HistoryEntryV1 } from '../../../packages/api-v1/src/session/index.js'
import { hasRecallInTurn } from './p0-e-recall.js'

const PINNED_CODEX_VERSION = 'codex-cli 0.180.0'
const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const FIXTURE_TRACE = resolve(REPO_ROOT, 'fixtures/traces/codex/0.180.0/p0-e-lifecycle.jsonl')

describe('P0-E(codex): deterministic redacted trace replay and recall check', () => {
  it('replays committed redacted P0-E fixture and verifies redaction and lifecycle invariants', () => {
    const raw = readFileSync(FIXTURE_TRACE, 'utf8')
    expect(raw).not.toMatch(/\/Users\/|\/Volumes\/|fritz\.box|account\/rateLimits|cua_repl|node_repl/)

    const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
    const meta = lines[0]?.['meta'] as Record<string, unknown> | undefined
    expect(meta?.['codexVersion']).toBe(PINNED_CODEX_VERSION)
    expect(meta?.['finalGeneration']).toBe(2)
    expect(meta?.['sideEffectsCount']).toBe(0)

    const eventKinds = (meta?.['eventKinds'] ?? []) as string[]
    expect(eventKinds.some((e) => e.endsWith(':request.opened'))).toBe(true)
    expect(eventKinds.some((e) => e.endsWith(':request.closed'))).toBe(true)
    expect(eventKinds.some((e) => e.startsWith('2:') && e.endsWith(':provider.resyncRequired'))).toBe(true)

    // Verify the trace specifically captured the conductable_send_message MCP approval request.
    const hasConductableSendApproval = lines.slice(1).some((entry) => {
      const frame = entry['frame'] as Record<string, unknown> | undefined
      if (frame?.['method'] !== 'mcpServer/elicitation/request') return false
      const params = frame['params'] as Record<string, unknown> | undefined
      const metaObj = params?.['_meta'] as Record<string, unknown> | undefined
      return params?.['serverName'] === 'conductable' && metaObj?.['tool_name'] === 'conductable_send_message'
    })
    expect(hasConductableSendApproval).toBe(true)
  })

  it('M16: restricts post-restart recall check to recallTurnId so an earlier echo plus failed recall fails', () => {
    const factCode = 'FACT-deadbeef'
    const historyWithEarlierEchoAndFailedRecall: HistoryEntryV1[] = [
      { id: 'u1', role: 'user', content: `Remember ${factCode}`, turnId: 'turn-1' },
      { id: 'a1', role: 'assistant', content: `Got it: ${factCode}`, turnId: 'turn-1' },
      { id: 'u3', role: 'user', content: 'What code did I ask you to remember?', turnId: 'turn-3' },
      { id: 'a3', role: 'assistant', content: 'unknown', turnId: 'turn-3' },
    ]
    expect(hasRecallInTurn(historyWithEarlierEchoAndFailedRecall, 'turn-3', factCode)).toBe(false)

    const historyWithSuccessfulRecall: HistoryEntryV1[] = [
      ...historyWithEarlierEchoAndFailedRecall.slice(0, 3),
      { id: 'a3', role: 'assistant', content: factCode, turnId: 'turn-3' },
    ]
    expect(hasRecallInTurn(historyWithSuccessfulRecall, 'turn-3', factCode)).toBe(true)

    const historyWithOnlyUserPromptMatch: HistoryEntryV1[] = [
      { id: 'u3', role: 'user', content: factCode, turnId: 'turn-3' },
      { id: 'a3', role: 'assistant', content: 'unknown', turnId: 'turn-3' },
    ]
    expect(hasRecallInTurn(historyWithOnlyUserPromptMatch, 'turn-3', factCode)).toBe(false)
  })
})
