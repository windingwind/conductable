/**
 * Behaviour tests for the E07 (`R07`/`R08`, spec p.36) frozen-RC plugin packaging,
 * retained frozen-dir verification (zero build step), byte-for-byte user patch/config digest
 * verification, and live RC consumer activation report + COMP-01 contract validation.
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
  isValidComp01ConsumerOutput,
  prepareComp01FrozenConsumer,
  readFrozenRcActivationReport,
  verifyByteForByteFiles,
} from './install-e07-rc.mjs'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function validComp01Output() {
  return {
    major: 1,
    accessApiVersion: '1.0.0',
    keys: [
      'conductableAccessV1',
      'conductableSessionV1',
      'conductableOrganizationV1',
      'conductableMessagingV1',
      'conductableCoordinationV1',
    ],
    rangeOk: true,
    rangeDenied: false,
    digest: `sha256:${'f'.repeat(64)}`,
    sessionId: 'dsh:local:native-1',
    acceptedOk: true,
    unsupportedErrorValid: true,
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('prepareComp01FrozenConsumer (retained frozen-dir path, zero build step)', () => {
  it('verifies a retained frozen RC directory against an independently pinned baseline without building', () => {
    const workDir = makeTempDir('e07-retained-rc-')
    const repoRoot = join(workDir, 'repo')
    const frozenDir = join(workDir, 'frozen-rc')
    mkdirSync(join(repoRoot, 'fixtures', 'legacy-plugins'), { recursive: true })
    mkdirSync(join(frozenDir, 'tarballs'), { recursive: true })
    mkdirSync(join(frozenDir, 'consumer', 'dist'), { recursive: true })

    const tarballBytes = Buffer.from('fake-frozen-api-v1-tarball-bytes')
    const consumerBytes = Buffer.from('console.log("{}")\n')
    const tarballSha = createHash('sha256').update(tarballBytes).digest('hex')
    const consumerSha = createHash('sha256').update(consumerBytes).digest('hex')
    const reportSha = 'a'.repeat(64)

    writeFileSync(join(frozenDir, 'tarballs', 'conductable-api-v1.tgz'), tarballBytes)
    writeFileSync(join(frozenDir, 'consumer', 'dist', 'consumer.js'), consumerBytes)
    writeFileSync(
      join(frozenDir, 'baseline-manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        baselineId: 'rc1-frozen',
        gitRef: 'deadbeef',
        resolvedCommit: 'deadbeef',
        packageName: '@conductable/api-v1',
        packageVersion: '1.0.0-rc.1',
        contractReportSha256: reportSha,
        exports: ['.', './common', './session'],
        tarball: 'tarballs/conductable-api-v1.tgz',
        tarballSha256: tarballSha,
        tarballBytes: tarballBytes.length,
        compiledConsumer: 'consumer/dist/consumer.js',
        compiledConsumerSha256: consumerSha,
      }, null, 2),
    )
    writeFileSync(
      join(frozenDir, 'SHA256SUMS'),
      `${tarballSha}  tarballs/conductable-api-v1.tgz\n${consumerSha}  consumer/dist/consumer.js\n`,
    )

    const baselinePath = join(repoRoot, 'fixtures', 'legacy-plugins', 'comp01-baseline.json')
    writeFileSync(
      baselinePath,
      JSON.stringify({
        baselineId: 'rc1-frozen',
        isRealFrozenRc: true,
        gitRef: 'deadbeef',
        packageName: '@conductable/api-v1',
        packageVersion: '1.0.0-rc.1',
        consumerPath: 'fixtures/legacy-plugins/rc-consumer',
        contractReportSha256: reportSha,
        pinnedTarballSha256: tarballSha,
        pinnedConsumerSha256: consumerSha,
        expectedExports: ['.', './common', './session'],
      }, null, 2),
    )

    const res = prepareComp01FrozenConsumer({
      repoRoot,
      workDir,
      frozenDir,
      baselinePath,
    })
    expect(res).toEqual({
      baselineId: 'rc1-frozen',
      isRealFrozenRc: true,
      compiledConsumerPath: join(frozenDir, 'consumer', 'dist', 'consumer.js'),
      consumerSha256: consumerSha,
      source: 'frozen-dir',
    })
  })
})

describe('createFrozenRcPluginTarball (E07 COMP-01 frozen RC consumer)', () => {
  it('wraps an unmodified pre-compiled consumer JS bundle with exact SHA-256 preservation and dsh.bundle manifest', () => {
    const workDir = makeTempDir('e07-rc-pack-')
    const consumerSrc = 'console.log(JSON.stringify({ major: 1 }))\n'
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
    expect(packed.pkgJson.peerDependencies?.['@conductable/api-v1']).toBe('>=0.0.0')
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

describe('readFrozenRcActivationReport and COMP-01 contract validation', () => {
  it('rejects missing, stale-nonce, tampered-consumer-hash, old/missing api-v1 version, and contradictory COMP-01 output', () => {
    const workDir = makeTempDir('e07-rc-report-')
    mkdirSync(workDir, { recursive: true })
    const reportPath = join(workDir, 'rc-report.json')
    const goodHash = 'a'.repeat(64)

    expect(
      readFrozenRcActivationReport({
        reportPath,
        expectedNonce: 'n1',
        expectedConsumerSha256: goodHash,
        expectedApiV1Version: '0.0.1',
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'missing-report' })

    // Stale nonce
    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'old', ok: true, consumerSha256: goodHash, apiV1Version: '0.0.1', consumerOutput: validComp01Output() }),
    )
    expect(
      readFrozenRcActivationReport({
        reportPath,
        expectedNonce: 'n1',
        expectedConsumerSha256: goodHash,
        expectedApiV1Version: '0.0.1',
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'stale-nonce' })

    // Tampered consumer hash
    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: 'b'.repeat(64), apiV1Version: '0.0.1', consumerOutput: validComp01Output() }),
    )
    expect(
      readFrozenRcActivationReport({
        reportPath,
        expectedNonce: 'n1',
        expectedConsumerSha256: goodHash,
        expectedApiV1Version: '0.0.1',
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'consumer-sha-mismatch' })

    // Old api-v1 version (0.0.0 when upgraded 0.0.1 is expected)
    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: goodHash, apiV1Version: '0.0.0', consumerOutput: validComp01Output() }),
    )
    expect(
      readFrozenRcActivationReport({
        reportPath,
        expectedNonce: 'n1',
        expectedConsumerSha256: goodHash,
        expectedApiV1Version: '0.0.1',
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'api-v1-version-mismatch' })

    // Missing (null) api-v1 version
    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: goodHash, apiV1Version: null, consumerOutput: validComp01Output() }),
    )
    expect(
      readFrozenRcActivationReport({
        reportPath,
        expectedNonce: 'n1',
        expectedConsumerSha256: goodHash,
        expectedApiV1Version: '0.0.1',
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'api-v1-version-mismatch' })

    // Contradictory COMP-01 output (major:2, rangeOk:false, rangeDenied:true, acceptedOk:false, unsupportedErrorValid:false)
    const contradictory = { major: 2, rangeOk: false, rangeDenied: true, acceptedOk: false, unsupportedErrorValid: false }
    expect(isValidComp01ConsumerOutput(contradictory)).toBe(false)
    expect(isValidComp01ConsumerOutput({ ok: true })).toBe(false)
    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: goodHash, apiV1Version: '0.0.1', consumerOutput: contradictory }),
    )
    expect(
      readFrozenRcActivationReport({
        reportPath,
        expectedNonce: 'n1',
        expectedConsumerSha256: goodHash,
        expectedApiV1Version: '0.0.1',
        workDir,
      }),
    ).toMatchObject({ ok: false, reason: 'invalid-consumer-output' })

    // Valid report with upgraded 0.0.1 API and full COMP-01 contract output
    writeFileSync(
      reportPath,
      JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: goodHash, apiV1Version: '0.0.1', consumerOutput: validComp01Output() }),
    )
    expect(
      readFrozenRcActivationReport({
        reportPath,
        expectedNonce: 'n1',
        expectedConsumerSha256: goodHash,
        expectedApiV1Version: '0.0.1',
        workDir,
      }),
    ).toEqual({
      ok: true,
      reason: 'ok',
      consumerSha256: goodHash,
      apiV1Version: '0.0.1',
    })
  })
})
