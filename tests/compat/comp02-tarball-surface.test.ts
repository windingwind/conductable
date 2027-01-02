/**
 * Supplementary packed-tarball `@conductable/api-v1` browser safety, declaration portability,
 * and deep-import rejection (`COMP-02-SURFACE`; uncounted in R01–R08 PASS totals).
 * File retains `comp02-tarball-surface` path for minimal diff; emits `artifacts/evidence/COMP-02-SURFACE/`.
 *
 * Every sub-criterion runs strictly against a freshly packed `@conductable/api-v1` tarball
 * extracted into clean isolated consumer directories outside the workspace tree (`os.tmpdir()`,
 * so neither `tsc`, `vite`, nor Node can walk up into the repo's `node_modules/`):
 *
 * 1. `COMP-02.browser-bundle`: every public entry point bundles for a browser target via Vite
 *    with zero externals, zero `node:` / Node built-in imports, zero Node-only globals in emitted
 *    bundles, and executes in a Node subprocess with all built-ins blocked and Node globals removed.
 * 2. `COMP-02.dts-portability`: all emitted `.d.ts` declarations compile cleanly in an isolated
 *    consumer under `strict: true`, `skipLibCheck: false`, `types: []`, `lib: ["ES2023", "DOM"]`
 *    for both `moduleResolution: "bundler"` and `moduleResolution: "node16"` (plus a negative
 *    control proving a Node-only `Buffer` declaration is rejected).
 * 3. `COMP-02.deep-import-rejection`: deep imports beyond the package `exports` map fail in
 *    `tsc` (`bundler` and `node16`) and Node ESM runtime (`ERR_PACKAGE_PATH_NOT_EXPORTED`).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { satisfiesSemverRange } from '../../scripts/lib/install-neg-fixtures.mjs'
import ts from 'typescript'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { extractTarballToNodeModules, sha256Hex } from '../../scripts/compat/build-rc-fixture.mjs'
import { emitCompatEvidence } from './compat-evidence.js'

const ROOT = resolve(import.meta.dirname, '../..')
const API_PKG_DIR = join(ROOT, 'packages/api-v1')
const TSC_BIN = join(ROOT, 'node_modules/.bin/tsc')
const VITE_BIN = join(ROOT, 'node_modules/.bin/vite')
const TMP_BASE = join(ROOT, 'artifacts/tmp')

const EXPECTED_PUBLIC_ENTRIES = [
  '.',
  './access',
  './common',
  './coordination',
  './messaging',
  './organization',
  './session',
] as const

const FORBIDDEN_NODE_GLOBALS = new Set([
  'Buffer',
  'process',
  'global',
  '__dirname',
  '__filename',
  'require',
  'setImmediate',
  'clearImmediate',
])

const GLOBAL_OBJECT_NAMES = new Set(['globalThis', 'self', 'window'])

const DEEP_IMPORT_TARGETS = [
  '@conductable/api-v1/lib/common/errors.js',
  '@conductable/api-v1/lib/index.js',
  '@conductable/api-v1/src/index.ts',
] as const

function runPnpm(args: readonly string[], cwd: string): string {
  const execPath = process.env['npm_execpath']
  if (execPath && execPath.includes('pnpm')) {
    return execFileSync(process.execPath, [execPath, ...args], { cwd, encoding: 'utf8' })
  }
  return execFileSync('corepack', ['pnpm', ...args], { cwd, encoding: 'utf8' })
}

function specifierForExportKey(exportKey: string): string {
  return exportKey === '.' ? '@conductable/api-v1' : `@conductable/api-v1/${exportKey.slice(2)}`
}

function slugForExportKey(exportKey: string): string {
  return exportKey === '.' ? 'root' : exportKey.slice(2).replaceAll('/', '-')
}

function isPropertyNameOrDeclarationName(node: ts.Identifier): boolean {
  const parent = node.parent
  if (!parent) return false
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true
  if (ts.isPropertyAssignment(parent) && parent.name === node) return true
  if (ts.isMethodDeclaration(parent) && parent.name === node) return true
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return true
  if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true
  if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true
  if (ts.isBindingElement(parent) && parent.propertyName === node) return true
  if (ts.isImportSpecifier(parent) && parent.propertyName === node) return true
  if (ts.isExportSpecifier(parent) && parent.propertyName === node) return true
  if (ts.isLabeledStatement(parent) && parent.label === node) return true
  if ((ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) && parent.label === node) return true
  return false
}

/**
 * Scans emitted browser bundle JS files using the TypeScript AST for:
 * - any non-relative import/export/dynamic-import specifier (e.g. `node:*`, bare Node built-ins,
 *   or Vite's `__vite-browser-external`), and
 * - any free identifier reference to a Node-only global (`Buffer`, `process`, `global`, etc.).
 */
function scanBundleForNodeLeaks(filePath: string): { builtins: string[]; globals: string[] } {
  const sourceText = readFileSync(filePath, 'utf8')
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS)
  const builtins = new Set<string>()
  const globals = new Set<string>()

  if (sourceText.includes('__vite-browser-external')) {
    builtins.add('__vite-browser-external')
  }

  function recordSpecifier(spec: string): void {
    if (spec.startsWith('node:') || isBuiltin(spec) || spec.includes('__vite-browser-external')) {
      builtins.add(spec)
    } else if (!spec.startsWith('./') && !spec.startsWith('../')) {
      builtins.add(spec)
    }
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      recordSpecifier(node.moduleSpecifier.text)
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      recordSpecifier(node.moduleSpecifier.text)
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      recordSpecifier(node.arguments[0].text)
    } else if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      GLOBAL_OBJECT_NAMES.has(node.expression.text) &&
      FORBIDDEN_NODE_GLOBALS.has(node.name.text)
    ) {
      globals.add(node.name.text)
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      GLOBAL_OBJECT_NAMES.has(node.expression.text) &&
      (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression)) &&
      FORBIDDEN_NODE_GLOBALS.has(node.argumentExpression.text)
    ) {
      globals.add(node.argumentExpression.text)
    } else if (ts.isIdentifier(node) && FORBIDDEN_NODE_GLOBALS.has(node.text)) {
      if (!isPropertyNameOrDeclarationName(node)) {
        globals.add(node.text)
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sf)
  return {
    builtins: [...builtins].toSorted(),
    globals: [...globals].toSorted(),
  }
}

function createCleanTarballConsumer(prefix: string, tarballPath: string, createdDirs: string[]): string {
  // Isolate strictly outside the repository tree so module resolution cannot walk up into the
  // workspace's node_modules/ and silently satisfy undeclared dependencies.
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const relFromRoot = relative(ROOT, dir)
  if (!relFromRoot.startsWith('..')) {
    throw new Error(`Consumer temp dir must live outside workspace root (${ROOT}), got ${dir}`)
  }
  createdDirs.push(dir)
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'comp02-tarball-consumer', private: true, type: 'module' }, null, 2),
  )
  extractTarballToNodeModules(tarballPath, dir, '@conductable/api-v1')
  return dir
}

function writeStrictTsConfig(dir: string, resolution: 'bundler' | 'node16'): void {
  const compilerOptions: Record<string, unknown> = {
    target: 'ES2023',
    lib: ['ES2023', 'DOM'],
    types: [],
    module: resolution === 'bundler' ? 'ESNext' : 'Node16',
    moduleResolution: resolution,
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    verbatimModuleSyntax: true,
    skipLibCheck: false,
    noEmit: true,
  }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ compilerOptions, include: ['src/**/*.ts'] }, null, 2),
  )
}

function writeAllEntriesConsumerTs(dir: string): void {
  mkdirSync(join(dir, 'src'), { recursive: true })
  const consumerSource = readFileSync(join(ROOT, 'fixtures/legacy-plugins/rc-consumer/src/consumer.ts'), 'utf8')
  writeFileSync(join(dir, 'src/consumer.ts'), consumerSource, 'utf8')
}

describe('COMP-02: packed-tarball api-v1 browser safety, declaration portability, and deep-import rejection', () => {
  const createdDirs: string[] = []
  let packWorkDir = ''
  let tarballPath = ''
  let tarballName = ''
  let tarballSha256 = ''
  let publicEntryPoints: string[] = []

  // Dynamically attested fields — all default to false / FAIL and flip only when assertions succeed.
  let browserBundleVerified = false
  let browserRuntimeVerified = false
  let browserBundledEntryPoints: string[] = []
  let browserNodeBuiltinsFound: string[] = []
  let browserNodeGlobalsFound: string[] = []
  let dtsStrictBundlerVerified = false
  let dtsStrictNode16Verified = false
  let dtsNegativeBufferRejected = false
  let tscBundlerDeepRejected = false
  let tscNode16DeepRejected = false
  let nodeEsmDeepRejected = false
  let passedCases = 0
  const expectedCases = 4

  beforeAll(() => {
    mkdirSync(TMP_BASE, { recursive: true })
    packWorkDir = mkdtempSync(join(TMP_BASE, 'compat-comp02-pack-'))
    createdDirs.push(packWorkDir)

    const tarDir = join(packWorkDir, 'tarballs')
    mkdirSync(tarDir, { recursive: true })
    const packOut = runPnpm(['pack', '--pack-destination', tarDir, '--json'], API_PKG_DIR)
    const packInfo = JSON.parse(packOut) as { filename?: string }
    tarballName = String(packInfo.filename ?? '').split(/[\\/]/).pop() ?? ''
    if (!tarballName) {
      throw new Error('pnpm pack did not report a tarball filename for @conductable/api-v1')
    }
    tarballPath = join(tarDir, tarballName)
    tarballSha256 = sha256Hex(readFileSync(tarballPath))

    // Discover public entry points strictly from the extracted tarball's package.json.
    const inspectDir = createCleanTarballConsumer('compat-comp02-inspect-', tarballPath, createdDirs)
    const packedPkg = JSON.parse(
      readFileSync(join(inspectDir, 'node_modules/@conductable/api-v1/package.json'), 'utf8'),
    ) as {
      name?: string
      exports?: Record<string, unknown>
      dependencies?: Record<string, string>
      peerDependencies?: Record<string, string>
      peerDependenciesMeta?: Record<string, { optional?: boolean }>
    }
    expect(packedPkg.name).toBe('@conductable/api-v1')
    // Public-only consumers must not inherit runtime dependencies, while `@conductable/api-v1/internal`
    // references `@deepseek-ai/cordis` types and therefore declares it as an optional peer dependency
    // whose range accepts both pinned supported host Cordis versions (4.3.1-alpha.1 and 4.3.1-alpha.3).
    expect(packedPkg.dependencies ?? {}).toEqual({})
    const cordisPeerRange = packedPkg.peerDependencies?.['@deepseek-ai/cordis']
    expect(cordisPeerRange).toBe('~4.3.1-alpha.1')
    expect(packedPkg.peerDependenciesMeta?.['@deepseek-ai/cordis']?.optional).toBe(true)
    expect(satisfiesSemverRange('4.3.1-alpha.1', cordisPeerRange!)).toBe(true)
    expect(satisfiesSemverRange('4.3.1-alpha.3', cordisPeerRange!)).toBe(true)
    publicEntryPoints = Object.entries(packedPkg.exports ?? {})
      .filter(([key, target]) => key !== './package.json' && key !== './internal' && typeof target === 'object' && target !== null)
      .map(([key]) => key)
      .toSorted()
  })

  afterAll(() => {
    const browserSubOk = browserBundleVerified && browserRuntimeVerified
    const dtsSubOk = dtsStrictBundlerVerified && dtsStrictNode16Verified && dtsNegativeBufferRejected
    const deepSubOk = tscBundlerDeepRejected && tscNode16DeepRejected && nodeEsmDeepRejected
    const allPassed = browserSubOk && dtsSubOk && deepSubOk && passedCases === expectedCases

    emitCompatEvidence({
      requirement: 'R07',
      test: 'COMP-02-SURFACE',
      status: allPassed ? 'PASS' : 'FAIL',
      command: 'corepack pnpm test:compat',
      expected: {
        sourceMode: 'packed-tarball',
        publicEntryPoints: [...EXPECTED_PUBLIC_ENTRIES],
        browserBundleVerified: true,
        browserRuntimeVerified: true,
        browserNodeBuiltinsFound: [],
        browserNodeGlobalsFound: [],
        dtsStrictBundlerVerified: true,
        dtsStrictNode16Verified: true,
        dtsNegativeBufferRejected: true,
        deepImportsRejected: true,
        subcriteria: {
          'COMP-02.browser-bundle': 'PASS',
          'COMP-02.dts-portability': 'PASS',
          'COMP-02.deep-import-rejection': 'PASS',
        },
      },
      actual: {
        sourceMode: 'packed-tarball',
        tarball: tarballName,
        tarballSha256,
        publicEntryPoints,
        browserBundleVerified,
        browserBundledEntryPoints,
        browserNodeBuiltinsFound,
        browserNodeGlobalsFound,
        browserRuntimeVerified,
        dtsStrictBundlerVerified,
        dtsStrictNode16Verified,
        dtsNegativeBufferRejected,
        deepImportsRejected: deepSubOk,
        deepImportChecks: {
          tscBundlerRejected: tscBundlerDeepRejected,
          tscNode16Rejected: tscNode16DeepRejected,
          nodeEsmRejected: nodeEsmDeepRejected,
        },
        subcriteria: {
          'COMP-02.browser-bundle': browserSubOk ? 'PASS' : 'FAIL',
          'COMP-02.dts-portability': dtsSubOk ? 'PASS' : 'FAIL',
          'COMP-02.deep-import-rejection': deepSubOk ? 'PASS' : 'FAIL',
        },
        passedCases,
        expectedCases,
      },
      notes: allPassed
        ? `Verified packed ${tarballName} (${tarballSha256.slice(0, 12)}...): all ${publicEntryPoints.length} public entry points bundle for browser with zero Node built-ins/globals, .d.ts compile strictly with skipLibCheck=false under bundler and node16 without workspace paths, and deep imports fail.`
        : `COMP-02 packed-tarball verification failed (${passedCases}/${expectedCases} cases passed).`,
    })

    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('COMP-02.browser-bundle: bundles every public entry point from the packed tarball for a browser target with no Node built-ins or globals', () => {
    expect(publicEntryPoints).toEqual([...EXPECTED_PUBLIC_ENTRIES])

    const consumerDir = createCleanTarballConsumer('compat-comp02-browser-', tarballPath, createdDirs)
    const srcDir = join(consumerDir, 'src')
    mkdirSync(srcDir, { recursive: true })

    const entryMap: Record<string, string> = {}
    for (const exportKey of publicEntryPoints) {
      const slug = slugForExportKey(exportKey)
      const spec = specifierForExportKey(exportKey)
      const entryFile = join(srcDir, `entry-${slug}.mjs`)
      writeFileSync(entryFile, `export * from ${JSON.stringify(spec)}\n`, 'utf8')
      entryMap[slug] = `./src/entry-${slug}.mjs`
    }

    writeFileSync(
      join(consumerDir, 'vite.config.mjs'),
      `export default {
  logLevel: 'silent',
  resolve: {
    conditions: ['browser', 'import', 'module', 'default'],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    minify: false,
    target: 'es2022',
    lib: {
      entry: ${JSON.stringify(entryMap, null, 6)},
      formats: ['es'],
    },
    rollupOptions: {
      external: [],
    },
  },
}
`,
      'utf8',
    )

    const viteRes = spawnSync(VITE_BIN, ['build', '--config', join(consumerDir, 'vite.config.mjs')], {
      cwd: consumerDir,
      encoding: 'utf8',
    })
    expect(viteRes.status, `vite build failed:\n${viteRes.stdout}\n${viteRes.stderr}`).toBe(0)

    const distDir = join(consumerDir, 'dist')
    const emittedJsFiles = readdirSync(distDir)
      .filter((name) => name.endsWith('.js') || name.endsWith('.mjs'))
      .toSorted()
    expect(emittedJsFiles.length).toBeGreaterThanOrEqual(publicEntryPoints.length)

    const bundledSlugs: string[] = []
    for (const exportKey of publicEntryPoints) {
      const slug = slugForExportKey(exportKey)
      const expectedOut = join(distDir, `${slug}.js`)
      expect(existsSync(expectedOut), `Missing browser bundle output for ${exportKey} (${expectedOut})`).toBe(true)
      bundledSlugs.push(exportKey)
    }

    const foundBuiltins = new Set<string>()
    const foundGlobals = new Set<string>()
    for (const fileName of emittedJsFiles) {
      const scan = scanBundleForNodeLeaks(join(distDir, fileName))
      for (const b of scan.builtins) foundBuiltins.add(b)
      for (const g of scan.globals) foundGlobals.add(g)
    }

    // Negative control: prove the AST scanner detects Node built-ins, direct globals, and
    // lazy globalThis property/element accesses if introduced.
    const syntheticLeakPath = join(consumerDir, 'synthetic-leak.js')
    writeFileSync(
      syntheticLeakPath,
      [
        `import { createHash } from 'node:crypto'`,
        `import fs from 'fs'`,
        `export const leak = () => [createHash, fs, Buffer.from('x'), process.env.HOME]`,
      ].join('\n') + '\n',
      'utf8',
    )
    const leakScan = scanBundleForNodeLeaks(syntheticLeakPath)
    expect(leakScan.builtins).toEqual(['fs', 'node:crypto'])
    expect(leakScan.globals).toEqual(['Buffer', 'process'])

    const lazyGlobalThisLeakPath = join(consumerDir, 'synthetic-globalthis-leak.js')
    writeFileSync(
      lazyGlobalThisLeakPath,
      `export function probeNodeOnly() { return [globalThis.Buffer.from('x'), globalThis['process'].env, globalThis[\`setImmediate\`]] }\n`,
      'utf8',
    )
    const lazyLeakScan = scanBundleForNodeLeaks(lazyGlobalThisLeakPath)
    expect(lazyLeakScan.builtins).toEqual([])
    expect(lazyLeakScan.globals).toEqual(['Buffer', 'process', 'setImmediate'])

    browserNodeBuiltinsFound = [...foundBuiltins].toSorted()
    browserNodeGlobalsFound = [...foundGlobals].toSorted()
    expect(browserNodeBuiltinsFound).toEqual([])
    expect(browserNodeGlobalsFound).toEqual([])
    browserBundledEntryPoints = bundledSlugs.toSorted()
    browserBundleVerified = true

    // Execute every bundled browser entry point in a subprocess with all Node built-ins blocked
    // and Node-only globals removed from globalThis.
    const blockBuiltinsHook = `
import { isBuiltin } from 'node:module'
export async function resolve(specifier, context, next) {
  if (isBuiltin(specifier)) throw new Error('browser bundle imported built-in ' + specifier)
  return next(specifier, context)
}`

    const bundlePathsByKey = Object.fromEntries(
      publicEntryPoints.map((key) => [key, join(distDir, `${slugForExportKey(key)}.js`)]),
    )

    const runtimeScript = `
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(blockBuiltinsHook)}))
const bundles = JSON.parse(process.argv[1])
const out = process.stdout
const hidden = ['Buffer', 'process', 'global', 'setImmediate', 'clearImmediate']
const saved = Object.fromEntries(hidden.map((k) => [k, globalThis[k]]))
for (const k of hidden) delete globalThis[k]
const result = { loaded: [], hiddenStillVisible: hidden.filter((k) => k in globalThis) }
try {
  const mods = {}
  for (const [key, filePath] of Object.entries(bundles)) {
    mods[key] = await import(pathToFileURL(filePath).href)
    result.loaded.push(key)
  }
  result.rangeOk = mods['.'].satisfiesApiRange('1.0.0', '^1.0.0')
  result.sessionId = mods['./session'].toSessionId(
    mods['./session'].asProviderInstanceId('dsh:br'),
    mods['./session'].asNativeSessionId('caf\\u00e9'),
  )
  result.digest = await mods['.'].payloadDigest({ z: 1, a: 'ok' })
  result.coordinationKey = mods['./coordination'].COORDINATION_SERVICE_KEY
  result.accessVersion = mods['./access'].ACCESS_API_VERSION
} catch (err) {
  result.error = String(err && err.message)
} finally {
  Object.assign(globalThis, saved)
}
out.write(JSON.stringify(result))
`

    const stdout = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', runtimeScript, JSON.stringify(bundlePathsByKey)],
      { cwd: consumerDir, encoding: 'utf8' },
    )
    const runtimeResult = JSON.parse(stdout) as Record<string, unknown>
    expect(runtimeResult['error']).toBeUndefined()
    expect(runtimeResult['hiddenStillVisible']).toEqual([])
    expect((runtimeResult['loaded'] as string[]).toSorted()).toEqual([...EXPECTED_PUBLIC_ENTRIES])
    expect(runtimeResult['rangeOk']).toBe(true)
    expect(runtimeResult['coordinationKey']).toBe('conductableCoordinationV1')
    expect(runtimeResult['accessVersion']).toBe('1.0.0')
    expect(runtimeResult['digest']).toBe(
      `sha256:${createHash('sha256').update('{"a":"ok","z":1}', 'utf8').digest('hex')}`,
    )

    browserRuntimeVerified = true
    passedCases += 1
  }, 30_000)

  it('COMP-02.dts-portability: compiles packed .d.ts strictly with skipLibCheck=false under moduleResolution=bundler and moduleResolution=node16 without workspace paths', () => {
    const bundlerDir = createCleanTarballConsumer('compat-comp02-dts-bundler-', tarballPath, createdDirs)
    writeStrictTsConfig(bundlerDir, 'bundler')
    writeAllEntriesConsumerTs(bundlerDir)

    const bundlerRes = spawnSync(TSC_BIN, ['-p', join(bundlerDir, 'tsconfig.json'), '--noEmit'], {
      cwd: bundlerDir,
      encoding: 'utf8',
    })
    expect(bundlerRes.status, `tsc (bundler) failed:\n${bundlerRes.stdout}\n${bundlerRes.stderr}`).toBe(0)
    dtsStrictBundlerVerified = true

    const node16Dir = createCleanTarballConsumer('compat-comp02-dts-node16-', tarballPath, createdDirs)
    writeStrictTsConfig(node16Dir, 'node16')
    writeAllEntriesConsumerTs(node16Dir)

    const node16Res = spawnSync(TSC_BIN, ['-p', join(node16Dir, 'tsconfig.json'), '--noEmit'], {
      cwd: node16Dir,
      encoding: 'utf8',
    })
    expect(node16Res.status, `tsc (node16) failed:\n${node16Res.stdout}\n${node16Res.stderr}`).toBe(0)
    dtsStrictNode16Verified = true
    passedCases += 1
  }, 30_000)

  it('COMP-02.dts-portability (negative controls): rejects Node-only Buffer and undeclared workspace dependencies in .d.ts', () => {
    const negDir = createCleanTarballConsumer('compat-comp02-dts-neg-', tarballPath, createdDirs)
    writeStrictTsConfig(negDir, 'node16')
    mkdirSync(join(negDir, 'src'), { recursive: true })
    writeFileSync(join(negDir, 'src/leak.d.ts'), 'export type BrowserFixture = Buffer\n', 'utf8')
    writeFileSync(
      join(negDir, 'src/use.ts'),
      `import type { BrowserFixture } from './leak.js'\nexport type T = BrowserFixture\n`,
      'utf8',
    )

    const negRes = spawnSync(TSC_BIN, ['-p', join(negDir, 'tsconfig.json'), '--noEmit'], {
      cwd: negDir,
      encoding: 'utf8',
    })
    expect(negRes.status).not.toBe(0)
    expect(`${negRes.stdout}\n${negRes.stderr}`).toMatch(/TS2580|TS2591|Cannot find name 'Buffer'/)

    // Prove workspace-only devDependencies (e.g. `yaml` from root package.json) cannot leak
    // into packed declarations and silently resolve via parent node_modules/.
    for (const resolution of ['bundler', 'node16'] as const) {
      const wsLeakDir = createCleanTarballConsumer(`compat-comp02-dts-wsleak-${resolution}-`, tarballPath, createdDirs)
      writeStrictTsConfig(wsLeakDir, resolution)
      writeAllEntriesConsumerTs(wsLeakDir)
      const packedIndexDts = join(wsLeakDir, 'node_modules/@conductable/api-v1/lib/index.d.ts')
      const originalDts = readFileSync(packedIndexDts, 'utf8')
      writeFileSync(
        packedIndexDts,
        `${originalDts}\nexport type ProbeWorkspaceOnly = import('yaml').Document\n`,
        'utf8',
      )

      const wsLeakRes = spawnSync(TSC_BIN, ['-p', join(wsLeakDir, 'tsconfig.json'), '--noEmit'], {
        cwd: wsLeakDir,
        encoding: 'utf8',
      })
      expect(wsLeakRes.status, `Expected tsc (${resolution}) to reject undeclared workspace dependency 'yaml'`).not.toBe(0)
      expect(`${wsLeakRes.stdout}\n${wsLeakRes.stderr}`).toMatch(/TS2307|Cannot find module 'yaml'/)
    }

    dtsNegativeBufferRejected = true
    passedCases += 1
  }, 30_000)

  it('COMP-02.deep-import-rejection: rejects deep imports beyond the packed exports map in tsc (bundler & node16) and Node ESM', () => {
    for (const resolution of ['bundler', 'node16'] as const) {
      const dir = createCleanTarballConsumer(`compat-comp02-deep-${resolution}-`, tarballPath, createdDirs)
      writeStrictTsConfig(dir, resolution)
      mkdirSync(join(dir, 'src'), { recursive: true })

      for (let i = 0; i < DEEP_IMPORT_TARGETS.length; i += 1) {
        const deepTarget = DEEP_IMPORT_TARGETS[i]!
        writeFileSync(
          join(dir, `src/deep-${i}.ts`),
          `import * as leaked from ${JSON.stringify(deepTarget)}\nexport const x = leaked\n`,
          'utf8',
        )
      }

      const res = spawnSync(TSC_BIN, ['-p', join(dir, 'tsconfig.json'), '--noEmit'], {
        cwd: dir,
        encoding: 'utf8',
      })
      const output = `${res.stdout}\n${res.stderr}`
      expect(res.status, `Expected tsc (${resolution}) to reject deep imports`).not.toBe(0)
      for (const deepTarget of DEEP_IMPORT_TARGETS) {
        expect(output, `Expected tsc (${resolution}) error for ${deepTarget}`).toContain(deepTarget)
        expect(output).toMatch(/TS2307|Cannot find module/)
      }

      if (resolution === 'bundler') tscBundlerDeepRejected = true
      else tscNode16DeepRejected = true
    }

    const runtimeDir = createCleanTarballConsumer('compat-comp02-deep-node-', tarballPath, createdDirs)
    for (const deepTarget of DEEP_IMPORT_TARGETS) {
      const nodeRes = spawnSync(
        process.execPath,
        ['--input-type=module', '-e', `await import(${JSON.stringify(deepTarget)})`],
        { cwd: runtimeDir, encoding: 'utf8' },
      )
      expect(nodeRes.status, `Expected Node ESM to reject deep import ${deepTarget}`).not.toBe(0)
      expect(nodeRes.stderr).toContain('ERR_PACKAGE_PATH_NOT_EXPORTED')
    }
    nodeEsmDeepRejected = true
    passedCases += 1
  }, 30_000)
})
