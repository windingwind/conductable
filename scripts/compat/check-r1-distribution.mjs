#!/usr/bin/env node
/**
 * R1 Distribution Readiness Checker & Tarball Auditor (`ADR-0014`, `D316`, `R07` / `R08`).
 *
 * NOTHING is published by this script. It:
 * 1. Audits every npm-bound package in the R1 publish set (`packages/*`, 15 `@conductable/*`
 *    packages per ADR-0014 + D315) against ADR-0014 metadata rules, separating structural errors
 *    (must be 0 today) from pre-R1 release-gate gaps (blocked until explicit owner R1 go).
 * 2. Runs `pnpm pack` for all 15 packages into a disposable directory under `artifacts/tmp/` and
 *    verifies every tarball's contents: only declared `files` (plus standard npm files), zero
 *    tests, fixtures, evidence, private-docs, source files, secrets, or local absolute paths.
 * 3. Optionally installs all packed DSH plugin tarballs into a clean disposable DSH test profile
 *    via `dsh plugin add <local-tarball>` (with a loopback registry for transitive `@conductable/*`
 *    dependencies) and verifies `dsh --profile <name> --dump-config` loads every plugin.
 *
 * Usage:
 *   node scripts/compat/check-r1-distribution.mjs [--out <artifacts/tmp/...>] [--with-dsh]
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { installAndVerifyTarballsInDshProfile, resolveDshCliBinary } from './dsh-tarball-install.mjs'

export { installAndVerifyTarballsInDshProfile, resolveDshCliBinary }

export const R1_PUBLISH_PACKAGES = Object.freeze([
  '@conductable/agent-tools',
  '@conductable/api-v1',
  '@conductable/bundle',
  '@conductable/channel-discord',
  '@conductable/channel-feishu',
  '@conductable/channel-telegram',
  '@conductable/conductor',
  '@conductable/coordination',
  '@conductable/messaging',
  '@conductable/organization',
  '@conductable/provider-claude',
  '@conductable/provider-codex',
  '@conductable/provider-dsh',
  '@conductable/session',
  '@conductable/ui',
])

const NON_PLUGIN_PACKAGES = new Set(['@conductable/api-v1'])
const CONFIG_ONLY_PLUGIN_PACKAGES = new Set(['@conductable/bundle'])
const EXPECTED_DSH_ENGINE_RANGE = '>=0.4.1-alpha.1 <0.5.0'
const EXPECTED_REPOSITORY_URL = 'https://github.com/windingwind/conductable.git'
const EXPECTED_LICENSE = 'MIT'

const FORBIDDEN_TARBALL_PATH_RULES = [
  { label: 'test file', re: /(?:^|\/)(?:__tests__\/|tests\/|[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$)/i },
  { label: 'fixtures path', re: /(?:^|\/)fixtures\//i },
  { label: 'evidence/artifacts path', re: /(?:^|\/)(?:evidence|artifacts)\//i },
  { label: 'private-docs path', re: /(?:^|\/)private-docs\//i },
  { label: 'raw TypeScript source', re: /(?:^|\/)src\//i },
  { label: 'nested node_modules', re: /(?:^|\/)node_modules\//i },
  { label: 'secret/env/key/db file', re: /(?:^|\/)(?:\.env(?:\.|$)|[^/]+\.(?:secret|pem|key|sqlite|sqlite-wal|sqlite-shm)$)/i },
]

const FORBIDDEN_CONTENT_PATTERNS = [
  { label: 'private key header', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { label: 'npm token', re: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { label: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { label: 'API key sentinel', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  {
    label: 'local absolute path',
    re: /(?:\/Volumes\/|\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\/|[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)[A-Za-z0-9._-]+(?:\\{1,2}|\/))/,
  },
]

/** @param {readonly string[]} args @param {{ cwd: string }} opts */
function runPnpm(args, opts) {
  const execPath = process.env['npm_execpath']
  if (execPath && execPath.includes('pnpm')) {
    return execFileSync(process.execPath, [execPath, ...args], { cwd: opts.cwd, encoding: 'utf8' })
  }
  return execFileSync('corepack', ['pnpm', ...args], { cwd: opts.cwd, encoding: 'utf8' })
}

/** @param {Buffer} buf */
function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Audits one package's `package.json` against ADR-0014 (`D316`) + `D323` distribution rules.
 * @param {string} pkgDir
 * @param {string} [expectedDshRange]
 * @param {string | null} [expectedLicenseText]
 */
export function auditPackageMetadata(
  pkgDir,
  expectedDshRange = EXPECTED_DSH_ENGINE_RANGE,
  expectedLicenseText = null,
) {
  const pkgPath = join(pkgDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const structuralErrors = []
  const r1ReleaseGaps = []

  const pkgName = typeof pkg.name === 'string' ? pkg.name : ''
  if (!pkgName.startsWith('@conductable/')) {
    structuralErrors.push(`package name "${pkgName}" must use the @conductable/* scope`)
  }
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    structuralErrors.push('missing non-empty "files" whitelist')
  } else {
    for (const rel of pkg.files) {
      if (!existsSync(join(pkgDir, rel))) {
        structuralErrors.push(`declared files entry "${rel}" does not exist on disk`)
      }
    }
  }
  if (!pkg.exports || typeof pkg.exports !== 'object' || Object.keys(pkg.exports).length === 0) {
    structuralErrors.push('missing "exports" map')
  }

  const isPlugin = !NON_PLUGIN_PACKAGES.has(pkgName)
  if (isPlugin) {
    const patchRel = pkg.dsh?.bundle?.patch
    if (patchRel !== './cordis.patch.yml') {
      structuralErrors.push(`DSH plugin must declare dsh.bundle.patch="./cordis.patch.yml" (got ${String(patchRel)})`)
    }
    if (!existsSync(join(pkgDir, 'cordis.patch.yml'))) {
      structuralErrors.push('missing cordis.patch.yml on disk')
    }
    if (!Array.isArray(pkg.files) || !pkg.files.includes('cordis.patch.yml')) {
      structuralErrors.push('cordis.patch.yml must be listed in "files"')
    }
    if (!pkg.exports?.['./cordis.patch.yml']) {
      structuralErrors.push('exports must include "./cordis.patch.yml"')
    }
    if (pkg.engines?.dsh !== expectedDshRange) {
      structuralErrors.push(`engines.dsh must be "${expectedDshRange}" (got ${String(pkg.engines?.dsh)})`)
    }
    if (!CONFIG_ONLY_PLUGIN_PACKAGES.has(pkgName)) {
      if (!pkg.peerDependencies?.['@deepseek-ai/cordis']) {
        structuralErrors.push('runtime plugin must declare peerDependencies["@deepseek-ai/cordis"]')
      }
      if (!pkg.main || !pkg.types) {
        structuralErrors.push('runtime plugin must declare "main" and "types"')
      }
    }
  }

  const expectedDirectory = `packages/${basename(pkgDir)}`
  const repo = pkg.repository
  if (
    !repo ||
    typeof repo !== 'object' ||
    repo.type !== 'git' ||
    repo.url !== EXPECTED_REPOSITORY_URL ||
    repo.directory !== expectedDirectory
  ) {
    structuralErrors.push(
      `repository must be { type: "git", url: "${EXPECTED_REPOSITORY_URL}", directory: "${expectedDirectory}" }`,
    )
  }

  if (pkg.license !== EXPECTED_LICENSE) {
    structuralErrors.push(`license must be "${EXPECTED_LICENSE}" (got ${String(pkg.license ?? 'missing')})`)
  }
  const pkgLicensePath = join(pkgDir, 'LICENSE')
  if (!existsSync(pkgLicensePath)) {
    structuralErrors.push('missing LICENSE file in package directory')
  } else if (expectedLicenseText !== null && readFileSync(pkgLicensePath, 'utf8') !== expectedLicenseText) {
    structuralErrors.push('package LICENSE file does not match root LICENSE byte-for-byte')
  }

  // Pre-R1 release-gate metadata checks per ADR-0014 Release-time owner steps (blocked until R1 go).
  if (pkg.private === true) {
    r1ReleaseGaps.push('private=true (must remain true until owner R1 go, then removed in release prep PR)')
  }
  if (pkg.version === '0.0.0') {
    r1ReleaseGaps.push('version=0.0.0 (placeholder; D323 R1 targets: api-v1 1.0.0, others 0.1.0)')
  }
  if (pkg.publishConfig?.access !== 'public' || pkg.publishConfig?.provenance !== true) {
    r1ReleaseGaps.push('publishConfig missing { access: "public", provenance: true }')
  }

  return {
    name: pkgName,
    version: String(pkg.version ?? ''),
    isPlugin,
    files: Array.isArray(pkg.files) ? [...pkg.files] : [],
    structuralErrors,
    r1ReleaseGaps,
  }
}

/**
 * Checks whether a tarball relative path (after stripping `package/`) is allowed by `declaredFiles`
 * or standard npm always-included metadata (`package.json`, `README.md`, `LICENSE*`).
 * @param {string} relPath
 * @param {readonly string[]} declaredFiles
 */
function isAllowedByDeclaredFiles(relPath, declaredFiles) {
  if (relPath === 'package.json' || /^readme(?:\.[^/]+)?$/i.test(relPath) || /^license(?:\.[^/]+)?$/i.test(relPath)) {
    return true
  }
  for (const rawEntry of declaredFiles) {
    const entry = rawEntry.replace(/^\.\//, '').replace(/\/+$/, '')
    if (relPath === entry || relPath.startsWith(`${entry}/`)) {
      return true
    }
  }
  return false
}

/**
 * Collects all concrete (non-wildcard) relative target paths declared in a packed `package.json`
 * (`main`, `types`, `dsh.bundle.patch`, and `exports`).
 * @param {Record<string, unknown>} pkg
 * @returns {string[]}
 */
function collectPackedEntryTargets(pkg) {
  /** @type {Set<string>} */
  const targets = new Set()
  const addTarget = (val) => {
    if (typeof val !== 'string') return
    const norm = val.replace(/^\.\//, '')
    if (!norm || norm.includes('*')) return
    targets.add(norm)
  }
  addTarget(pkg['main'])
  addTarget(pkg['types'])
  const dsh = /** @type {{ bundle?: { patch?: unknown } } | undefined} */ (pkg['dsh'])
  addTarget(dsh?.bundle?.patch)

  const walkExports = (node) => {
    if (typeof node === 'string') {
      addTarget(node)
      return
    }
    if (Array.isArray(node)) {
      for (const item of node) walkExports(item)
      return
    }
    if (node && typeof node === 'object') {
      for (const val of Object.values(node)) walkExports(val)
    }
  }
  walkExports(pkg['exports'])
  return [...targets]
}

/**
 * Inspects a packed `.tgz` tarball's file list, declared entry targets (`main`, `types`,
 * `exports`, `dsh.bundle.patch`), `LICENSE` presence/equality, and text contents across ALL
 * regular files (independent of extension), failing closed on any undeclared file, missing entry
 * target, missing/drifted `LICENSE`, forbidden path, secret, or local absolute path.
 * @param {string} tarballPath
 * @param {readonly string[]} declaredFiles
 * @param {string | null} [expectedLicenseText]
 */
export function verifyTarballContents(tarballPath, declaredFiles, expectedLicenseText = null) {
  const listed = execFileSync('tar', ['-tzf', tarballPath], { encoding: 'utf8' })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.endsWith('/'))

  const violations = []
  const relPaths = []
  const relPathSet = new Set()
  for (const entry of listed) {
    const rel = entry.replace(/^package\//, '')
    relPaths.push(rel)
    relPathSet.add(rel)
    if (!isAllowedByDeclaredFiles(rel, declaredFiles)) {
      violations.push(`undeclared file in tarball: ${rel}`)
    }
    for (const rule of FORBIDDEN_TARBALL_PATH_RULES) {
      if (rule.re.test(rel)) {
        violations.push(`forbidden ${rule.label} in tarball: ${rel}`)
      }
    }
  }

  const tmpBase = resolve('artifacts/tmp')
  mkdirSync(tmpBase, { recursive: true })
  const stageDir = mkdtempSync(join(tmpBase, 'r1-tar-scan-'))
  try {
    execFileSync('tar', ['-xzf', tarballPath, '-C', stageDir])

    const packedPkgPath = join(stageDir, 'package', 'package.json')
    if (!existsSync(packedPkgPath)) {
      violations.push('missing packed package.json')
    } else {
      const packedPkg = JSON.parse(readFileSync(packedPkgPath, 'utf8'))
      for (const target of collectPackedEntryTargets(packedPkg)) {
        if (!relPathSet.has(target)) {
          violations.push(`missing packed entry target: ${target}`)
        }
      }
    }

    if (!relPathSet.has('LICENSE')) {
      violations.push('missing packed LICENSE file')
    } else if (expectedLicenseText !== null) {
      const packedLicense = readFileSync(join(stageDir, 'package', 'LICENSE'), 'utf8')
      if (packedLicense !== expectedLicenseText) {
        violations.push('packed LICENSE does not match root LICENSE byte-for-byte')
      }
    }

    for (const rel of relPaths) {
      const fullPath = join(stageDir, 'package', rel)
      if (!existsSync(fullPath) || !statSync(fullPath).isFile()) continue
      const buf = readFileSync(fullPath)
      // Scan every regular file regardless of extension (skipping only NUL-containing binary blobs).
      if (buf.includes(0)) continue
      const text = buf.toString('utf8')
      for (const pat of FORBIDDEN_CONTENT_PATTERNS) {
        if (pat.re.test(text)) {
          violations.push(`forbidden ${pat.label} found in ${rel}`)
        }
      }
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }

  return { fileCount: relPaths.length, files: relPaths, violations }
}

/**
 * Packs all 15 R1 publishable packages into `outDir` via `pnpm pack`, audits every `package.json`
 * against ADR-0014, and verifies every tarball's contents.
 * @param {{ repoRoot: string, outDir: string }} opts
 */
export function packAndAuditR1Packages(opts) {
  const repoRoot = resolve(opts.repoRoot)
  const outDir = resolve(opts.outDir)
  mkdirSync(outDir, { recursive: true })
  mkdirSync(join(repoRoot, 'artifacts/tmp'), { recursive: true })

  const rootLicensePath = join(repoRoot, 'LICENSE')
  if (!existsSync(rootLicensePath)) {
    throw new Error(`Root LICENSE file missing: ${rootLicensePath}`)
  }
  const rootLicenseText = readFileSync(rootLicensePath, 'utf8')

  const pkgDirs = readdirSync(join(repoRoot, 'packages'))
    .toSorted()
    .map((d) => join(repoRoot, 'packages', d))
    .filter((d) => existsSync(join(d, 'package.json')))

  const results = []
  for (const pkgDir of pkgDirs) {
    const meta = auditPackageMetadata(pkgDir, EXPECTED_DSH_ENGINE_RANGE, rootLicenseText)
    const tmpPackDir = mkdtempSync(join(outDir, '.pack-'))
    let tarballPath = ''
    let tarballSha256 = ''
    let tarballBytes = 0
    try {
      const packOut = runPnpm(['pack', '--pack-destination', tmpPackDir, '--json'], { cwd: pkgDir })
      const packInfo = JSON.parse(packOut)
      const rawName = String(packInfo.filename ?? '').split(/[\\/]/).pop() ?? ''
      if (!rawName) throw new Error(`pnpm pack did not report a tarball filename for ${meta.name}`)
      const srcTar = join(tmpPackDir, rawName)
      const destTar = join(outDir, rawName)
      const buf = readFileSync(srcTar)
      writeFileSync(destTar, buf)
      tarballPath = destTar
      tarballSha256 = sha256Hex(buf)
      tarballBytes = buf.length
    } finally {
      rmSync(tmpPackDir, { recursive: true, force: true })
    }

    const tarAudit = verifyTarballContents(tarballPath, meta.files, rootLicenseText)
    results.push({
      ...meta,
      tarballPath,
      tarballName: basename(tarballPath),
      tarballSha256,
      tarballBytes,
      tarballFileCount: tarAudit.fileCount,
      tarballViolations: tarAudit.violations,
    })
  }

  const foundNames = results.map((r) => r.name).toSorted()
  const expectedNames = [...R1_PUBLISH_PACKAGES].toSorted()
  const missingFromWorkspace = expectedNames.filter((n) => !foundNames.includes(n))
  const unexpectedInWorkspace = foundNames.filter((n) => !expectedNames.includes(n))

  return {
    outDir,
    packages: results,
    missingFromWorkspace,
    unexpectedInWorkspace,
    totalStructuralErrors: results.reduce((sum, r) => sum + r.structuralErrors.length, 0),
    totalTarballViolations: results.reduce((sum, r) => sum + r.tarballViolations.length, 0),
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repoRoot = resolve('.')
  let outDir = join(repoRoot, 'artifacts/tmp', `r1-dist-${Date.now()}`)
  let withDsh = false
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i]
    if (arg === '--out' && process.argv[i + 1]) outDir = resolve(repoRoot, process.argv[++i])
    else if (arg === '--with-dsh') withDsh = true
    else throw new RangeError(`Unknown argument: ${arg}`)
  }

  const audit = packAndAuditR1Packages({ repoRoot, outDir })
  let dshInstall = { status: 'NOT_RUN' }
  if (withDsh) {
    const dshCli = resolveDshCliBinary()
    if (!dshCli) {
      dshInstall = { status: 'NOT_VERIFIED', reason: 'dsh CLI binary not installed on this machine' }
    } else {
      const workDir = mkdtempSync(join(repoRoot, 'artifacts/tmp', 'r1-dsh-profile-'))
      try {
        const res = await installAndVerifyTarballsInDshProfile({
          dshCli,
          packedPackages: audit.packages,
          workDir,
        })
        dshInstall = { status: 'PASS', ...res }
      } finally {
        rmSync(workDir, { recursive: true, force: true })
      }
    }
  }

  process.stdout.write(`${JSON.stringify({ ...audit, dshInstall }, null, 2)}\n`)
  if (
    audit.missingFromWorkspace.length > 0 ||
    audit.unexpectedInWorkspace.length > 0 ||
    audit.totalStructuralErrors > 0 ||
    audit.totalTarballViolations > 0
  ) {
    process.exitCode = 1
  }
}
