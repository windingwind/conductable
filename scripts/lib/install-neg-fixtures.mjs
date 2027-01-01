/**
 * ADR-0014 §2 (`INSTALL-01`) two-axis negative version-negotiation fixtures and verifiers:
 * 1. Host support matrix (`engines.dsh` and `@deepseek-ai/cordis` peer range) comparator with
 *    SemVer prerelease eligibility and build-metadata parity with `tests/compat/host-compat.ts`.
 * 2. Host `dsh plugin add` refusal probe separating add failure cause from cleanup errors.
 * 3. Installable negative tarball fixture whose Cordis `apply(ctx)` attempts runtime
 *    `ProviderRegistrationV1.apiRange` (`^2.0.0`) registration on the profile's running
 *    `conductableSessionV1` registry, observing `UNSUPPORTED` while `dsh:local` stays active.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertPathContainedIn, readIsolatedFile } from './install-gate.mjs'

/** Package name for the incompatible `engines.dsh` negative fixture. */
export const NEG_HOST_PKG_NAME = '@conductable/install-neg-host'

/** Package name for the installable incompatible runtime `apiRange` negative fixture. */
export const NEG_APIRANGE_PKG_NAME = '@conductable/install-neg-apirange'

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

const DSH_INCOMPAT_JSON_RE = /Plugin\s+(@?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?@[0-9A-Za-z._+-]+)\s+is\s+incompatible\s+with\s+dsh\s+([0-9A-Za-z._+-]+):\s+requirements\s+(\{[^}]+\})/i
const DSH_INCOMPAT_PAREN_RE = /(@?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)?@[0-9A-Za-z._+-]+)\s+(?:is\s+)?(?:not\s+compatible|incompatible)\s+with\s+DSH\s+([0-9A-Za-z._+-]+)\s*\((?:requires\s+)?engines\.dsh\s+([^)]+)\)/i

function parseDshIncompatLine(line) {
  if (/^\s*(?:WARN|INFO)\b/i.test(line)) return null
  const jsonMatch = DSH_INCOMPAT_JSON_RE.exec(line)
  if (jsonMatch) {
    try {
      const reqs = JSON.parse(jsonMatch[3])
      if (typeof reqs?.['engines.dsh'] === 'string') {
        return { spec: jsonMatch[1], dsh: jsonMatch[2], range: reqs['engines.dsh'].trim() }
      }
    } catch { return null }
    return null
  }
  const parenMatch = DSH_INCOMPAT_PAREN_RE.exec(line)
  if (!parenMatch) return null
  return { spec: parenMatch[1], dsh: parenMatch[2], range: parenMatch[3].trim() }
}

/**
 * Returns true only when `output` contains an explicit non-`INFO`/non-`WARN` DSH incompatibility
 * diagnostic line whose parsed fixture spec, running DSH version, and `engines.dsh` range each
 * match the expected values by exact equality (rejecting prefix/suffix version mismatches,
 * metadata lines, Node/pnpm engine errors, and mixed `ERR_PNPM_FETCH_*` failures).
 * @param {string} output
 * @param {{ pkgName?: string, pkgVersion?: string, requiredRange?: string, dshVersion?: string }} [expected]
 */
export function isDshHostEngineRefusal(output, expected = {}) {
  const text = String(output ?? '')
  if (!text || /\bERR_PNPM_FETCH_\d+/i.test(text)) return false
  const pkgName = expected.pkgName ?? NEG_HOST_PKG_NAME
  const pkgVersion = expected.pkgVersion ?? '0.0.0'
  const requiredRange = (expected.requiredRange ?? '>=0.5.0').trim()
  const dshVersion = expected.dshVersion
  const pkgSpec = `${pkgName}@${pkgVersion}`
  return text.split(/\r?\n/).some((line) => {
    const parsed = parseDshIncompatLine(line)
    if (!parsed) return false
    return (
      parsed.spec === pkgSpec &&
      (!dshVersion || parsed.dsh === dshVersion) &&
      parsed.range === requiredRange
    )
  })
}

function parseSemver(raw) {
  const m = SEMVER_RE.exec(String(raw ?? '').trim())
  if (!m) return null
  const prerelease = m[4] ? m[4].split('.') : []
  if (prerelease.some((id) => /^0\d+$/.test(id))) return null
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease }
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i += 1) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    const aNum = /^\d+$/.test(ai)
    const bNum = /^\d+$/.test(bi)
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi)
      if (diff !== 0) return diff
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1
    }
  }
  return 0
}

function parseComparator(token) {
  const trimmed = token.trim()
  if (trimmed.startsWith('~')) {
    const base = parseSemver(trimmed.slice(1))
    if (!base) return null
    const upper = { major: base.major, minor: base.minor + 1, patch: 0, prerelease: ['0'] }
    return { base, test: (ver) => compareSemver(ver, base) >= 0 && compareSemver(ver, upper) < 0 }
  }
  if (trimmed.startsWith('^')) {
    const base = parseSemver(trimmed.slice(1))
    if (!base) return null
    const upper = base.major > 0
      ? { major: base.major + 1, minor: 0, patch: 0, prerelease: ['0'] }
      : base.minor > 0
        ? { major: 0, minor: base.minor + 1, patch: 0, prerelease: ['0'] }
        : { major: 0, minor: 0, patch: base.patch + 1, prerelease: ['0'] }
    return { base, test: (ver) => compareSemver(ver, base) >= 0 && compareSemver(ver, upper) < 0 }
  }
  const ops = [
    ['>=', (c) => c >= 0],
    ['<=', (c) => c <= 0],
    ['>', (c) => c > 0],
    ['<', (c) => c < 0],
    ['=', (c) => c === 0],
  ]
  for (const [prefix, check] of ops) {
    if (trimmed.startsWith(prefix)) {
      const base = parseSemver(trimmed.slice(prefix.length))
      return base ? { base, test: (ver) => check(compareSemver(ver, base)) } : null
    }
  }
  const exact = parseSemver(trimmed)
  return exact ? { base: exact, test: (ver) => compareSemver(ver, exact) === 0 } : null
}

/**
 * Checks whether `version` satisfies all whitespace-separated comparators in `range`, enforcing
 * SemVer prerelease eligibility and build-metadata parity with `tests/compat/host-compat.ts`.
 * @param {string} version
 * @param {string} range
 */
export function satisfiesSemverRange(version, range) {
  const ver = parseSemver(version)
  if (!ver) return false
  const parts = String(range ?? '').trim().split(/\s+/).filter(Boolean)
  if (parts.length === 0) return false
  const comparators = []
  for (const part of parts) {
    const parsed = parseComparator(part)
    if (!parsed) return false
    comparators.push(parsed)
  }
  if (!comparators.every((c) => c.test(ver))) return false
  if (ver.prerelease.length > 0) {
    const allowedTuple = comparators.some(
      (c) =>
        c.base.prerelease.length > 0 &&
        c.base.major === ver.major &&
        c.base.minor === ver.minor &&
        c.base.patch === ver.patch,
    )
    if (!allowedTuple) return false
  }
  return true
}

/**
 * Preflight comparator checking `pkgJson.engines.dsh` against `hostDshVersion` and (when supplied)
 * `pkgJson.peerDependencies['@deepseek-ai/cordis']` against `cordisVersion`.
 * @param {{ engines?: { dsh?: string }, peerDependencies?: Record<string, string> }} pkgJson
 * @param {string} hostDshVersion
 * @param {string} [cordisVersion]
 */
export function checkPackageHostEngine(pkgJson, hostDshVersion, cordisVersion) {
  const requiredRange = typeof pkgJson?.engines?.dsh === 'string' ? pkgJson.engines.dsh.trim() : ''
  if (!requiredRange || !satisfiesSemverRange(hostDshVersion, requiredRange)) {
    return {
      ok: false,
      error: { code: 'UNSUPPORTED', component: 'dsh', requiredRange, actualVersion: String(hostDshVersion ?? '') },
    }
  }
  const cordisRange = pkgJson?.peerDependencies?.['@deepseek-ai/cordis']
  if (cordisVersion !== undefined && typeof cordisRange === 'string') {
    if (!satisfiesSemverRange(cordisVersion, cordisRange)) {
      return {
        ok: false,
        error: { code: 'UNSUPPORTED', component: '@deepseek-ai/cordis', requiredRange: cordisRange, actualVersion: String(cordisVersion) },
      }
    }
  }
  return { ok: true }
}

/**
 * Probes whether the host's `dsh plugin add` specifically refuses an incompatible `engines.dsh`
 * package. Keeps add failure classification separate from cleanup (`remove`) so a failed remove,
 * a Node/pnpm engine error, or a mixed warning/fetch error can never masquerade as a DSH refusal.
 * @param {{
 *   addNegHost: () => Promise<{ ok: boolean, output?: string }>,
 *   removeNegHost: () => Promise<void>,
 *   expected?: { pkgName?: string, pkgVersion?: string, requiredRange?: string, dshVersion?: string },
 * }} deps
 */
export async function probeIncompatibleHostInstall({ addNegHost, removeNegHost, expected }) {
  const addRes = await addNegHost()
  if (!addRes.ok) {
    const matchedEngine = isDshHostEngineRefusal(addRes.output ?? '', expected)
    return {
      refusedByHost: matchedEngine,
      reason: matchedEngine ? 'engine-incompatible' : 'unrelated-add-error',
      cleanupOk: true,
    }
  }
  let cleanupOk = true
  try {
    await removeNegHost()
  } catch {
    cleanupOk = false
  }
  return {
    refusedByHost: false,
    reason: 'accepted-by-host',
    cleanupOk,
  }
}

function packSyntheticFixture(destTarball, scratchDir, files) {
  const stageDir = mkdtempSync(join(scratchDir, 'neg-fixture-'))
  const pkgRoot = join(stageDir, 'package')
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const full = join(pkgRoot, relPath)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, content, 'utf8')
    }
    execFileSync('tar', ['-czf', destTarball, '-C', stageDir, 'package'])
    const sha256 = createHash('sha256').update(readFileSync(destTarball)).digest('hex')
    return { tarballPath: destTarball, filename: basename(destTarball), sha256 }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

/**
 * Packs a negative fixture tarball (`@conductable/install-neg-host@0.0.0`) declaring an
 * incompatible `engines.dsh: ">=0.5.0"` range against pinned DSH `0.4.1-alpha.1`.
 * @param {string} destTarball
 * @param {string} scratchDir
 */
export function createIncompatibleHostTarball(destTarball, scratchDir) {
  const pkgJson = {
    name: NEG_HOST_PKG_NAME,
    version: '0.0.0',
    private: true,
    type: 'module',
    main: 'lib/index.js',
    engines: { dsh: '>=0.5.0' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const packed = packSyntheticFixture(destTarball, scratchDir, {
    'package.json': `${JSON.stringify(pkgJson, null, 2)}\n`,
    'cordis.patch.yml': `- insert:\n    - id: conductable-install-neg-host\n      name: '${NEG_HOST_PKG_NAME}'\n`,
    'lib/index.js': 'export const name = "conductable-install-neg-host";\nexport function apply() {}\n',
  })
  return { pkgJson, ...packed }
}

/**
 * Packs an **installable** negative fixture tarball (`@conductable/install-neg-apirange@0.0.0`)
 * with valid `engines.dsh` (`>=0.4.1-alpha.1 <0.5.0`) whose Cordis `apply(ctx)` attempts to
 * register `apiRange: "^2.0.0"` on the running host's `conductableSessionV1` registry, resolves
 * the live host's `@deepseek-ai/cordis` version, and writes the probe report to
 * `process.env.CONDUCTABLE_NEG_APIRANGE_OUT`.
 * @param {string} destTarball
 * @param {string} scratchDir
 */
export function createIncompatibleApiRangeTarball(destTarball, scratchDir) {
  const pkgJson = {
    name: NEG_APIRANGE_PKG_NAME,
    version: '0.0.0',
    private: true,
    type: 'module',
    main: 'lib/index.js',
    engines: { dsh: '>=0.4.1-alpha.1 <0.5.0' },
    peerDependencies: { '@deepseek-ai/cordis': '~4.3.1-alpha.1' },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const entrySource = [
    'import { writeFileSync } from "node:fs";',
    'import { createRequire } from "node:module";',
    'export const name = "conductable-install-neg-apirange";',
    'export const inject = ["conductableSessionV1"];',
    'function resolveHostCordisVersion() {',
    '  for (const base of [import.meta.url, process.argv[1]]) {',
    '    if (!base) continue;',
    '    try {',
    '      const req = createRequire(base);',
    '      const pkg = req("@deepseek-ai/cordis/package.json");',
    '      if (typeof pkg?.version === "string") return pkg.version;',
    '    } catch { /* try next resolution base */ }',
    '  }',
    '  return null;',
    '}',
    'function makeStubImpl(id) {',
    '  return {',
    '    describe: () => ({ id, kind: "fixture" }),',
    '    discover: async () => ({ items: [] }),',
    '    snapshot: async () => null,',
    '    capabilities: () => ["session.create"],',
    '    create: async () => { throw new Error("unreachable"); },',
    '    execute: async () => { throw new Error("unreachable"); },',
    '    subscribe: () => () => {},',
    '  };',
    '}',
    'export function createIncompatibleRegistration() {',
    '  return { id: "neg-apirange:local", apiRange: "^2.0.0", capabilities: ["session.create"], implementation: makeStubImpl("neg-apirange:local") };',
    '}',
    'export function apply(ctx) {',
    '  const session = ctx.conductableSessionV1;',
    '  let errorCode = null;',
    '  try {',
    '    session.register("provider", createIncompatibleRegistration());',
    '  } catch (err) {',
    '    errorCode = typeof err?.code === "string" ? err.code : "UNKNOWN";',
    '  }',
    '  const disposeHealthy = session.register("provider", { id: "healthy-v1:local", apiRange: "^1.0.0", capabilities: ["session.create"], implementation: makeStubImpl("healthy-v1:local") });',
    '  if (typeof ctx.effect === "function") ctx.effect(() => () => disposeHealthy());',
    '  const probe = (async () => {',
    '    const view = session.openView({',
    '      namespace: "install-neg-probe",',
    '      principalId: "owner:local",',
    '      check: () => ({ ok: true, value: undefined }),',
    '      authorize: async () => ({ ok: true, value: undefined }),',
    '      onInvalidated: () => () => {},',
    '    });',
    '    const healthyCaps = await view.query("capabilities", { providerInstanceId: "healthy-v1:local" });',
    '    const negCaps = await view.query("capabilities", { providerInstanceId: "neg-apirange:local" });',
    '    const dshCaps = await view.query("capabilities", { providerInstanceId: "dsh:local" });',
    '    const report = {',
    '      activatedInHost: true,',
    '      errorCode,',
    '      healthyProviderRegistered: healthyCaps.ok === true,',
    '      negProviderAbsent: negCaps.ok === false,',
    '      dshProviderActive: dshCaps.ok === true,',
    '      cordisVersion: resolveHostCordisVersion(),',
    '    };',
    '    const outPath = process.env.CONDUCTABLE_NEG_APIRANGE_OUT;',
    '    if (outPath) writeFileSync(outPath, `${JSON.stringify(report)}\\n`, "utf8");',
    '    return report;',
    '  })();',
    '  return probe;',
    '}',
    '',
  ].join('\n')
  const packed = packSyntheticFixture(destTarball, scratchDir, {
    'package.json': `${JSON.stringify(pkgJson, null, 2)}\n`,
    'cordis.patch.yml': `- insert:\n    - id: conductable-install-neg-apirange\n      name: '${NEG_APIRANGE_PKG_NAME}'\n`,
    'lib/index.js': entrySource,
  })
  return { pkgJson, ...packed }
}

/**
 * Activates the installed `@conductable/install-neg-apirange` plugin's real `apply(ctx)` against
 * a standalone `@conductable/session` registry (unit-level check, without a real DSH provider).
 * @param {{ profileDir: string, workDir: string, sessionModulePath?: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export async function verifyPluginApplyApiRangeRefusal({ profileDir, workDir, sessionModulePath }, deps = {}) {
  const negEntry = join(profileDir, 'node_modules', '@conductable', 'install-neg-apirange', 'lib', 'index.js')
  assertPathContainedIn(negEntry, workDir, 'neg-apirange entry', deps)

  const sessionEntry = sessionModulePath
    ?? join(profileDir, 'node_modules', '@conductable', 'session', 'lib', 'index.js')
  if (!sessionModulePath) assertPathContainedIn(sessionEntry, workDir, 'session entry', deps)

  const [negMod, sessionMod] = await Promise.all([
    import(`${pathToFileURL(negEntry).href}?t=${Date.now()}`),
    import(pathToFileURL(sessionEntry).href),
  ])

  const registry = sessionMod.createSessionRegistry({ repository: new sessionMod.InMemorySessionRepository() })
  const disposers = []
  try {
    const raw = await negMod.apply({
      conductableSessionV1: registry,
      effect: (fn) => { disposers.push(fn()) },
    })
    const activatedInHost = raw?.activatedInHost === true
    const errorCode = typeof raw?.errorCode === 'string' ? raw.errorCode : null
    const healthyProviderRegistered = raw?.healthyProviderRegistered === true
    const negProviderAbsent = raw?.negProviderAbsent === true
    const dshProviderActive = raw?.dshProviderActive === true
    return {
      activatedInHost,
      errorCode,
      healthyProviderRegistered,
      negProviderAbsent,
      dshProviderActive,
      ok: activatedInHost && errorCode === 'UNSUPPORTED' && healthyProviderRegistered && negProviderAbsent,
    }
  } finally {
    for (const d of disposers) d()
    registry.dispose()
  }
}

/**
 * Reads and validates the runtime probe report written by `@conductable/install-neg-apirange`
 * inside the running packaged Desktop host. Explicitly picks allowlisted fields and computes `ok`
 * last, requiring `dshProviderActive === true` so an inactive real provider or spoofed `ok: true`
 * can never pass.
 * @param {string} reportPath
 * @param {string} workDir
 * @param {{ homeDir?: string }} [deps]
 */
export function readHostApiRangeProbeReport(reportPath, workDir, deps = {}) {
  const raw = JSON.parse(readIsolatedFile(reportPath, workDir, 'neg-apirange-probe.json', deps))
  const activatedInHost = raw?.activatedInHost === true
  const errorCode = typeof raw?.errorCode === 'string' ? raw.errorCode : null
  const healthyProviderRegistered = raw?.healthyProviderRegistered === true
  const negProviderAbsent = raw?.negProviderAbsent === true
  const dshProviderActive = raw?.dshProviderActive === true
  const cordisVersion = typeof raw?.cordisVersion === 'string' ? raw.cordisVersion : null
  const ok =
    activatedInHost &&
    errorCode === 'UNSUPPORTED' &&
    healthyProviderRegistered &&
    negProviderAbsent &&
    dshProviderActive
  return {
    activatedInHost,
    errorCode,
    healthyProviderRegistered,
    negProviderAbsent,
    dshProviderActive,
    cordisVersion,
    ok,
  }
}
