/**
 * Behaviour tests for the E07 (`R07`/`R08`, spec p.36) frozen-RC plugin packaging,
 * byte-for-byte user patch/config digest verification, and live RC consumer activation report
 * validation used by `scripts/test-install.mjs`.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  E07_FROZEN_RC_PKG_NAME,
  E07_FROZEN_RC_PLUGIN_ID,
  createFrozenRcPluginTarball,
  readFrozenRcActivationReport,
  verifyByteForByteFiles,
} from './install-e07-rc.mjs'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('createFrozenRcPluginTarball (E07 COMP-01 frozen RC consumer)', () => {
  it('wraps an unmodified pre-compiled consumer JS bundle with exact SHA-256 preservation and dsh.bundle manifest', () => {
    const workDir = makeTempDir('e07-rc-pack-')
    const consumerSrc = 'console.log(JSON.stringify({ ok: true, apiMajor: 1 }))\n'
    const consumerPath = join(workDir, 'consumer.js')
    writeFileSync(consumerPath, consumerSrc, 'utf8')
    const expectedConsumerSha = createHash('sha256').update(consumerSrc).digest('hex')

    const tarballPath = join(workDir, 'conductable-e07-frozen-rc-consumer-0.0.0.tgz')
    const packed = createFrozenRcPluginTarball({
      destTarball: tarballPath,
      scratchDir: workDir,
      compiledConsumerPath: consumerPath,
      expectedConsumerSha256: expectedConsumerSha,
      baselineId: 'm2-standin-c3054d7',
      isRealFrozenRc: false,
    })

    expect(packed.pkgJson.name).toBe(E07_FROZEN_RC_PKG_NAME)
    expect(packed.pkgJson.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(packed.pkgJson.engines?.dsh).toBe('>=0.4.1-alpha.1 <0.5.0')
    expect(packed.consumerSha256).toBe(expectedConsumerSha)
    expect(packed.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(E07_FROZEN_RC_PLUGIN_ID).toBe('conductable-e07-frozen-rc-consumer')
  })

  it('refuses to pack when the pre-compiled consumer bytes do not match expectedConsumerSha256', () => {
    const workDir = makeTempDir('e07-rc-tamper-')
    const consumerPath = join(workDir, 'consumer.js')
    writeFileSync(consumerPath, 'console.log("tampered")\n', 'utf8')

    expect(() =>
      createFrozenRcPluginTarball({
        destTarball: join(workDir, 'out.tgz'),
        scratchDir: workDir,
        compiledConsumerPath: consumerPath,
        expectedConsumerSha256: '0'.repeat(64),
        baselineId: 'm2-standin-c3054d7',
        isRealFrozenRc: false,
      }),
    ).toThrow(/SHA-256 mismatch/i)
  })
})

describe('verifyByteForByteFiles', () => {
  it('verifies exact byte-for-byte SHA-256 equality and detects single-byte drift', () => {
    const workDir = makeTempDir('e07-b2b-')
    const patchPath = join(workDir, 'cordis.patch.yml')
    const cfgPath = join(workDir, 'conductable.user.json')
    writeFileSync(patchPath, '# user override\nplugins: {}\n', 'utf8')
    writeFileSync(cfgPath, '{"markerKey":"k","markerValue":"v"}\n', 'utf8')

    const baseline = verifyByteForByteFiles(workDir, [
      { label: 'cordis.patch.yml', path: patchPath },
      { label: 'conductable.user.json', path: cfgPath },
    ])
    expect(baseline.ok).toBe(true)
    expect(baseline.digests['cordis.patch.yml']).toMatch(/^[0-9a-f]{64}$/)

    // Exact match passes
    const afterSame = verifyByteForByteFiles(
      workDir,
      [
        { label: 'cordis.patch.yml', path: patchPath },
        { label: 'conductable.user.json', path: cfgPath },
      ],
      baseline.digests,
    )
    expect(afterSame.ok).toBe(true)
    expect(afterSame.mismatches).toEqual([])

    // Single-byte mutation fails with mismatch reported
    writeFileSync(patchPath, '# user override\nplugins: {} \n', 'utf8')
    const afterDrift = verifyByteForByteFiles(
      workDir,
      [
        { label: 'cordis.patch.yml', path: patchPath },
        { label: 'conductable.user.json', path: cfgPath },
      ],
      baseline.digests,
    )
    expect(afterDrift.ok).toBe(false)
    expect(afterDrift.mismatches).toEqual(['cordis.patch.yml'])
  })
})

describe('readFrozenRcActivationReport', () => {
  it('rejects missing, stale-nonce, tampered-consumer-hash, or failed reports and accepts valid live reports', () => {
    const workDir = makeTempDir('e07-rc-report-')
    mkdirSync(workDir, { recursive: true })
    const reportPath = join(workDir, 'rc-report.json')
    const goodHash = 'a'.repeat(64)

    expect(
      readFrozenRcActivationReport({ reportPath, expectedNonce: 'n1', expectedConsumerSha256: goodHash, workDir }),
    ).toMatchObject({ ok: false, reason: 'missing-report' })

    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'old', ok: true, consumerSha256: goodHash, apiV1Version: '0.0.1' }),
    )
    expect(
      readFrozenRcActivationReport({ reportPath, expectedNonce: 'n1', expectedConsumerSha256: goodHash, workDir }),
    ).toMatchObject({ ok: false, reason: 'stale-nonce' })

    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: 'b'.repeat(64), apiV1Version: '0.0.1' }),
    )
    expect(
      readFrozenRcActivationReport({ reportPath, expectedNonce: 'n1', expectedConsumerSha256: goodHash, workDir }),
    ).toMatchObject({ ok: false, reason: 'consumer-sha-mismatch' })

    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: goodHash, apiV1Version: '0.0.1', consumerOutput: { ok: true } }),
    )
    expect(
      readFrozenRcActivationReport({ reportPath, expectedNonce: 'n1', expectedConsumerSha256: goodHash, workDir }),
    ).toEqual({
      ok: true,
      reason: 'ok',
      consumerSha256: goodHash,
      apiV1Version: '0.0.1',
    })
  })
})
