/**
 * Behaviour tests for the E07 (`R07`/`R08`, spec p.36) frozen-RC plugin packaging,
 * retained frozen-dir verification (zero build step), byte-for-byte user patch/config digest
 * verification, and live RC consumer activation report + COMP-01 contract validation.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  E07_FROZEN_RC_PKG_NAME,
  E07_FROZEN_RC_PLUGIN_ID,
  EXPECTED_COMP01_CONSUMER_OUTPUT,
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

function validComp01Output(): Record<string, unknown> {
  return {
    ...EXPECTED_COMP01_CONSUMER_OUTPUT,
    keys: [...EXPECTED_COMP01_CONSUMER_OUTPUT.keys],
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

interface RetainedFrozenFixtureOptions {
  readonly repoRoot: string
  readonly artifactDir: string
  readonly baselineId: string
  readonly gitRef: string
  readonly packageVersion: string
  readonly reportSha: string
  readonly tarballText: string
  readonly retainedArtifactsDir?: string
}

function writeRetainedFrozenFixture(opts: RetainedFrozenFixtureOptions): {
  readonly baselinePath: string
  readonly manifestPath: string
  readonly consumerPath: string
  readonly consumerSha: string
  readonly cleanManifest: Record<string, unknown>
  readonly baseDescriptor: Record<string, unknown>
} {
  mkdirSync(join(opts.repoRoot, 'fixtures', 'legacy-plugins'), { recursive: true })
  mkdirSync(join(opts.artifactDir, 'tarballs'), { recursive: true })
  mkdirSync(join(opts.artifactDir, 'consumer', 'dist'), { recursive: true })

  const tarballBytes = Buffer.from(opts.tarballText)
  const consumerBytes = Buffer.from('console.log("{}")\n')
  const tarballSha = createHash('sha256').update(tarballBytes).digest('hex')
  const consumerSha = createHash('sha256').update(consumerBytes).digest('hex')
  const exportsList = ['.', './common', './session']

  const consumerPath = join(opts.artifactDir, 'consumer', 'dist', 'consumer.js')
  writeFileSync(join(opts.artifactDir, 'tarballs', 'conductable-api-v1.tgz'), tarballBytes)
  writeFileSync(consumerPath, consumerBytes)

  const cleanManifest: Record<string, unknown> = {
    schemaVersion: 1,
    baselineId: opts.baselineId,
    gitRef: opts.gitRef,
    resolvedCommit: opts.gitRef,
    gitDirty: false,
    packageName: '@conductable/api-v1',
    packageVersion: opts.packageVersion,
    contractReportSha256: opts.reportSha,
    exports: exportsList,
    tarball: 'tarballs/conductable-api-v1.tgz',
    tarballSha256: tarballSha,
    tarballBytes: tarballBytes.length,
    compiledConsumer: 'consumer/dist/consumer.js',
    compiledConsumerSha256: consumerSha,
  }
  const manifestPath = join(opts.artifactDir, 'baseline-manifest.json')
  writeFileSync(manifestPath, JSON.stringify(cleanManifest, null, 2))
  writeFileSync(
    join(opts.artifactDir, 'SHA256SUMS'),
    `${tarballSha}  tarballs/conductable-api-v1.tgz\n${consumerSha}  consumer/dist/consumer.js\n`,
  )

  const baselinePath = join(opts.repoRoot, 'fixtures', 'legacy-plugins', 'comp01-baseline.json')
  const baseDescriptor: Record<string, unknown> = {
    baselineId: opts.baselineId,
    isRealFrozenRc: true,
    gitDirty: false,
    gitRef: opts.gitRef,
    ...(opts.retainedArtifactsDir !== undefined
      ? { retainedArtifactsDir: opts.retainedArtifactsDir }
      : {}),
    packageName: '@conductable/api-v1',
    packageVersion: opts.packageVersion,
    consumerPath: 'fixtures/legacy-plugins/rc-consumer',
    contractReportSha256: opts.reportSha,
    pinnedTarballSha256: tarballSha,
    pinnedConsumerSha256: consumerSha,
    expectedExports: exportsList,
  }
  writeFileSync(baselinePath, JSON.stringify(baseDescriptor, null, 2))

  return { baselinePath, manifestPath, consumerPath, consumerSha, cleanManifest, baseDescriptor }
}

describe('prepareComp01FrozenConsumer (retained frozen-dir path, zero build step)', () => {
  it('verifies a retained frozen RC directory against an independently pinned baseline without building', () => {
    const workDir = makeTempDir('e07-retained-rc-')
    const repoRoot = join(workDir, 'repo')
    const frozenDir = join(workDir, 'frozen-rc')
    const { baselinePath, consumerPath, consumerSha } = writeRetainedFrozenFixture({
      repoRoot,
      artifactDir: frozenDir,
      baselineId: 'rc1-frozen',
      gitRef: 'deadbeef',
      packageVersion: '1.0.0-rc.1',
      reportSha: 'a'.repeat(64),
      tarballText: 'fake-frozen-api-v1-tarball-bytes',
    })

    const res = prepareComp01FrozenConsumer({ repoRoot, workDir, frozenDir, baselinePath })
    expect(res).toEqual({
      baselineId: 'rc1-frozen',
      isRealFrozenRc: true,
      compiledConsumerPath: consumerPath,
      consumerSha256: consumerSha,
      source: 'frozen-dir',
    })
  })

  it('resolves retainedArtifactsDir with CONDUCTABLE_COMP01_FROZEN_DIR unset and without the pinned git object, failing closed on missing dir or dirty provenance', () => {
    const workDir = makeTempDir('e07-prepare-unset-override-')
    const repoRoot = join(workDir, 'shallow-no-git-repo')
    const retainedRel = 'fixtures/legacy-plugins/m2-rc-test'
    const { baselinePath, manifestPath, consumerPath, consumerSha, cleanManifest, baseDescriptor } =
      writeRetainedFrozenFixture({
        repoRoot,
        artifactDir: join(repoRoot, retainedRel),
        baselineId: 'm2-rc-test',
        gitRef: 'fa88f9448e93c3bdff168e284be0330be9e97a19',
        packageVersion: '0.0.0',
        reportSha: 'b'.repeat(64),
        tarballText: 'retained-m2-rc-tarball-bytes',
        retainedArtifactsDir: retainedRel,
      })

    // Positive: repoRoot is not even a git checkout and frozenDir is omitted; uses retainedArtifactsDir cleanly.
    const res = prepareComp01FrozenConsumer({ repoRoot, workDir, baselinePath })
    expect(res).toEqual({
      baselineId: 'm2-rc-test',
      isRealFrozenRc: true,
      compiledConsumerPath: consumerPath,
      consumerSha256: consumerSha,
      source: 'frozen-dir',
    })

    // Negative: isRealFrozenRc=true with neither frozenDir nor retainedArtifactsDir fails closed (never falls back to git archive).
    const noDirBaselinePath = join(repoRoot, 'fixtures', 'legacy-plugins', 'comp01-no-dir.json')
    writeFileSync(
      noDirBaselinePath,
      JSON.stringify({ ...baseDescriptor, retainedArtifactsDir: null }, null, 2),
    )
    expect(() =>
      prepareComp01FrozenConsumer({ repoRoot, workDir, baselinePath: noDirBaselinePath }),
    ).toThrow(/CONDUCTABLE_COMP01_FROZEN_DIR/)

    // Negative: dirty retained manifest fails closed even with override unset.
    writeFileSync(manifestPath, JSON.stringify({ ...cleanManifest, gitDirty: true }, null, 2))
    expect(() => prepareComp01FrozenConsumer({ repoRoot, workDir, baselinePath })).toThrow(
      /gitDirty: false/,
    )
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

    // Single-field negative controls: mutate one field at a time on an otherwise valid COMP-01 output.
    const missingAccessApi = validComp01Output()
    delete missingAccessApi.accessApiVersion
    const singleFieldCases: readonly { label: string; output: Record<string, unknown> }[] = [
      { label: 'wrong accessApiVersion', output: { ...validComp01Output(), accessApiVersion: '2.0.0' } },
      { label: 'missing accessApiVersion', output: missingAccessApi },
      { label: 'wrong digest', output: { ...validComp01Output(), digest: `sha256:${'0'.repeat(64)}` } },
      { label: 'wrong sessionId', output: { ...validComp01Output(), sessionId: 'wrong' } },
      { label: 'wrong major', output: { ...validComp01Output(), major: 2 } },
      { label: 'wrong rangeOk', output: { ...validComp01Output(), rangeOk: false } },
      { label: 'wrong rangeDenied', output: { ...validComp01Output(), rangeDenied: true } },
      { label: 'wrong acceptedOk', output: { ...validComp01Output(), acceptedOk: false } },
      { label: 'wrong unsupportedErrorValid', output: { ...validComp01Output(), unsupportedErrorValid: false } },
      { label: 'extra field', output: { ...validComp01Output(), unexpected: true } },
    ]
    for (const tc of singleFieldCases) {
      expect(isValidComp01ConsumerOutput(tc.output), tc.label).toBe(false)
      writeFileSync(
        reportPath,
        JSON.stringify({ nonce: 'n1', ok: true, consumerSha256: goodHash, apiV1Version: '0.0.1', consumerOutput: tc.output }),
      )
      expect(
        readFrozenRcActivationReport({
          reportPath,
          expectedNonce: 'n1',
          expectedConsumerSha256: goodHash,
          expectedApiV1Version: '0.0.1',
          workDir,
        }),
        tc.label,
      ).toMatchObject({ ok: false, reason: 'invalid-consumer-output' })
    }

    // Valid report with upgraded 0.0.1 API and exact COMP-01 contract output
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

  it('packed wrapper apply() rejects single-field COMP-01 drift (accessApiVersion, digest, sessionId) and accepts exact baseline output', async () => {
    const workDir = makeTempDir('e07-wrapper-apply-')
    const profileDir = join(workDir, 'profile')
    const bundleDir = join(profileDir, 'node_modules', '@conductable', 'bundle')
    const sessionDir = join(profileDir, 'node_modules', '@conductable', 'session')
    const apiDir = join(profileDir, 'node_modules', '@conductable', 'api-v1')
    mkdirSync(bundleDir, { recursive: true })
    mkdirSync(sessionDir, { recursive: true })
    mkdirSync(apiDir, { recursive: true })
    writeFileSync(join(bundleDir, 'package.json'), JSON.stringify({ name: '@conductable/bundle', version: '0.0.1' }))
    writeFileSync(join(sessionDir, 'package.json'), JSON.stringify({ name: '@conductable/session', version: '0.0.1' }))
    writeFileSync(join(apiDir, 'package.json'), JSON.stringify({ name: '@conductable/api-v1', version: '0.0.1' }))

    const runWrapperCase = async (name: string, emitted: Record<string, unknown>, expectOk: boolean) => {
      const caseDir = join(workDir, name)
      mkdirSync(caseDir, { recursive: true })
      const consumerSrc = `console.log(JSON.stringify(${JSON.stringify(emitted)}));\n`
      const consumerPath = join(caseDir, 'consumer.js')
      writeFileSync(consumerPath, consumerSrc, 'utf8')
      const consumerSha = createHash('sha256').update(consumerSrc).digest('hex')
      const tgzPath = join(caseDir, 'pkg.tgz')
      createFrozenRcPluginTarball({
        destTarball: tgzPath,
        scratchDir: caseDir,
        compiledConsumerPath: consumerPath,
        expectedConsumerSha256: consumerSha,
        baselineId: 'test',
        isRealFrozenRc: false,
      })
      const extractDir = join(caseDir, 'extracted')
      mkdirSync(extractDir, { recursive: true })
      execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir])
      const mod = (await import(pathToFileURL(join(extractDir, 'package', 'lib', 'index.js')).href)) as {
        apply: () => void
      }
      const reportPath = join(caseDir, 'report.json')
      const prevOut = process.env.CONDUCTABLE_E07_RC_PROBE_OUT
      const prevNonce = process.env.CONDUCTABLE_E07_RC_PROBE_NONCE
      const prevProfile = process.env.CONDUCTABLE_E07_RC_PROFILE_DIR
      try {
        process.env.CONDUCTABLE_E07_RC_PROBE_OUT = reportPath
        process.env.CONDUCTABLE_E07_RC_PROBE_NONCE = `nonce-${name}`
        process.env.CONDUCTABLE_E07_RC_PROFILE_DIR = profileDir
        mod.apply()
      } finally {
        if (prevOut === undefined) delete process.env.CONDUCTABLE_E07_RC_PROBE_OUT
        else process.env.CONDUCTABLE_E07_RC_PROBE_OUT = prevOut
        if (prevNonce === undefined) delete process.env.CONDUCTABLE_E07_RC_PROBE_NONCE
        else process.env.CONDUCTABLE_E07_RC_PROBE_NONCE = prevNonce
        if (prevProfile === undefined) delete process.env.CONDUCTABLE_E07_RC_PROFILE_DIR
        else process.env.CONDUCTABLE_E07_RC_PROFILE_DIR = prevProfile
      }
      const rawReport = JSON.parse(readFileSync(reportPath, 'utf8')) as { ok: boolean }
      expect(rawReport.ok, `wrapper ok (${name})`).toBe(expectOk)
      const verdict = readFrozenRcActivationReport({
        reportPath,
        expectedNonce: `nonce-${name}`,
        expectedConsumerSha256: consumerSha,
        expectedApiV1Version: '0.0.1',
        workDir,
      })
      expect(verdict.ok, name).toBe(expectOk)
    }

    const missingAccessApi = validComp01Output()
    delete missingAccessApi.accessApiVersion
    await runWrapperCase('exact-ok', validComp01Output(), true)
    await runWrapperCase('bad-access-version', { ...validComp01Output(), accessApiVersion: '2.0.0' }, false)
    await runWrapperCase('missing-access-version', missingAccessApi, false)
    await runWrapperCase('bad-digest', { ...validComp01Output(), digest: `sha256:${'0'.repeat(64)}` }, false)
    await runWrapperCase('bad-session-id', { ...validComp01Output(), sessionId: 'wrong' }, false)
  })
})
