/**
 * Cross-provider `actionDigest` contract alignment tests (ADR-0011 §8.1 / line 232, `DEC-03`, `E04`).
 *
 * Verifies that Claude and Codex emit valid `sha256:<64 hex>` digests matching `isPayloadDigest`,
 * are invariant to nested object key order, sensitive to argument mutations, and align with
 * `@conductable/api-v1/common`'s RFC 8785 `canonicalJson` SHA-256 hashing.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canonicalJson, isPayloadDigest, type JsonValue } from '../../packages/api-v1/src/common/index.js'
import { computeActionDigest as computeClaudeActionDigest } from '../../packages/provider-claude/src/index.js'
import { computeActionDigest as computeCodexActionDigest } from '../../packages/provider-codex/src/domain/pending-requests.js'

function sha256Canonical(value: JsonValue): string {
  const hash = createHash('sha256').update(canonicalJson(value)).digest('hex')
  return `sha256:${hash}`
}

describe('Cross-provider actionDigest alignment (ADR-0011 §8.1 / RFC 8785)', () => {
  it('both Claude and Codex produce valid sha256:<64-hex> PayloadDigest strings', async () => {
    const claudeDigest = computeClaudeActionDigest('Write', {
      file_path: 'src/app.ts',
      content: 'export const ok = true\n',
    })
    const codexDigest = await computeCodexActionDigest('item/fileChange/requestApproval', {
      threadId: 'thread-1',
      changes: [{ path: 'src/app.ts', kind: 'update' }],
    })

    expect(isPayloadDigest(claudeDigest)).toBe(true)
    expect(isPayloadDigest(codexDigest)).toBe(true)
  })

  it('Claude computeActionDigest matches RFC 8785 canonicalJson SHA-256 including UTF-16 code-unit ordering', () => {
    const inputA = {
      z: 1,
      Z: 2,
      'é': 3,
      nested: { b: [true, null, { y: '2', x: '1' }], a: 42 },
    }
    const inputB = {
      nested: { a: 42, b: [true, null, { x: '1', y: '2' }] },
      'é': 3,
      Z: 2,
      z: 1,
    }

    const digestA = computeClaudeActionDigest('Bash', inputA)
    const digestB = computeClaudeActionDigest('Bash', inputB)
    const expected = sha256Canonical({ toolName: 'Bash', input: inputA })

    expect(digestA).toBe(expected)
    expect(digestB).toBe(expected)
  })

  it('Claude computeActionDigest omits undefined object properties identically to JSON serialization', () => {
    const withUndefined = { command: 'ls', cwd: undefined, nested: { a: 1, b: undefined } }
    const withoutUndefined = { command: 'ls', nested: { a: 1 } }

    expect(computeClaudeActionDigest('Bash', withUndefined)).toBe(
      computeClaudeActionDigest('Bash', withoutUndefined),
    )
  })

  it('Claude computeActionDigest preserves own __proto__ keys without mutating prototype', () => {
    const parsed = JSON.parse('{"__proto__":{"field":1},"a":2}') as Record<string, unknown>
    const expected = sha256Canonical({ toolName: 'Write', input: parsed as JsonValue })

    expect(computeClaudeActionDigest('Write', parsed)).toBe(expected)
  })

  it('both Claude and Codex are invariant to nested key order and sensitive to argument changes', async () => {
    const claudeA = computeClaudeActionDigest('Edit', {
      old_string: 'foo',
      new_string: 'bar',
      meta: { line: 10, col: 2 },
    })
    const claudeB = computeClaudeActionDigest('Edit', {
      meta: { col: 2, line: 10 },
      new_string: 'bar',
      old_string: 'foo',
    })
    const claudeMutated = computeClaudeActionDigest('Edit', {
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

  it('aligns Claude and Codex digests with RFC 8785 canonicalJson SHA-256 on lowercase ASCII payloads', async () => {
    const params = {
      alpha: 'one',
      beta: { delta: 4, gamma: 3 },
      list: [{ second: 2, first: 1 }],
    }
    const claudeDigest = computeClaudeActionDigest('tool_exec', params)
    const codexDigest = await computeCodexActionDigest('tool_exec', params)

    expect(claudeDigest).toBe(sha256Canonical({ toolName: 'tool_exec', input: params }))
    expect(codexDigest).toBe(sha256Canonical({ method: 'tool_exec', params }))
  })
})
