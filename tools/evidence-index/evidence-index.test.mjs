/**
 * Unit tests for `tools/evidence-index` using Node's built-in test runner (zero external deps).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { EvidenceIndexError, generateEvidenceIndex } from './index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURES = join(HERE, 'fixtures')
const CLI = join(HERE, 'cli.mjs')

describe('tools/evidence-index', () => {
  it('picks the latest timestamp per test ID and renders deterministic markdown', () => {
    const first = generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'valid') })
    const second = generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'valid') })

    assert.equal(first.markdown, second.markdown)
    assert.equal(first.entries.length, 2)
    assert.equal(first.entries[0]?.testId, 'PROV-01')
    assert.equal(first.entries[0]?.latestRun, '2026-12-31T22-13-58-936Z')
    assert.equal(first.entries[0]?.status, 'PASS')
    assert.equal(first.entries[0]?.commit, '7c66d6d')
    assert.match(first.markdown, /\| PROV-01 \| `2026-12-31T22-13-58-936Z` \| `7c66d6d` \| darwin\/arm64; node v24\.21\.0; dsh 0\.4\.1-alpha\.1; llmModel DeepSeek-V4\.1-Flash \| `PASS` \| `artifacts\/evidence\/PROV-01\/2026-12-31T22-13-58-936Z\/manifest\.json` \|/)
    assert.match(first.markdown, /\| PROV-02 \| `2026-12-31T23-31-29-500Z` \| `6c03e26` \| darwin\/arm64; node v24\.21\.0; codex 0\.180\.0 \| `NOT_VERIFIED` \|/)
  })

  it('fails when a manifest labels a scripted model as real', () => {
    assert.throws(
      () => generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'scripted-as-real') }),
      (err) => {
        assert.ok(err instanceof EvidenceIndexError)
        assert.match(err.message, /mode="real" labels scripted\/fake model/)
        assert.match(err.message, /probe-1/)
        return true
      },
    )
  })

  it('fails when a manifest lacks versions', () => {
    assert.throws(
      () => generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'missing-versions') }),
      (err) => {
        assert.ok(err instanceof EvidenceIndexError)
        assert.match(err.message, /missing or empty versions/)
        return true
      },
    )
  })

  it('handles a missing evidence directory cleanly', () => {
    const res = generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'does-not-exist') })
    assert.equal(res.entries.length, 0)
    assert.match(res.markdown, /no manifests under `artifacts\/evidence\/`/)
  })

  it('CLI writes output, supports --check, and exits non-zero on invalid fixtures', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'evidence-index-test-'))
    const outFile = join(tmp, 'evidence-index.md')
    try {
      execFileSync(process.execPath, [CLI, '--evidence-dir', join(FIXTURES, 'valid'), '--out', outFile], {
        encoding: 'utf8',
      })
      const written = readFileSync(outFile, 'utf8')
      assert.match(written, /PROV-01/)

      // --check passes when output matches
      execFileSync(process.execPath, [CLI, '--evidence-dir', join(FIXTURES, 'valid'), '--out', outFile, '--check'], {
        encoding: 'utf8',
      })

      // invalid fixture exits non-zero
      let exitCode = 0
      try {
        execFileSync(process.execPath, [CLI, '--evidence-dir', join(FIXTURES, 'scripted-as-real'), '--out', outFile], {
          stdio: 'pipe',
        })
      } catch (err) {
        exitCode = /** @type {{ status?: number }} */ (err).status ?? 1
      }
      assert.notEqual(exitCode, 0)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('fails when a manifest labels a scripted model as real in models[] array (Major 1)', () => {
    assert.throws(
      () => generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'scripted-models-array') }),
      (err) => {
        assert.ok(err instanceof EvidenceIndexError)
        assert.match(err.message, /models\[0\]\.kind \(scripted\)/)
        return true
      },
    )
  })

  it('fails when a real/real-l3 PASS manifest explicitly reports credentialsPresent=false (Major 1)', () => {
    assert.throws(
      () => generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'real-pass-no-creds') }),
      (err) => {
        assert.ok(err instanceof EvidenceIndexError)
        assert.match(err.message, /cannot report PASS when credentialsPresent is false/)
        return true
      },
    )
  })

  it('fails when manifest test ID does not match its directory name (Major 2)', () => {
    assert.throws(
      () => generateEvidenceIndex({ evidenceDir: join(FIXTURES, 'mismatched-test-id') }),
      (err) => {
        assert.ok(err instanceof EvidenceIndexError)
        assert.match(err.message, /manifest test "PROV-02" does not match directory "PROV-01"/)
        return true
      },
    )
  })

  it('CLI passes custom --evidence-dir as the display prefix (Minor)', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'evidence-index-prefix-'))
    const outFile = join(tmp, 'evidence-index.md')
    try {
      const customRel = 'tools/evidence-index/fixtures/valid'
      execFileSync(process.execPath, [CLI, '--evidence-dir', customRel, '--out', outFile], {
        encoding: 'utf8',
      })
      const written = readFileSync(outFile, 'utf8')
      assert.match(written, /`tools\/evidence-index\/fixtures\/valid\/PROV-01\//)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('resolves relative paths safely from cwd', () => {
    const rel = resolve(FIXTURES, 'valid')
    const res = generateEvidenceIndex({ evidenceDir: rel })
    assert.equal(res.entries.length, 2)
  })
})
