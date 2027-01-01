/**
 * Unit tests for `tools/audit-matrix` using Node's built-in test runner (zero external deps).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  collectAllPrNumbersFromMatrix,
  parseSection11Tables,
  updateAuditMatrixMarkdown,
} from './index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures')
const CLI = join(HERE, 'cli.mjs')

describe('tools/audit-matrix', () => {
  it('fills commit, test ID, and result while leaving disposition and surrounding text untouched', () => {
    const sampleMd = readFileSync(join(FIXTURES, 'sample-matrix.md'), 'utf8')
    const prs = JSON.parse(readFileSync(join(FIXTURES, 'sample-prs.json'), 'utf8'))
    const prsByNumber = new Map(prs.map((p) => [p.number, p]))

    const { markdown, updatedFindings } = updateAuditMatrixMarkdown(sampleMd, prsByNumber)
    assert.deepEqual(updatedFindings, ['B1', 'M1', 'M10', 'm1'])

    // Human-authored Disposition and trailing section are preserved verbatim
    assert.match(markdown, /Accepted \(P0, ADR-0007 §6 — human text preserved\)/)
    assert.match(markdown, /Accepted \(P0, check order adjusted per §4\)/)
    assert.match(markdown, /- Human note must remain verbatim\./)

    // Merged PR #12 uses mergeCommit short SHA and PASS result
    assert.match(markdown, /\| M10 \| Accepted \(P1\) \| `MERGED` \| `#12` \(L2\) \| `6c03e26` \(`#12`\) \| `app-server-client\.test\.ts \(M10\)` \| `pnpm test:unit` \| Node `v24\.21\.0` \| PASS \(162\/162\) \|/)

    // Open PR #25 is never marked merged PASS (always prefixed OPEN with open head)
    assert.match(markdown, /\| B1 \|.*\| open head `7c7af5c` \(`#25`\) \| `AUTH-01\/02, B1 & M8` \|.*\| `OPEN` \(PR `#25`: PASS \(2\/2\)\) \|/)

    // Case-sensitive exact ID matching: M1 and m1 stay distinct from M10
    assert.match(markdown, /\| M1 \|.*\| `session\.contract\.test\.ts \(M1\)` \|/)
    assert.match(markdown, /\| m1 \|.*\| `session\.contract\.test\.ts \(m1\)` \|/)

    // Row without PRs (m3) stays untouched
    assert.match(markdown, /\| m3 \| Accepted \(P1\) \| `OPEN` \| none yet \(L6\) \| — \| `tests\/architecture\/boundaries\.test\.ts` \|/)

    // Idempotent on second run
    const second = updateAuditMatrixMarkdown(markdown, prsByNumber)
    assert.equal(second.markdown, markdown)
    assert.deepEqual(second.updatedFindings, [])
  })

  it('collects sorted unique PR numbers from Owning PR column only', () => {
    const sampleMd = readFileSync(join(FIXTURES, 'sample-matrix.md'), 'utf8')
    assert.deepEqual(collectAllPrNumbersFromMatrix(sampleMd), [12, 15, 25])
  })

  it('parses §11 tables without confusing M1 with M10 or m1', () => {
    const table = [
      '| Finding | Commit | Test ID | Result |',
      '| --- | --- | --- | --- |',
      '| M10 | `aaa1111` | `t-m10` | PASS |',
      '| m1 | `bbb2222` | `t-small-m1` | PASS |',
    ].join('\n')
    const parsed = parseSection11Tables(table)
    assert.equal(parsed.has('M1'), false)
    assert.equal(parsed.get('M10')?.testId, '`t-m10`')
    assert.equal(parsed.get('m1')?.testId, '`t-small-m1`')
  })

  it('CLI updates matrix from fixtures, fails --check when stale, and passes --check after sync', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'audit-matrix-test-'))
    const matrixCopy = join(tmp, 'M2-audit-response.md')
    copyFileSync(join(FIXTURES, 'sample-matrix.md'), matrixCopy)

    try {
      // Stale matrix fails --check
      let exitCode = 0
      try {
        execFileSync(
          process.execPath,
          [CLI, '--matrix', matrixCopy, '--fixtures', join(FIXTURES, 'sample-prs.json'), '--check'],
          { stdio: 'pipe' },
        )
      } catch (err) {
        exitCode = /** @type {{ status?: number }} */ (err).status ?? 1
      }
      assert.notEqual(exitCode, 0)

      // Sync writes updated columns
      execFileSync(
        process.execPath,
        [CLI, '--matrix', matrixCopy, '--fixtures', join(FIXTURES, 'sample-prs.json')],
        { encoding: 'utf8' },
      )

      // --check now passes
      execFileSync(
        process.execPath,
        [CLI, '--matrix', matrixCopy, '--fixtures', join(FIXTURES, 'sample-prs.json'), '--check'],
        { encoding: 'utf8' },
      )
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
