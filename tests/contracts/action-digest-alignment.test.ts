/**
 * Cross-provider `actionDigest` contract alignment tests (ADR-0011 §8.1 / line 232, `DEC-03`, `E04`).
 *
 * Verifies that `@conductable/provider-claude` delegates directly to `@conductable/api-v1/common`'s
 * RFC 8785 `computeActionDigest` (including §3.2.3 UTF-16 code-unit ordering and rejecting `NaN`),
 * and aligns with `@conductable/provider-codex`'s `sha256:<64 hex>` format.
 */
import { describe, expect, it } from 'vitest'
import {
  computeActionDigest as computeSharedActionDigest,
  isActionDigest,
  isPayloadDigest,
  type JsonValue,
} from '../../packages/api-v1/src/common/index.js'
import { computeActionDigest as computeClaudeActionDigest } from '../../packages/provider-claude/src/index.js'
import { computeActionDigest as computeCodexActionDigest } from '../../packages/provider-codex/src/domain/pending-requests.js'

describe('Cross-provider actionDigest alignment (ADR-0011 §8.1 / RFC 8785)', () => {
  it('both Claude and Codex produce valid sha256:<64-hex> ActionDigest / PayloadDigest strings', async () => {
    const claudeDigest = await computeClaudeActionDigest('Write', {
      file_path: 'src/app.ts',
      content: 'export const ok = true\n',
    })
    const codexDigest = await computeCodexActionDigest('item/fileChange/requestApproval', {
      threadId: 'thread-1',
      changes: [{ path: 'src/app.ts', kind: 'update' }],
    })

    expect(isActionDigest(claudeDigest)).toBe(true)
    expect(isPayloadDigest(claudeDigest)).toBe(true)
    expect(isActionDigest(codexDigest)).toBe(true)
    expect(isPayloadDigest(codexDigest)).toBe(true)
  })

  it('Claude computeActionDigest equals @conductable/api-v1 computeActionDigest for RFC 8785 §3.2.3 keys', async () => {
    const vectorA: Record<string, JsonValue> = {
      '\ufb33': 'Hebrew',
      '😀': 'Emoji',
      '€': 'Euro',
      '\u0080': 'Control',
      a: 'Lower',
      A: 'Upper',
      '1': 'Digit',
      '\r': 'CR',
    }
    const vectorB: Record<string, JsonValue> = {
      '\r': 'CR',
      '1': 'Digit',
      A: 'Upper',
      a: 'Lower',
      '\u0080': 'Control',
      '€': 'Euro',
      '😀': 'Emoji',
      '\ufb33': 'Hebrew',
    }

    const digestA = await computeClaudeActionDigest('Bash', vectorA)
    const digestB = await computeClaudeActionDigest('Bash', vectorB)
    const expected = await computeSharedActionDigest({ toolName: 'Bash', input: vectorA })

    expect(digestA).toBe(expected)
    expect(digestB).toBe(expected)
  })

  it('Claude computeActionDigest rejects NaN and non-finite numbers with RangeError', async () => {
    await expect(computeClaudeActionDigest('Write', { retries: Number.NaN })).rejects.toThrow(RangeError)
    await expect(computeClaudeActionDigest('Write', { limit: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError)
    await expect(computeClaudeActionDigest('Write', { nested: [Number.NEGATIVE_INFINITY] })).rejects.toThrow(RangeError)
  })

  it('Claude computeActionDigest preserves own __proto__ keys without mutating prototype', async () => {
    const parsed = JSON.parse('{"__proto__":{"field":1},"a":2}') as Record<string, unknown>
    const expected = await computeSharedActionDigest({ toolName: 'Write', input: parsed as JsonValue })

    expect(await computeClaudeActionDigest('Write', parsed)).toBe(expected)
  })

  it('both Claude and Codex are invariant to nested key order and sensitive to argument changes', async () => {
    const claudeA = await computeClaudeActionDigest('Edit', {
      old_string: 'foo',
      new_string: 'bar',
      meta: { line: 10, col: 2 },
    })
    const claudeB = await computeClaudeActionDigest('Edit', {
      meta: { col: 2, line: 10 },
      new_string: 'bar',
      old_string: 'foo',
    })
    const claudeMutated = await computeClaudeActionDigest('Edit', {
      old_string: 'foo',
      new_string: 'baz',
      meta: { line: 10, col: 2 },
    })

    expect(claudeA).toBe(claudeB)
    expect(claudeA).not.toBe(claudeMutated)

    const codexA = await computeCodexActionDigest('item/commandExecution/requestApproval', {
      command: 'pnpm test',
      cwd: '/repo',
      meta: { line: 10, col: 2 },
    })
    const codexB = await computeCodexActionDigest('item/commandExecution/requestApproval', {
      meta: { col: 2, line: 10 },
      cwd: '/repo',
      command: 'pnpm test',
    })
    const codexMutated = await computeCodexActionDigest('item/commandExecution/requestApproval', {
      command: 'pnpm lint',
      cwd: '/repo',
      meta: { line: 10, col: 2 },
    })

    expect(codexA).toBe(codexB)
    expect(codexA).not.toBe(codexMutated)
  })

  it('aligns Claude and Codex digests with @conductable/api-v1 computeActionDigest on lowercase ASCII payloads', async () => {
    const params: JsonValue = {
      alpha: 'one',
      beta: { delta: 4, gamma: 3 },
      list: [{ second: 2, first: 1 }],
    }
    const claudeDigest = await computeClaudeActionDigest('tool_exec', params)
    const codexDigest = await computeCodexActionDigest('tool_exec', params)

    expect(claudeDigest).toBe(await computeSharedActionDigest({ toolName: 'tool_exec', input: params }))
    expect(codexDigest).toBe(await computeSharedActionDigest({ method: 'tool_exec', params }))
  })
})
