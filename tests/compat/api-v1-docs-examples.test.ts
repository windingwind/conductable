/**
 * R07 Documentation Compatibility Gate — Compile-checks every fenced TypeScript example
 * in `packages/api-v1/README.md` against a freshly packed `@conductable/api-v1` tarball
 * in an isolated consumer outside the workspace tree (`os.tmpdir()`).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractTarballToNodeModules } from '../../scripts/compat/build-rc-fixture.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
const API_PKG_DIR = join(ROOT, 'packages/api-v1')
const README_PATH = join(API_PKG_DIR, 'README.md')
const TSC_BIN = join(ROOT, 'node_modules/.bin/tsc')

function runPnpm(args: readonly string[], cwd: string): string {
  const execPath = process.env['npm_execpath']
  if (execPath && execPath.includes('pnpm')) {
    return execFileSync(process.execPath, [execPath, ...args], { cwd, encoding: 'utf8' })
  }
  return execFileSync('corepack', ['pnpm', ...args], { cwd, encoding: 'utf8' })
}

function extractTsBlocks(markdown: string): string[] {
  const blocks: string[] = []
  const re = /```ts\r?\n([\s\S]*?)```/g
  let match: RegExpExecArray | null
  while ((match = re.exec(markdown)) !== null) {
    blocks.push(match[1]!)
  }
  return blocks
}

describe('R07 api-v1 README extension author examples', () => {
  const createdDirs: string[] = []

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('compiles every fenced TypeScript example in packages/api-v1/README.md strictly against the packed tarball', () => {
    const markdown = readFileSync(README_PATH, 'utf8')
    const blocks = extractTsBlocks(markdown)
    expect(blocks.length).toBeGreaterThanOrEqual(4)

    const workDir = mkdtempSync(join(tmpdir(), 'compat-readme-examples-'))
    const relFromRoot = relative(ROOT, workDir)
    expect(relFromRoot.startsWith('..')).toBe(true)
    createdDirs.push(workDir)

    const tarDir = join(workDir, 'tarballs')
    mkdirSync(tarDir, { recursive: true })
    const packOut = runPnpm(['pack', '--pack-destination', tarDir, '--json'], API_PKG_DIR)
    const packInfo = JSON.parse(packOut) as { filename?: string }
    const tarballName = String(packInfo.filename ?? '').split(/[\\/]/).pop() ?? ''
    expect(tarballName.length).toBeGreaterThan(0)
    const tarballPath = join(tarDir, tarballName)

    const consumerDir = join(workDir, 'consumer')
    mkdirSync(join(consumerDir, 'src'), { recursive: true })
    writeFileSync(
      join(consumerDir, 'package.json'),
      JSON.stringify({ name: 'api-v1-readme-examples-check', private: true, type: 'module' }, null, 2),
      'utf8',
    )
    extractTarballToNodeModules(tarballPath, consumerDir, '@conductable/api-v1')

    writeFileSync(
      join(consumerDir, 'tsconfig.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            lib: ['ES2023', 'DOM'],
            types: [],
            module: 'Node16',
            moduleResolution: 'node16',
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            verbatimModuleSyntax: true,
            skipLibCheck: false,
            noEmit: true,
          },
          include: ['src/**/*.ts'],
        },
        null,
        2,
      ),
      'utf8',
    )

    for (let i = 0; i < blocks.length; i += 1) {
      writeFileSync(join(consumerDir, `src/example-${i + 1}.ts`), blocks[i]!, 'utf8')
    }

    const tscRes = spawnSync(TSC_BIN, ['-p', join(consumerDir, 'tsconfig.json'), '--noEmit'], {
      cwd: consumerDir,
      encoding: 'utf8',
    })
    expect(tscRes.status, `README examples failed tsc:\n${tscRes.stdout}\n${tscRes.stderr}`).toBe(0)
  }, 30_000)
})
