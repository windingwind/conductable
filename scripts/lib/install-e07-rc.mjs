/**
 * E07 (`R07`/`R08`, spec p.36) frozen-RC plugin packaging, byte-for-byte user patch/config
 * verification, and live RC consumer activation report validation for `scripts/test-install.mjs`.
 *
 * Wraps L8's COMP-01 pre-compiled RC consumer (`fixtures/legacy-plugins/comp01-baseline.json` /
 * `scripts/compat/pack-rc-baseline.mjs`) unchanged (zero recompilation, verified by SHA-256) as an
 * installable DSH bundle served over the loopback registry via `dsh plugin add`.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import {
  loadComp01Baseline,
  packBaselineFromGitRef,
  verifyFrozenBaselineArtifacts,
} from '../compat/pack-rc-baseline.mjs'
import { assertPathContainedIn, readIsolatedFile } from './install-gate.mjs'

/** Package name for the E07 frozen RC consumer plugin installed via `dsh plugin add`. */
export const E07_FROZEN_RC_PKG_NAME = '@conductable/e07-frozen-rc-consumer'

/** Cordis plugin ID declared by `@conductable/e07-frozen-rc-consumer`. */
export const E07_FROZEN_RC_PLUGIN_ID = 'conductable-e07-frozen-rc-consumer'

/**
 * Exact deterministic output contract produced by `fixtures/legacy-plugins/rc-consumer/src/consumer.ts`
 * against `@conductable/api-v1` v1. Shared by both the packed wrapper and `readFrozenRcActivationReport`.
 */
export const EXPECTED_COMP01_CONSUMER_OUTPUT = Object.freeze({
  major: 1,
  accessApiVersion: '1.0.0',
  keys: Object.freeze([
    'conductableAccessV1',
    'conductableSessionV1',
    'conductableOrganizationV1',
    'conductableMessagingV1',
    'conductableCoordinationV1',
  ]),
  rangeOk: true,
  rangeDenied: false,
  digest: 'sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777',
  sessionId: 'sess_v1_OTpkc2g6bG9jYWw6bmF0aXZlLTE',
  acceptedOk: true,
  unsupportedErrorValid: true,
})

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Validates that `output` exactly matches every emitted field of `expected`
 * (`EXPECTED_COMP01_CONSUMER_OUTPUT` by default), rejecting missing, extra, or drifted fields
 * including `accessApiVersion`, `digest`, and `sessionId`.
 * @param {unknown} output
 * @param {Readonly<Record<string, unknown>>} [expected]
 * @returns {boolean}
 */
export function isValidComp01ConsumerOutput(output, expected = EXPECTED_COMP01_CONSUMER_OUTPUT) {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return false
  const obj = /** @type {Record<string, unknown>} */ (output)
  const exp = /** @type {Record<string, unknown>} */ (expected)
  const expectedKeys = Object.keys(exp)
  const actualKeys = Object.keys(obj)
  if (actualKeys.length !== expectedKeys.length) return false
  for (const key of expectedKeys) {
    if (!Object.prototype.hasOwnProperty.call(obj, key)) return false
    const expVal = exp[key]
    const actVal = obj[key]
    if (Array.isArray(expVal)) {
      if (!Array.isArray(actVal) || actVal.length !== expVal.length) return false
      for (let i = 0; i < expVal.length; i += 1) {
        if (actVal[i] !== expVal[i]) return false
      }
    } else if (actVal !== expVal) {
      return false
    }
  }
  return true
}

/**
 * Prepares L8's COMP-01 RC consumer artifact for E07 install/upgrade verification.
 * Resolves the retained frozen RC directory from `frozenDir` (`CONDUCTABLE_COMP01_FROZEN_DIR`)
 * or `baseline.retainedArtifactsDir` relative to `repoRoot`. Whenever `baseline.isRealFrozenRc`
 * is true or a retained directory is resolved, verifies the retained artifacts with zero
 * compilation via `verifyFrozenBaselineArtifacts` (failing closed if missing/mismatched);
 * `packBaselineFromGitRef` is reserved strictly for stand-in rehearsals (`isRealFrozenRc: false`).
 * @param {{ repoRoot: string, workDir: string, frozenDir?: string, baselinePath?: string }} params
 */
export function prepareComp01FrozenConsumer({ repoRoot, workDir, frozenDir, baselinePath }) {
  const baseline = loadComp01Baseline(repoRoot, baselinePath)
  const trimmedFrozenDir = frozenDir && frozenDir.trim().length > 0 ? frozenDir.trim() : undefined
  const retainedRel =
    /** @type {{ retainedArtifactsDir?: unknown }} */ (baseline).retainedArtifactsDir
  const retainedDir =
    typeof retainedRel === 'string' && retainedRel.trim().length > 0
      ? resolve(repoRoot, retainedRel.trim())
      : undefined
  const resolvedFrozenDir = trimmedFrozenDir ?? retainedDir
  if (baseline.isRealFrozenRc || resolvedFrozenDir) {
    const verified = verifyFrozenBaselineArtifacts({
      baselineDir: resolvedFrozenDir,
      baseline,
      repoRoot,
      requireCleanProvenance: baseline.isRealFrozenRc,
    })
    return {
      baselineId: baseline.baselineId,
      isRealFrozenRc: baseline.isRealFrozenRc,
      compiledConsumerPath: verified.compiledEntry,
      consumerSha256: verified.manifest.compiledConsumerSha256,
      source: 'frozen-dir',
    }
  }
  const outDir = join(workDir, 'comp01-rehearsal-baseline')
  const built = packBaselineFromGitRef({
    repoRoot,
    gitRef: baseline.gitRef,
    outDir,
    baselineId: baseline.baselineId,
    consumerPath: baseline.consumerPath,
    packageName: baseline.packageName,
    expectedPackageVersion: baseline.packageVersion,
    expectedReportSha256: baseline.contractReportSha256,
    expectedExports: baseline.expectedExports,
  })
  return {
    baselineId: baseline.baselineId,
    isRealFrozenRc: false,
    compiledConsumerPath: built.compiledEntry,
    consumerSha256: built.manifest.compiledConsumerSha256,
    source: 'rehearsal-git-archive',
  }
}

/**
 * Packs the unmodified pre-compiled COMP-01 RC consumer (`dist/consumer.js`, SHA-256 verified)
 * into an installable DSH plugin tarball served via the loopback registry.
 * @param {{
 *   destTarball: string,
 *   scratchDir: string,
 *   compiledConsumerPath: string,
 *   expectedConsumerSha256: string,
 *   baselineId: string,
 *   isRealFrozenRc: boolean,
 * }} params
 */
export function createFrozenRcPluginTarball({
  destTarball,
  scratchDir,
  compiledConsumerPath,
  expectedConsumerSha256,
  baselineId,
  isRealFrozenRc,
}) {
  const consumerBytes = readFileSync(compiledConsumerPath)
  const actualConsumerSha = sha256Buffer(consumerBytes)
  if (actualConsumerSha !== expectedConsumerSha256) {
    throw new Error(
      `Frozen RC consumer SHA-256 mismatch: expected ${expectedConsumerSha256}, got ${actualConsumerSha}`,
    )
  }

  const pkgJson = {
    name: E07_FROZEN_RC_PKG_NAME,
    version: '0.0.0',
    private: true,
    type: 'module',
    main: 'lib/index.js',
    engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' },
    peerDependencies: { '@deepseek-ai/cordis': '~4.3.1-alpha.1', '@conductable/api-v1': '>=0.0.0' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }

  // Thin Cordis wrapper that executes the UNMODIFIED pre-compiled dist/consumer.js against the
  // profile's active @conductable/api-v1 (resolved through the installed @conductable/bundle ->
  // @conductable/session graph so bundle upgrades upgrade the API under test), without recompiling.
  const entrySource = [
    'import { execFileSync } from "node:child_process";',
    'import { createHash } from "node:crypto";',
    'import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";',
    'import { createRequire } from "node:module";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    `export const name = ${JSON.stringify(E07_FROZEN_RC_PLUGIN_ID)};`,
    `const EXPECTED_COMP01_CONSUMER_OUTPUT = ${JSON.stringify(EXPECTED_COMP01_CONSUMER_OUTPUT)};`,
    isValidComp01ConsumerOutput.toString(),
    'function resolveProfileApiV1Dir(profileDir) {',
    '  const bundlePkgPath = join(profileDir, "node_modules", "@conductable", "bundle", "package.json");',
    '  const bundleReq = createRequire(bundlePkgPath);',
    '  const sessionPkgPath = bundleReq.resolve("@conductable/session/package.json");',
    '  const sessionReq = createRequire(sessionPkgPath);',
    '  const apiPkgPath = sessionReq.resolve("@conductable/api-v1/package.json");',
    '  const apiPkg = JSON.parse(readFileSync(apiPkgPath, "utf8"));',
    '  return { apiDir: dirname(apiPkgPath), apiV1Version: typeof apiPkg.version === "string" ? apiPkg.version : null };',
    '}',
    'export function apply() {',
    '  const outPath = process.env.CONDUCTABLE_E07_RC_PROBE_OUT;',
    '  const nonce = process.env.CONDUCTABLE_E07_RC_PROBE_NONCE ?? "";',
    '  const profileDir = process.env.CONDUCTABLE_E07_RC_PROFILE_DIR ?? "";',
    '  if (!outPath || !nonce || !profileDir) return;',
    '  const here = dirname(fileURLToPath(import.meta.url));',
    '  const pkgRoot = dirname(here);',
    '  const consumerPath = join(pkgRoot, "dist", "consumer.js");',
    '  const consumerBytes = readFileSync(consumerPath);',
    '  const consumerSha256 = createHash("sha256").update(consumerBytes).digest("hex");',
    '  let apiV1Version = null;',
    '  let ok = false;',
    '  let consumerOutput = null;',
    '  let stageDir = null;',
    '  try {',
    '    const resolved = resolveProfileApiV1Dir(profileDir);',
    '    apiV1Version = resolved.apiV1Version;',
    '    stageDir = mkdtempSync(join(dirname(outPath), "e07-rc-exec-"));',
    '    mkdirSync(join(stageDir, "node_modules", "@conductable"), { recursive: true });',
    '    writeFileSync(join(stageDir, "package.json"), JSON.stringify({ name: "e07-rc-exec", private: true, type: "module" }), "utf8");',
    '    symlinkSync(resolved.apiDir, join(stageDir, "node_modules", "@conductable", "api-v1"));',
    '    const stagedConsumer = join(stageDir, "consumer.js");',
    '    writeFileSync(stagedConsumer, consumerBytes);',
    '    const stdout = execFileSync(process.execPath, [stagedConsumer], { cwd: stageDir, encoding: "utf8", timeout: 15_000 });',
    '    consumerOutput = JSON.parse(stdout);',
    '    ok = isValidComp01ConsumerOutput(consumerOutput, EXPECTED_COMP01_CONSUMER_OUTPUT);',
    '  } catch {',
    '    ok = false;',
    '  } finally {',
    '    if (stageDir) rmSync(stageDir, { recursive: true, force: true });',
    '  }',
    '  writeFileSync(outPath, `${JSON.stringify({ nonce, ok, consumerSha256, apiV1Version, consumerOutput })}\\n`, "utf8");',
    '}',
    '',
  ].join('\n')

  const staging = mkdtempSync(join(scratchDir, 'e07-rc-pkg-'))
  try {
    const pkgDir = join(staging, 'package')
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    mkdirSync(join(pkgDir, 'dist'), { recursive: true })
    writeFileSync(join(pkgDir, 'package.json'), `${JSON.stringify(pkgJson, null, 2)}\n`, 'utf8')
    writeFileSync(
      join(pkgDir, 'cordis.patch.yml'),
      `- insert:\n    - id: ${E07_FROZEN_RC_PLUGIN_ID}\n      name: '${E07_FROZEN_RC_PKG_NAME}'\n`,
      'utf8',
    )
    writeFileSync(join(pkgDir, 'lib', 'index.js'), entrySource, 'utf8')
    writeFileSync(join(pkgDir, 'dist', 'consumer.js'), consumerBytes)
    execFileSync('tar', ['-czf', destTarball, '-C', staging, 'package'])
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }

  return {
    pkgJson,
    tarballPath: destTarball,
    filename: basename(destTarball),
    sha256: sha256Buffer(readFileSync(destTarball)),
    consumerSha256: actualConsumerSha,
    baselineId,
    isRealFrozenRc,
  }
}

/**
 * Computes raw-bytes SHA-256 digests for isolated files inside `workDir` and optionally verifies
 * exact byte-for-byte equality against `expectedDigests`.
 * @param {string} workDir
 * @param {readonly { label: string, path: string }[]} targets
 * @param {Readonly<Record<string, string>>} [expectedDigests]
 * @param {{ homeDir?: string }} [deps]
 */
export function verifyByteForByteFiles(workDir, targets, expectedDigests, deps = {}) {
  /** @type {Record<string, string>} */
  const digests = {}
  /** @type {string[]} */
  const mismatches = []
  for (const target of targets) {
    assertPathContainedIn(target.path, workDir, target.label, deps)
    if (!existsSync(target.path)) {
      mismatches.push(target.label)
      continue
    }
    const actual = sha256Buffer(readFileSync(target.path))
    digests[target.label] = actual
    if (expectedDigests && expectedDigests[target.label] !== actual) {
      mismatches.push(target.label)
    }
  }
  return { ok: mismatches.length === 0, digests, mismatches }
}

/**
 * Reads and validates the fresh per-boot activation report written by `@conductable/e07-frozen-rc-consumer`
 * inside the running packaged Desktop host. Enforces nonce, exact `consumerSha256`, exact
 * `expectedApiV1Version`, and full COMP-01 `consumerOutput` contract validation.
 * @param {{
 *   reportPath: string,
 *   expectedNonce: string,
 *   expectedConsumerSha256: string,
 *   expectedApiV1Version: string,
 *   workDir: string,
 * }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function readFrozenRcActivationReport(
  { reportPath, expectedNonce, expectedConsumerSha256, expectedApiV1Version, workDir },
  deps = {},
) {
  assertPathContainedIn(reportPath, workDir, 'e07-rc-probe-report', deps)
  if (!existsSync(reportPath)) {
    return { ok: false, reason: 'missing-report', consumerSha256: null, apiV1Version: null }
  }
  const raw = JSON.parse(readIsolatedFile(reportPath, workDir, 'e07-rc-probe-report', deps))
  if (typeof raw?.nonce !== 'string' || raw.nonce !== expectedNonce) {
    return { ok: false, reason: 'stale-nonce', consumerSha256: null, apiV1Version: null }
  }
  const consumerSha256 = typeof raw?.consumerSha256 === 'string' ? raw.consumerSha256 : null
  const apiV1Version = typeof raw?.apiV1Version === 'string' ? raw.apiV1Version : null
  if (consumerSha256 !== expectedConsumerSha256) {
    return { ok: false, reason: 'consumer-sha-mismatch', consumerSha256, apiV1Version }
  }
  if (!apiV1Version || apiV1Version !== expectedApiV1Version) {
    return { ok: false, reason: 'api-v1-version-mismatch', consumerSha256, apiV1Version }
  }
  if (raw?.ok !== true || !isValidComp01ConsumerOutput(raw?.consumerOutput)) {
    return { ok: false, reason: 'invalid-consumer-output', consumerSha256, apiV1Version }
  }
  return { ok: true, reason: 'ok', consumerSha256, apiV1Version }
}
