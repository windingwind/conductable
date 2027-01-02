/**
 * Canonical path guards and same-filesystem publication helpers for `repin-rc-baseline.mjs`.
 */
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

/** Returns true when `candidate` is strictly inside `parentDir`. @param {string} parentDir @param {string} candidate */
export function isStrictlyInside(parentDir, candidate) {
  const rel = relative(resolve(parentDir), resolve(candidate))
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

/** Computes a POSIX repo-relative path when `targetPath` is inside `repoRoot`, or `null` otherwise. @param {string} repoRoot @param {string} targetPath */
export function toRepoRelativeOrNull(repoRoot, targetPath) {
  const rel = relative(resolve(repoRoot), resolve(targetPath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null
  return rel.replace(/\\/g, '/')
}

/**
 * Rejects any dangling symlink component along `targetPath` via `lstatSync`.
 * @param {string} targetPath
 * @param {boolean} [forbidLeafSymlink]
 */
export function assertNoDanglingSymlinks(targetPath, forbidLeafSymlink = false) {
  let cursor = resolve(targetPath)
  let isLeaf = true
  while (true) {
    try {
      const lst = lstatSync(cursor)
      if (lst.isSymbolicLink()) {
        if (isLeaf && forbidLeafSymlink) {
          throw new Error(`Refusing symlink descriptor path: ${cursor}`)
        }
        if (!existsSync(cursor)) {
          throw new Error(`Refusing dangling symlink path component: ${cursor}`)
        }
      }
    } catch (err) {
      if (!err || typeof err !== 'object' || /** @type {{ code?: string }} */ (err).code !== 'ENOENT') {
        throw err
      }
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
    isLeaf = false
  }
}

/** Resolves `targetPath` canonically via `realpathSync` on its nearest existing ancestor. @param {string} targetPath */
export function resolveCanonicalPath(targetPath) {
  let cursor = resolve(targetPath)
  const tail = []
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    tail.unshift(relative(parent, cursor))
    cursor = parent
  }
  const canonicalBase = existsSync(cursor) ? realpathSync(cursor) : cursor
  return tail.length > 0 ? join(canonicalBase, ...tail) : canonicalBase
}

/**
 * Validates `outDir` and `descriptorPath` canonically (repo-first dry-run guard, no symlink escapes,
 * no dangling symlinks, no descriptor/bundle collisions, unoccupied destination) before any staging.
 * @param {{ repoRoot: string, outDir: string, descriptorPath: string, dryRun: boolean }} opts
 */
export function assertSafeUnoccupiedOutDir(opts) {
  assertNoDanglingSymlinks(opts.outDir, false)
  assertNoDanglingSymlinks(opts.descriptorPath, !opts.dryRun)
  const canonRepoRoot = resolveCanonicalPath(opts.repoRoot)
  const canonOutDir = resolveCanonicalPath(opts.outDir)
  const canonDescriptorPath = resolveCanonicalPath(opts.descriptorPath)
  const canonFixturesRoot = join(canonRepoRoot, 'fixtures/legacy-plugins')
  const canonScratchTmp = join(canonRepoRoot, 'artifacts/tmp')
  const canonOsTmp = resolveCanonicalPath(tmpdir())

  if (
    canonOutDir === canonRepoRoot ||
    canonOutDir === canonFixturesRoot ||
    isStrictlyInside(canonOutDir, canonRepoRoot)
  ) {
    throw new Error(`Refusing unsafe output directory: ${opts.outDir}`)
  }

  const lexicallyInRepo = isStrictlyInside(opts.repoRoot, opts.outDir)
  const canonicallyInRepo = isStrictlyInside(canonRepoRoot, canonOutDir)

  if (opts.dryRun) {
    if (canonicallyInRepo || lexicallyInRepo) {
      if (!isStrictlyInside(canonScratchTmp, canonOutDir)) {
        throw new Error(
          `Dry-run output directory inside repository must reside under artifacts/tmp/, got: ${opts.outDir}`,
        )
      }
    } else if (!isStrictlyInside(canonOsTmp, canonOutDir)) {
      throw new Error(
        `Dry-run output directory must reside under artifacts/tmp/ or OS temp dir, got: ${opts.outDir}`,
      )
    }
  } else {
    if (!canonicallyInRepo) {
      throw new Error(
        `Non-dry-run output directory must reside canonically inside the repository so retainedArtifactsDir is portable, got: ${opts.outDir}`,
      )
    }
    if (canonDescriptorPath === canonOutDir || isStrictlyInside(canonOutDir, canonDescriptorPath)) {
      throw new Error(
        `Refusing descriptor path inside or aliasing the retained bundle directory: ${opts.descriptorPath}`,
      )
    }
  }

  if (existsSync(opts.outDir)) {
    const st = statSync(opts.outDir)
    if (!st.isDirectory()) {
      throw new Error(`Refusing to overwrite existing non-directory path: ${opts.outDir}`)
    }
    if (readdirSync(opts.outDir).length > 0) {
      throw new Error(`Refusing to overwrite non-empty destination directory: ${opts.outDir}`)
    }
  }
}

/**
 * Publishes `stageOutDir` into unoccupied `outDir` via same-filesystem rename (falling back to
 * recursive copy only when crossing filesystem boundaries with `EXDEV`).
 * @param {string} stageOutDir
 * @param {string} outDir
 */
export function publishStagedDirectory(stageOutDir, outDir) {
  mkdirSync(dirname(outDir), { recursive: true })
  if (existsSync(outDir)) {
    rmdirSync(outDir)
  }
  try {
    renameSync(stageOutDir, outDir)
  } catch (err) {
    if (err && typeof err === 'object' && /** @type {{ code?: string }} */ (err).code === 'EXDEV') {
      mkdirSync(outDir, { recursive: true })
      cpSync(stageOutDir, outDir, { recursive: true })
      return
    }
    throw err
  }
}
