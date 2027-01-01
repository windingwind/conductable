/**
 * R08 Compatibility Gate — `@conductable/api-v1` Public Consumer & Browser Compatibility.
 *
 * Verifies:
 * 1. An external TypeScript consumer compiles cleanly (`tsc`) against the built `@conductable/api-v1`
 *    declarations using ONLY declared public entry points (root + all subpaths) and runs cleanly.
 * 2. Deep imports into unexported internal files are rejected by both TypeScript and Node ESM.
 * 3. Every public entry point loads and executes in a browser-like environment with all Node
 *    built-in modules blocked and Node-only globals removed.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = resolve(import.meta.dirname, '../..')
const API_PKG_DIR = join(ROOT, 'packages/api-v1')
const TSC_BIN = join(ROOT, 'node_modules/.bin/tsc')
const TMP_BASE = join(ROOT, 'artifacts/tmp')

const createdDirs: string[] = []
afterEach(() => {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function publicExportEntries(): Record<string, string> {
  const pkg = JSON.parse(readFileSync(join(API_PKG_DIR, 'package.json'), 'utf8')) as {
    exports: Record<string, unknown>
  }
  const entries: Record<string, string> = {}
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (typeof target !== 'object' || target === null) continue
    const rel = String((target as Record<string, unknown>)['default'])
    const abs = join(API_PKG_DIR, rel)
    if (!existsSync(abs)) {
      throw new Error(`Missing built output for @conductable/api-v1 export '${key}' (${abs}); run pnpm build first`)
    }
    entries[key] = pathToFileURL(abs).href
  }
  return entries
}

function makeTempConsumerDir(prefix: string): string {
  mkdirSync(TMP_BASE, { recursive: true })
  const dir = mkdtempSync(join(TMP_BASE, prefix))
  createdDirs.push(dir)
  mkdirSync(join(dir, 'node_modules/@conductable'), { recursive: true })
  symlinkSync(API_PKG_DIR, join(dir, 'node_modules/@conductable/api-v1'), 'dir')
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'compat-consumer-fixture', private: true, type: 'module' }, null, 2),
  )
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          lib: ['ES2023', 'DOM'],
          types: [],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          noUncheckedIndexedAccess: true,
          exactOptionalPropertyTypes: true,
          verbatimModuleSyntax: true,
          skipLibCheck: false,
          rootDir: './src',
          outDir: './dist',
        },
        include: ['src/**/*.ts'],
      },
      null,
      2,
    ),
  )
  return dir
}

describe('R08 api-v1 public consumer compatibility', () => {
  it('compiles and runs an external consumer using only declared public entry points', async () => {
    const dir = makeTempConsumerDir('compat-consumer-')
    mkdirSync(join(dir, 'src'), { recursive: true })

    writeFileSync(
      join(dir, 'src/consumer.ts'),
      [
        `import {`,
        `  CONDUCTABLE_API_MAJOR,`,
        `  ACCESS_SERVICE_KEY,`,
        `  asRequestId,`,
        `  conductableError,`,
        `  isConductableErrorV1,`,
        `  ok,`,
        `  fail,`,
        `  payloadDigest,`,
        `  satisfiesApiRange,`,
        `  type BoundClientV1,`,
        `} from '@conductable/api-v1'`,
        `import { asCursor, asRevision } from '@conductable/api-v1/common'`,
        `import { ACCESS_API_VERSION, type AccessServiceV1 } from '@conductable/api-v1/access'`,
        `import {`,
        `  SESSION_SERVICE_KEY,`,
        `  asNativeSessionId,`,
        `  asProviderInstanceId,`,
        `  toSessionId,`,
        `  type RuntimeProviderV1,`,
        `  type SessionRegistryV1,`,
        `} from '@conductable/api-v1/session'`,
        `import { ORGANIZATION_SERVICE_KEY, type OrganizationRegistryV1 } from '@conductable/api-v1/organization'`,
        `import { MESSAGING_SERVICE_KEY, type MessagingRegistryV1 } from '@conductable/api-v1/messaging'`,
        `import { COORDINATION_SERVICE_KEY } from '@conductable/api-v1/coordination'`,
        ``,
        `// Type-level contract assertions across all public subpaths`,
        `export type CheckedContracts = [`,
        `  BoundClientV1,`,
        `  AccessServiceV1,`,
        `  SessionRegistryV1,`,
        `  RuntimeProviderV1,`,
        `  OrganizationRegistryV1,`,
        `  MessagingRegistryV1,`,
        `]`,
        ``,
        `const digest = await payloadDigest({ b: 2, a: 1 })`,
        `const sessionId = toSessionId(asProviderInstanceId('dsh:local'), asNativeSessionId('native-1'))`,
        `const unsupported = fail(conductableError('UNSUPPORTED', 'host mismatch'))`,
        `const accepted = ok({ requestId: asRequestId('req-1'), cursor: asCursor('c-1'), revision: asRevision(1) })`,
        `console.log(JSON.stringify({`,
        `  major: CONDUCTABLE_API_MAJOR,`,
        `  accessApiVersion: ACCESS_API_VERSION,`,
        `  keys: [ACCESS_SERVICE_KEY, SESSION_SERVICE_KEY, ORGANIZATION_SERVICE_KEY, MESSAGING_SERVICE_KEY, COORDINATION_SERVICE_KEY],`,
        `  rangeOk: satisfiesApiRange('1.2.0', '^1.0.0'),`,
        `  rangeDenied: satisfiesApiRange('2.0.0', '^1.0.0'),`,
        `  digest,`,
        `  sessionId,`,
        `  acceptedOk: accepted.ok,`,
        `  unsupportedErrorValid: !unsupported.ok && isConductableErrorV1(unsupported.error),`,
        `}))`,
      ].join('\n'),
    )

    const tscRes = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json')], { encoding: 'utf8' })
    expect(tscRes.status, `tsc stdout:\n${tscRes.stdout}\ntsc stderr:\n${tscRes.stderr}`).toBe(0)

    const stdout = execFileSync(process.execPath, [join(dir, 'dist/consumer.js')], { cwd: dir, encoding: 'utf8' })
    const output = JSON.parse(stdout) as Record<string, unknown>
    expect(output['major']).toBe(1)
    expect(output['accessApiVersion']).toBe('1.0.0')
    expect(output['keys']).toEqual([
      'conductableAccessV1',
      'conductableSessionV1',
      'conductableOrganizationV1',
      'conductableMessagingV1',
      'conductableCoordinationV1',
    ])
    expect(output['rangeOk']).toBe(true)
    expect(output['rangeDenied']).toBe(false)
    expect(output['acceptedOk']).toBe(true)
    expect(output['unsupportedErrorValid']).toBe(true)
    expect(output['digest']).toBe(`sha256:${createHash('sha256').update('{"a":1,"b":2}', 'utf8').digest('hex')}`)
  })

  it('rejects deep imports into unexported internal api-v1 paths in both tsc and Node ESM', () => {
    const dir = makeTempConsumerDir('compat-deep-')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src/deep.ts'), `import { ERROR_CODES } from '@conductable/api-v1/lib/common/errors.js'\nconsole.log(ERROR_CODES)\n`)

    const tscRes = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json'), '--noEmit'], { encoding: 'utf8' })
    expect(tscRes.status).not.toBe(0)
    expect(`${tscRes.stdout}\n${tscRes.stderr}`).toMatch(/TS2307|Cannot find module '@conductable\/api-v1\/lib\/common\/errors\.js'/)

    const nodeRes = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import('@conductable/api-v1/lib/common/errors.js')`],
      { cwd: dir, encoding: 'utf8' },
    )
    expect(nodeRes.status).not.toBe(0)
    expect(nodeRes.stderr).toContain('ERR_PACKAGE_PATH_NOT_EXPORTED')
  })

  it('fails compilation with skipLibCheck=false and types=[] if a declaration references Node-only Buffer', () => {
    const dir = makeTempConsumerDir('compat-node-only-dts-')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'src/leak.d.ts'), 'export type BrowserFixture = Buffer\n')
    writeFileSync(join(dir, 'src/use.ts'), `import type { BrowserFixture } from './leak.js'\nexport type T = BrowserFixture\n`)

    const tscRes = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json'), '--noEmit'], { encoding: 'utf8' })
    expect(tscRes.status).not.toBe(0)
    expect(`${tscRes.stdout}\n${tscRes.stderr}`).toMatch(/TS2580|TS2591|Cannot find name 'Buffer'/)
  })

  it('loads and exercises every public api-v1 entry point in a browser-like environment (no Node built-ins or globals)', () => {
    const entries = publicExportEntries()
    expect(Object.keys(entries).toSorted()).toEqual([
      '.',
      './access',
      './common',
      './coordination',
      './messaging',
      './organization',
      './session',
    ])

    const blockBuiltinsHook = `
import { isBuiltin } from 'node:module'
export async function resolve(specifier, context, next) {
  if (isBuiltin(specifier)) throw new Error('browser consumer imported built-in ' + specifier)
  return next(specifier, context)
}`

    const consumerScript = `
import { register } from 'node:module'
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(blockBuiltinsHook)}))
const entries = JSON.parse(process.argv[1])
const out = process.stdout
const hidden = ['Buffer', 'process', 'global', 'setImmediate', 'clearImmediate']
const saved = Object.fromEntries(hidden.map(k => [k, globalThis[k]]))
for (const k of hidden) delete globalThis[k]
const result = { loaded: [], hiddenStillVisible: hidden.filter(k => k in globalThis) }
try {
  const mods = {}
  for (const [name, url] of Object.entries(entries)) {
    mods[name] = await import(url)
    result.loaded.push(name)
  }
  const root = mods['.']
  const session = mods['./session']
  result.rangeOk = root.satisfiesApiRange('1.0.0', '^1.0.0')
  result.sessionId = session.toSessionId(session.asProviderInstanceId('dsh:br'), session.asNativeSessionId('caf\\u00e9'))
  result.digest = await root.payloadDigest({ z: 1, a: 'ok' })
  result.coordinationKey = mods['./coordination'].COORDINATION_SERVICE_KEY
} catch (err) {
  result.error = String(err && err.message)
} finally {
  Object.assign(globalThis, saved)
}
out.write(JSON.stringify(result))
`

    const stdout = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', consumerScript, JSON.stringify(entries)],
      { encoding: 'utf8' },
    )
    const result = JSON.parse(stdout) as Record<string, unknown>
    expect(result['error']).toBeUndefined()
    expect(result['hiddenStillVisible']).toEqual([])
    expect((result['loaded'] as string[]).toSorted()).toEqual(Object.keys(entries).toSorted())
    expect(result['rangeOk']).toBe(true)
    expect(result['coordinationKey']).toBe('conductableCoordinationV1')
    expect(result['digest']).toBe(`sha256:${createHash('sha256').update('{"a":"ok","z":1}', 'utf8').digest('hex')}`)
  })
})
