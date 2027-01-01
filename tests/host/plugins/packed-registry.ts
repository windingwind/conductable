/**
 * Disposable loopback npm staging registry for packed `@conductable/*` tarballs.
 *
 * Packs the required workspace packages with `pnpm pack` into a temporary directory under
 * `artifacts/tmp/` and serves them over `http://127.0.0.1:<ephemeral>` so `dsh plugin add`
 * installs strictly from packed `.tgz` artifacts with zero workspace links.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const REPO_ROOT = resolve(import.meta.dirname, '../../..')

/** Handle for a running disposable staging registry serving packed `@conductable/*` tarballs. */
export interface PackedStagingRegistry {
  /** Loopback registry URL (`http://127.0.0.1:<port>`). */
  readonly url: string
  /** Temporary `.npmrc` path configuring `@conductable:registry` to `url`. */
  readonly npmrcPath: string
  /** Map from package name (e.g. `@conductable/session`) to packed version string. */
  readonly versions: Readonly<Record<string, string>>
  /** Closes the HTTP server and removes all temporary packed tarballs and `.npmrc`. */
  close(): Promise<void>
}

interface PackedMeta {
  readonly pkgJson: Record<string, unknown> & { readonly name: string; readonly version: string }
  readonly filename: string
  readonly shasum: string
  readonly integrity: string
}

async function packWorkspacePackage(pkgDir: string, destDir: string): Promise<PackedMeta> {
  const { stdout: raw } = await execFileAsync('pnpm', ['pack', '--pack-destination', destDir, '--json'], {
    cwd: pkgDir,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
  })
  const parsed = JSON.parse(raw) as { filename?: string }
  if (!parsed.filename) {
    throw new Error(`pnpm pack did not return filename for ${pkgDir}`)
  }
  const tarballPath = parsed.filename.startsWith('/') ? parsed.filename : join(destDir, parsed.filename)
  const filename = tarballPath.split('/').pop() ?? parsed.filename
  const { stdout: pkgJsonRaw } = await execFileAsync('tar', ['-xOzf', tarballPath, 'package/package.json'], {
    cwd: destDir,
    encoding: 'utf8',
  })
  const pkgJson = JSON.parse(pkgJsonRaw) as PackedMeta['pkgJson']
  const buf = readFileSync(tarballPath)
  const shasum = createHash('sha1').update(buf).digest('hex')
  const integrity = `sha512-${createHash('sha512').update(buf).digest('base64')}`
  return { pkgJson, filename, shasum, integrity }
}

function buildPackumentResponse(meta: PackedMeta, baseUrl: string): string {
  const tarballUrl = `${baseUrl}/tarballs/${encodeURIComponent(meta.filename)}`
  return JSON.stringify({
    name: meta.pkgJson.name,
    'dist-tags': { latest: meta.pkgJson.version },
    versions: {
      [meta.pkgJson.version]: {
        ...meta.pkgJson,
        dist: {
          shasum: meta.shasum,
          integrity: meta.integrity,
          tarball: tarballUrl,
        },
      },
    },
  })
}

/**
 * Packs `packageDirs` (relative to repo root, e.g. `packages/session`) and starts a disposable
 * loopback registry serving their tarballs plus a scoped `.npmrc`.
 */
export async function startPackedStagingRegistry(
  packageDirs: readonly string[],
): Promise<PackedStagingRegistry> {
  const tmpBase = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(tmpBase, { recursive: true })
  const scratchDir = mkdtempSync(join(tmpBase, 'plugin-gate-pack-'))
  const tarballs = new Map<string, Buffer>()
  const packuments = new Map<string, PackedMeta>()
  const versions: Record<string, string> = {}

  try {
    const metas = await Promise.all(
      packageDirs.map((relDir) => packWorkspacePackage(join(REPO_ROOT, relDir), scratchDir)),
    )
    for (const meta of metas) {
      tarballs.set(meta.filename, readFileSync(join(scratchDir, meta.filename)))
      packuments.set(meta.pkgJson.name, meta)
      versions[meta.pkgJson.name] = meta.pkgJson.version
    }

    const server: Server = createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0] ?? '/'
      if (urlPath.startsWith('/tarballs/')) {
        const file = decodeURIComponent(urlPath.slice('/tarballs/'.length))
        const buf = tarballs.get(file)
        if (!buf) {
          res.writeHead(404)
          res.end('not found')
          return
        }
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': buf.length })
        res.end(buf)
        return
      }
      const pkgName = decodeURIComponent(urlPath.replace(/^\/+/, ''))
      const meta = packuments.get(pkgName)
      if (!meta) {
        res.writeHead(404, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(buildPackumentResponse(meta, `http://127.0.0.1:${port}`))
    })

    await new Promise<void>((resolvePromise) => {
      server.listen(0, '127.0.0.1', () => resolvePromise())
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const url = `http://127.0.0.1:${port}`
    const npmrcPath = join(scratchDir, 'staging.npmrc')
    writeFileSync(npmrcPath, `@conductable:registry=${url}\n`, 'utf8')

    return {
      url,
      npmrcPath,
      versions,
      async close() {
        await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
        rmSync(scratchDir, { recursive: true, force: true })
      },
    }
  } catch (err) {
    rmSync(scratchDir, { recursive: true, force: true })
    throw err
  }
}
