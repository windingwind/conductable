/**
 * ADR-0014 §2 (`INSTALL-01`) two-axis negative version-negotiation fixtures and verifiers:
 * 1. Host support matrix (`engines.dsh`) check against the packaged DSH Desktop version.
 * 2. Installable negative tarball fixture whose runtime `ProviderRegistrationV1.apiRange` (`^2.0.0`)
 *    is refused by the installed `@conductable/session` registry with structured `UNSUPPORTED`.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertPathContainedIn } from './install-gate.mjs'

/** Package name for the incompatible `engines.dsh` negative fixture. */
export const NEG_HOST_PKG_NAME = '@conductable/install-neg-host'

/** Package name for the installable incompatible runtime `apiRange` negative fixture. */
export const NEG_APIRANGE_PKG_NAME = '@conductable/install-neg-apirange'

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const COMPARATOR_RE = /^(>=|<=|>|<|=)?(.+)$/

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

function satisfiesComparator(ver, token) {
  const m = COMPARATOR_RE.exec(token.trim())
  if (!m) return false
  const op = m[1] ?? '='
  const target = parseSemver(m[2])
  if (!target) return false
  const cmp = compareSemver(ver, target)
  if (op === '>=') return cmp >= 0
  if (op === '<=') return cmp <= 0
  if (op === '>') return cmp > 0
  if (op === '<') return cmp < 0
  return cmp === 0
}

/**
 * Checks whether a package's declared `engines.dsh` range accepts `hostDshVersion`.
 * Returns `{ ok: true }` or `{ ok: false, error: { code: 'UNSUPPORTED', component: 'dsh', ... } }`.
 * @param {{ engines?: { dsh?: string } }} pkgJson
 * @param {string} hostDshVersion
 */
export function checkPackageHostEngine(pkgJson, hostDshVersion) {
  const requiredRange = typeof pkgJson?.engines?.dsh === 'string' ? pkgJson.engines.dsh.trim() : ''
  const parsedHost = parseSemver(hostDshVersion)
  if (!requiredRange || !parsedHost) {
    return {
      ok: false,
      error: { code: 'UNSUPPORTED', component: 'dsh', requiredRange, actualVersion: String(hostDshVersion ?? '') },
    }
  }
  const tokens = requiredRange.split(/\s+/).filter(Boolean)
  const compatible = tokens.length > 0 && tokens.every((tok) => satisfiesComparator(parsedHost, tok))
  if (compatible) return { ok: true }
  return {
    ok: false,
    error: { code: 'UNSUPPORTED', component: 'dsh', requiredRange, actualVersion: hostDshVersion },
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
 * with valid `engines.dsh` (`>=0.4.1-alpha.1 <0.5.0`) whose runtime `ProviderRegistrationV1.apiRange`
 * targets `^2.0.0` so package install succeeds while `@conductable/session` refuses registration.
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
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  const entrySource = [
    'export const name = "conductable-install-neg-apirange";',
    'export function createIncompatibleRegistration() {',
    '  return {',
    '    id: "neg-apirange:local",',
    '    apiRange: "^2.0.0",',
    '    capabilities: ["session.create"],',
    '    implementation: {',
    '      describe: () => ({ id: "neg-apirange:local", kind: "fixture" }),',
    '      discover: async () => ({ items: [] }),',
    '      snapshot: async () => null,',
    '      capabilities: () => ["session.create"],',
    '      create: async () => { throw new Error("unreachable"); },',
    '      execute: async () => { throw new Error("unreachable"); },',
    '      subscribe: () => () => {},',
    '    },',
    '  };',
    '}',
    'export function apply() {}',
    '',
  ].join('\n')
  const packed = packSyntheticFixture(destTarball, scratchDir, {
    'package.json': `${JSON.stringify(pkgJson, null, 2)}\n`,
    'cordis.patch.yml': `- insert:\n    - id: conductable-install-neg-apirange\n      name: '${NEG_APIRANGE_PKG_NAME}'\n`,
    'lib/index.js': entrySource,
  })
  return { pkgJson, ...packed }
}

function makeHealthyV1Registration() {
  return {
    id: 'healthy-v1:local',
    apiRange: '^1.0.0',
    capabilities: ['session.create'],
    implementation: {
      describe: () => ({ id: 'healthy-v1:local', kind: 'fixture' }),
      discover: async () => ({ items: [] }),
      snapshot: async () => null,
      capabilities: () => ['session.create'],
      create: async () => { throw new Error('unused') },
      execute: async () => { throw new Error('unused') },
      subscribe: () => () => {},
    },
  }
}

/**
 * Loads the installed `@conductable/install-neg-apirange` fixture (contained inside `workDir`)
 * and `@conductable/session`, registers a healthy v1 provider, then verifies the incompatible
 * `^2.0.0` runtime `ProviderRegistrationV1.apiRange` is refused with `UNSUPPORTED` while the
 * healthy v1 provider remains registered.
 * @param {{ profileDir: string, workDir: string, sessionModulePath?: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export async function verifyRuntimeApiRangeRefusal({ profileDir, workDir, sessionModulePath }, deps = {}) {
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
  const view = registry.openView({
    namespace: 'install-neg',
    principalId: 'owner:local',
    check: () => ({ ok: true, value: undefined }),
    authorize: async () => ({ ok: true, value: undefined }),
    onInvalidated: () => () => {},
  })
  try {
    registry.register('provider', makeHealthyV1Registration())
    let errorCode = null
    try {
      registry.register('provider', negMod.createIncompatibleRegistration())
    } catch (err) {
      errorCode = typeof err?.code === 'string' ? err.code : null
    }
    const healthyCaps = await view.query('capabilities', { providerInstanceId: 'healthy-v1:local' })
    const negCaps = await view.query('capabilities', { providerInstanceId: 'neg-apirange:local' })
    const healthyProviderStillRegistered = healthyCaps.ok === true && negCaps.ok === false
    return {
      ok: errorCode === 'UNSUPPORTED' && healthyProviderStillRegistered,
      errorCode,
      healthyProviderStillRegistered,
    }
  } finally {
    registry.dispose()
  }
}
