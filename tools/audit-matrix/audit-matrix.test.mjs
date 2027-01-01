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
  it('fills commit (keeping tested SHA), managed PR test IDs, and result while leaving disposition untouched', () => {
    const sampleMd = readFileSync(join(FIXTURES, 'sample-matrix.md'), 'utf8')
    const prs = JSON.parse(readFileSync(join(FIXTURES, 'sample-prs.json'), 'utf8'))
    const prsByNumber = new Map(prs.map((p) => [p.number, p]))

    const { markdown, updatedFindings } = updateAuditMatrixMarkdown(sampleMd, prsByNumber)
    assert.deepEqual(updatedFindings, ['B1', 'M1', 'M10', 'm1'])

    // Human-authored Disposition and trailing section are preserved verbatim
    assert.match(markdown, /Accepted \(P0, ADR-0007 §6 — human text preserved\)/)
    assert.match(markdown, /Accepted \(P0, check order adjusted per §4\)/)
    assert.match(markdown, /- Human note must remain verbatim\./)

    // Merged PR #12 keeps both merge SHA and tested SHA (Major 2)
    assert.match(
      markdown,
      /\| M10 \| Accepted \(P1\) \| `MERGED` \| `#12` \(L2\) \| `6c03e26` \(`#12`, tested `f077ed9`\) \| PR: `app-server-client\.test\.ts \(M10\)` \| `pnpm test:unit` \| Node `v24\.21\.0` \| PASS \(162\/162\) at `f077ed9` \|/,
    )

    // Open PR #25 keeps both open head and tested SHA and never reports merged PASS (Major 2)
    assert.match(
      markdown,
      /\| B1 \|.*\| open head `7c7af5c` \(`#25`, tested `e6565b6`\) \| PR: `AUTH-01\/02, B1 & M8` \|.*\| `OPEN` \(PR `#25`: PASS \(2\/2\) at `e6565b6`\) \|/,
    )

    // Case-sensitive exact ID matching: M1 and m1 stay distinct from M10
    assert.match(markdown, /\| M1 \|.*\| PR: `session\.contract\.test\.ts \(M1\)` \|/)
    assert.match(markdown, /\| m1 \|.*\| PR: `session\.contract\.test\.ts \(m1\)` \|/)

    // Row without PRs (m3) stays untouched
    assert.match(markdown, /\| m3 \| Accepted \(P1\) \| `OPEN` \| none yet \(L6\) \| — \| `tests\/architecture\/boundaries\.test\.ts` \|/)

    // Idempotent on second run
    const second = updateAuditMatrixMarkdown(markdown, prsByNumber)
    assert.equal(second.markdown, markdown)
    assert.deepEqual(second.updatedFindings, [])
  })

  it('never manufactures PASS for unmatched merged PRs or rows missing a result (Major 1)', () => {
    const md = [
      '| ID | Disposition | Status (`integration/m2`) | Owning PR | Commit | Regression Test ID | Command | Environment | Result |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| m10 | Accepted (P1) | `OPEN` | `#24` (merged, doc only) | — | `A-12` | — | — | `OPEN` (`BLOCKED` on repo plan) |',
      '| m9 | Accepted (P1) | `MERGED` | `#24` (merged) | — | — | — | — | — |',
    ].join('\n')

    const prsByNumber = new Map([
      [
        24,
        {
          number: 24,
          state: 'MERGED',
          mergeCommit: { oid: 'fd84938fe7243d4fa29cd4c8f8514484b6558aac' },
          headRefOid: '298854bd4c7695381b526e8c74339e40ea3b6fc5',
          // m10 has no §11 row; m9 has a row with no Result cell
          body: '| Finding | Commit | Regression Test ID | Result |\n| --- | --- | --- | --- |\n| m9 | `298854b` | `docs-audit` | — |\n',
          comments: [],
        },
      ],
    ])

    const { markdown } = updateAuditMatrixMarkdown(md, prsByNumber)
    // m10 preserves its existing OPEN/BLOCKED result (never turned into PASS)
    assert.match(markdown, /\| m10 \|.*\| `fd84938` \(`#24`\) \| `A-12` \|.*\| `OPEN` \(`BLOCKED` on repo plan\) \|/)
    // m9 missing Result becomes NOT_VERIFIED, never PASS
    assert.match(markdown, /\| m9 \|.*\| `fd84938` \(`#24`, tested `298854b`\) \| PR: `docs-audit` \|.*\| `NOT_VERIFIED` at `298854b` \|/)
  })

  it('does not carry an older result into a newer comment that only supplies a commit (Major 2)', () => {
    const md = [
      '| ID | Disposition | Status (`integration/m2`) | Owning PR | Commit | Regression Test ID | Command | Environment | Result |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| M10 | Accepted | `MERGED` | `#12` | — | — | — | — | — |',
    ].join('\n')

    const prsByNumber = new Map([
      [
        12,
        {
          number: 12,
          state: 'MERGED',
          mergeCommit: { oid: '6c03e26918da98015249eb30faf200413edd66b4' },
          headRefOid: 'ec55264738514d803405827cdb854eb2e311edf2',
          body: '| Finding | Commit | Test ID | Result |\n| --- | --- | --- | --- |\n| M10 | `aaaa111` | `old-test` | PASS |\n',
          comments: [
            { body: '| Finding | Commit | Test ID | Result |\n| --- | --- | --- | --- |\n| M10 | `bbbb222` | `new-test` | — |\n' },
          ],
        },
      ],
    ])

    const { markdown } = updateAuditMatrixMarkdown(md, prsByNumber)
    assert.match(markdown, /tested `bbbb222`/)
    assert.match(markdown, /`NOT_VERIFIED` at `bbbb222`/)
    assert.doesNotMatch(markdown, /PASS/)
  })

  it('preserves separately authored local coverage alongside PR-sourced tests idempotently (Major 3)', () => {
    const md = [
      '| ID | Disposition | Status (`integration/m2`) | Owning PR | Commit | Regression Test ID | Command | Environment | Result |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| M10 | Accepted | `MERGED` | `#12` | — | `AUDIT-M10` (`tests/security/audit/m10.test.ts`) | — | — | — |',
    ].join('\n')

    const prsByNumber = new Map([
      [
        12,
        {
          number: 12,
          state: 'MERGED',
          mergeCommit: { oid: '6c03e26918da98015249eb30faf200413edd66b4' },
          headRefOid: 'ec55264738514d803405827cdb854eb2e311edf2',
          body: '| Finding | Commit | Regression Test ID | Result |\n| --- | --- | --- | --- |\n| M10 | `f077ed9` | `app-server-client.test.ts (M10)` | PASS |\n',
          comments: [],
        },
      ],
    ])

    const first = updateAuditMatrixMarkdown(md, prsByNumber)
    assert.match(
      first.markdown,
      /\| `AUDIT-M10` \(`tests\/security\/audit\/m10\.test\.ts`\) · PR: `app-server-client\.test\.ts \(M10\)` \|/,
    )

    // Re-running is idempotent and keeps both local and PR-sourced entries
    const second = updateAuditMatrixMarkdown(first.markdown, prsByNumber)
    assert.equal(second.markdown, first.markdown)
    assert.deepEqual(second.updatedFindings, [])
  })

  it('renders CLOSED unmerged PRs distinctly from OPEN PRs (Minor)', () => {
    const md = [
      '| ID | Disposition | Status (`integration/m2`) | Owning PR | Commit | Regression Test ID | Command | Environment | Result |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| B1 | Accepted | `OPEN` | `#25` | — | — | — | — | `OPEN` |',
    ].join('\n')

    const prsByNumber = new Map([
      [
        25,
        {
          number: 25,
          state: 'CLOSED',
          mergeCommit: null,
          headRefOid: '7c7af5ccdf07135a66ef2a657cdbcc0bd69e128f',
          body: '| Finding | Commit | Regression Test ID | Result |\n| --- | --- | --- | --- |\n| B1 | `e6565b6` | `AUTH-01` | PASS (2/2) |\n',
          comments: [],
        },
      ],
    ])

    const { markdown } = updateAuditMatrixMarkdown(md, prsByNumber)
    assert.match(markdown, /closed head `7c7af5c` \(`#25`, tested `e6565b6`\)/)
    assert.match(markdown, /`CLOSED` \(unmerged PR `#25`: PASS \(2\/2\) at `e6565b6`\)/)
  })

  it('keeps original tested commit and result together on unmatched merged PR and clears stale managed PR test IDs (Round-2 Major + Minor)', () => {
    // Unmatched merged PR must NOT overwrite existing Commit while keeping prior PASS
    const unmatchedMd = [
      '| ID | Disposition | Status (`integration/m2`) | Owning PR | Commit | Regression Test ID | Command | Environment | Result |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| M10 | Accepted | `MERGED` | `#12` | `aaaaaaa` | `local` | — | — | `PASS` |',
    ].join('\n')
    const unmatchedPrs = new Map([
      [12, { number: 12, state: 'MERGED', mergeCommit: { oid: 'bbbbbbb000000000000000000000000000000000' }, body: '', comments: [] }],
    ])
    const unchanged = updateAuditMatrixMarkdown(unmatchedMd, unmatchedPrs)
    assert.equal(unchanged.markdown, unmatchedMd)
    assert.deepEqual(unchanged.updatedFindings, [])

    // Stale managed PR test ID is removed when a newer replacement row has no test ID, preserving local prefix
    const withOldPr = new Map([
      [
        12,
        {
          number: 12,
          state: 'MERGED',
          mergeCommit: { oid: 'bbbbbbb000000000000000000000000000000000' },
          body: '| Finding | Commit | Regression Test ID | Result |\n| --- | --- | --- | --- |\n| M10 | `aaaaaaa` | `old-test` | PASS |\n',
          comments: [],
        },
      ],
    ])
    const synced1 = updateAuditMatrixMarkdown(unmatchedMd, withOldPr)
    assert.match(synced1.markdown, /\| `local` · PR: `old-test` \|/)

    const withNewerEmptyTest = new Map([
      [
        12,
        {
          number: 12,
          state: 'MERGED',
          mergeCommit: { oid: 'bbbbbbb000000000000000000000000000000000' },
          body: '| Finding | Commit | Regression Test ID | Result |\n| --- | --- | --- | --- |\n| M10 | `aaaaaaa` | `old-test` | PASS |\n',
          comments: [
            { body: '| Finding | Commit | Regression Test ID | Result |\n| --- | --- | --- | --- |\n| M10 | `bbbbbbb` | — | — |\n' },
          ],
        },
      ],
    ])
    const synced2 = updateAuditMatrixMarkdown(synced1.markdown, withNewerEmptyTest)
    assert.match(synced2.markdown, /\| `local` \|/)
    assert.doesNotMatch(synced2.markdown, /old-test/)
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

  it('CLI refuses to run without an explicit matrix path (no default location)', () => {
    let stderr = ''
    let exitCode = 0
    try {
      execFileSync(process.execPath, [CLI, '--check'], {
        stdio: 'pipe',
        env: { ...process.env, CONDUCTABLE_AUDIT_MATRIX: '' },
      })
    } catch (err) {
      const e = /** @type {{ status?: number, stderr?: Buffer }} */ (err)
      exitCode = e.status ?? 1
      stderr = e.stderr?.toString() ?? ''
    }
    assert.notEqual(exitCode, 0)
    assert.match(stderr, /CONDUCTABLE_AUDIT_MATRIX/)
  })

  it('CLI updates matrix from fixtures, fails --check when stale, and passes --check after sync', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'audit-matrix-test-'))
    const matrixCopy = join(tmp, 'audit-matrix.md')
    copyFileSync(join(FIXTURES, 'sample-matrix.md'), matrixCopy)

    try {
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

      execFileSync(
        process.execPath,
        [CLI, '--matrix', matrixCopy, '--fixtures', join(FIXTURES, 'sample-prs.json')],
        { encoding: 'utf8' },
      )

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
