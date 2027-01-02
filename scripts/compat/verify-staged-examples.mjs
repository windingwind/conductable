/**
 * Runtime runnability probe for staged COMP-01 example tarballs (`R07` / `ADR-0009`).
 *
 * Extracts the candidate/baseline `@conductable/api-v1` tarball together with all three example
 * tarballs (`@conductable/example-provider`, `@conductable/example-policy`,
 * `@conductable/example-custom-client`) into an isolated temporary directory and exercises each
 * example's public exports to reject non-runnable W0 scaffolds before any descriptor is promoted.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractTarballToNodeModules, sha256Hex } from './build-rc-fixture.mjs'
import { REQUIRED_COMP01_EXAMPLE_PACKAGES } from './pack-rc-baseline.mjs'

/**
 * Resolves the ESM entry file for an extracted package directory.
 * @param {string} pkgDir
 */
function resolveExtractedEntry(pkgDir) {
  const pkgJson = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const dotExport = pkgJson.exports?.['.']
  const rel =
    typeof dotExport === 'string'
      ? dotExport
      : typeof dotExport === 'object' && dotExport !== null && typeof dotExport['default'] === 'string'
        ? String(dotExport['default'])
        : (pkgJson.main ?? './lib/index.js')
  return join(pkgDir, rel)
}

/**
 * Verifies that all three staged example tarballs are genuinely runnable against the packed
 * `@conductable/api-v1` tarball (rejecting M2 W0 scaffolds before any descriptor is promoted).
 *
 * @param {{
 *   apiTarballPath: string,
 *   examples: ReadonlyArray<{ packageName: string, tarballPath: string, tarballSha256: string }>,
 * }} opts
 */
export async function verifyStagedExamplesRunnable(opts) {
  const byName = new Map(opts.examples.map((ex) => [ex.packageName, ex]))
  const missing = REQUIRED_COMP01_EXAMPLE_PACKAGES.filter((pkg) => !byName.has(pkg))
  if (missing.length > 0) {
    throw new Error(`Missing required runnable example tarballs: ${missing.join(', ')}`)
  }

  const probeDir = mkdtempSync(join(tmpdir(), 'conductable-repin-runnable-'))
  try {
    writeFileSync(
      join(probeDir, 'package.json'),
      `${JSON.stringify({ name: 'repin-runnable-probe', private: true, type: 'module' }, null, 2)}\n`,
      'utf8',
    )
    extractTarballToNodeModules(opts.apiTarballPath, probeDir, '@conductable/api-v1')

    const extracted = new Map()
    for (const pkgName of REQUIRED_COMP01_EXAMPLE_PACKAGES) {
      const ex = byName.get(pkgName)
      const actualSha = sha256Hex(readFileSync(ex.tarballPath))
      if (actualSha !== ex.tarballSha256) {
        throw new Error(
          `Example tarball SHA-256 mismatch for ${pkgName}: expected ${ex.tarballSha256}, got ${actualSha}`,
        )
      }
      extracted.set(pkgName, extractTarballToNodeModules(ex.tarballPath, probeDir, pkgName))
    }

    const bust = `?repin=${Date.now()}-${Math.random().toString(36).slice(2)}`
    const providerMod = await import(
      `${pathToFileURL(resolveExtractedEntry(extracted.get('@conductable/example-provider'))).href}${bust}`
    )
    if (
      typeof providerMod.apply !== 'function' ||
      typeof providerMod.name !== 'string' ||
      !Array.isArray(providerMod.inject) ||
      providerMod.inject.length === 0 ||
      typeof providerMod.ExampleRuntimeProvider !== 'function'
    ) {
      throw new Error(
        'Staged @conductable/example-provider is not a runnable provider plugin (missing apply/name/inject/ExampleRuntimeProvider)',
      )
    }
    const provider = new providerMod.ExampleRuntimeProvider()
    const desc = provider.describe()
    if (!desc?.id || !Array.isArray(desc.supportedCapabilities) || desc.supportedCapabilities.length === 0) {
      throw new Error('Staged @conductable/example-provider describe() returned invalid descriptor')
    }
    provider.dispose()

    const policyMod = await import(
      `${pathToFileURL(resolveExtractedEntry(extracted.get('@conductable/example-policy'))).href}${bust}`
    )
    if (
      typeof policyMod.apply !== 'function' ||
      typeof policyMod.name !== 'string' ||
      !Array.isArray(policyMod.inject) ||
      policyMod.inject.length === 0 ||
      typeof policyMod.createExampleAuthorityPolicy !== 'function'
    ) {
      throw new Error(
        'Staged @conductable/example-policy is not a runnable policy plugin (missing apply/name/inject/createExampleAuthorityPolicy)',
      )
    }
    const policy = policyMod.createExampleAuthorityPolicy({ deniedScopes: ['scope:repin-deny'] })
    const denyDecision = policy.evaluate({
      action: 'session.send',
      scopeId: 'scope:repin-deny',
      isManagerOfTarget: false,
      at: '2027-01-01T00:00:00.000Z',
    })
    const deferDecision = policy.evaluate({
      action: 'session.send',
      scopeId: 'scope:repin-open',
      isManagerOfTarget: false,
      at: '2027-01-01T00:00:00.000Z',
    })
    if (denyDecision?.effect !== 'deny' || deferDecision !== undefined) {
      throw new Error('Staged @conductable/example-policy failed monotonic deny/defer verification')
    }

    const clientMod = await import(
      `${pathToFileURL(resolveExtractedEntry(extracted.get('@conductable/example-custom-client'))).href}${bust}`
    )
    if (typeof clientMod.ExampleCustomClient !== 'function') {
      throw new Error(
        'Staged @conductable/example-custom-client is not a runnable custom client (missing ExampleCustomClient)',
      )
    }
    const client = new clientMod.ExampleCustomClient({
      authToken: 'tok-probe',
      transport: {
        async handshake() {
          return {
            ok: true,
            value: { apiVersion: '1.0.0', supportedRange: '^1.0.0', principalId: 'human:probe', mode: 'organization' },
          }
        },
        async query() {
          return { ok: true, value: {} }
        },
        async command() {
          return { ok: true, value: { status: 'approved' } }
        },
      },
    })
    const conn = await client.connect()
    if (!conn.ok) {
      throw new Error(`Staged @conductable/example-custom-client connect() failed: ${conn.error?.code}`)
    }
    const spoofed = await client.submitCommand('/decisions/d1/resolve', { action: 'approve', actorId: 'human:spoof' })
    if (spoofed.ok || spoofed.error?.code !== 'INVALID') {
      throw new Error('Staged @conductable/example-custom-client did not reject spoofed actorId')
    }
    client.disconnect()
  } finally {
    rmSync(probeDir, { recursive: true, force: true })
  }
}
