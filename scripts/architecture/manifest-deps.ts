/**
 * Package manifest dependency resolver and boundary evaluator (audit m3).
 *
 * Resolves pnpm/npm alias dependencies (`npm:<pkg>@<ver>`, `workspace:<pkg>@<range>`, and local
 * `file:` / `link:` / `portal:` paths into workspace packages) so neither `package.json` checks
 * nor source-import checks can be bypassed by aliasing a forbidden package under another name.
 */
import { dirname, relative, resolve, sep } from 'node:path'
import type { ModuleRef } from './import-scanner.js'

/** Minimal subset of `package.json` fields inspected by the architecture boundary gate. */
export interface PackageJsonLike {
  readonly name: string
  readonly private?: boolean
  readonly exports?: Record<string, unknown>
  readonly files?: string[]
  readonly engines?: Record<string, string>
  readonly dsh?: { readonly bundle?: { readonly patch?: string | string[] } }
  readonly dependencies?: Record<string, string>
  readonly peerDependencies?: Record<string, string>
  readonly devDependencies?: Record<string, string>
  readonly optionalDependencies?: Record<string, string>
}

/** Normalized `package.json` dependency entry with alias-to-target resolution. */
export interface ResolvedDependency {
  /** Key in package.json (the name imported in source code). */
  readonly alias: string
  /** Raw version/protocol specifier in package.json. */
  readonly specifier: string
  /** Resolved target package name (equals `alias` when not aliased). */
  readonly target: string
  /** True when the entry aliases a different package name via npm:/workspace:/file:/link:/portal:. */
  readonly isAlias: boolean
}

function parsePackageNameFromSpec(rest: string): string | undefined {
  const trimmed = rest.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('@')) {
    const slash = trimmed.indexOf('/')
    if (slash === -1) return undefined
    const at = trimmed.indexOf('@', slash + 1)
    const name = at === -1 ? trimmed : trimmed.slice(0, at)
    return name.length > slash + 1 ? name : undefined
  }
  const at = trimmed.indexOf('@')
  const name = at === -1 ? trimmed : trimmed.slice(0, at)
  return /^[a-z0-9][a-z0-9._-]*$/i.test(name) ? name : undefined
}

/**
 * Resolves the underlying target package name for a single `package.json` dependency entry.
 *
 * Examples:
 * - `"s": "npm:@conductable/session@0.0.0"` → `target: "@conductable/session", isAlias: true`
 * - `"s": "npm:@conductable/session"` → `target: "@conductable/session", isAlias: true`
 * - `"s": "workspace:@conductable/session@*"` → `target: "@conductable/session", isAlias: true`
 * - `"@conductable/api-v1": "workspace:^"` → `target: "@conductable/api-v1", isAlias: false`
 * - `"s": "file:../session"` → resolves against `pkgDir` + `workspaceNameByDir` if provided.
 */
export function resolveDependencyTarget(
  alias: string,
  specifier: string,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): ResolvedDependency {
  const spec = specifier.trim()

  if (spec.startsWith('npm:')) {
    const target = parsePackageNameFromSpec(spec.slice(4)) ?? alias
    return { alias, specifier, target, isAlias: target !== alias || spec.startsWith('npm:') }
  }

  if (spec.startsWith('workspace:')) {
    const rest = spec.slice('workspace:'.length).trim()
    // Relative workspace path: `workspace:../session` or `workspace:./foo`
    if ((rest.startsWith('.') || rest.startsWith('/')) && pkgDir && workspaceNameByDir) {
      const targetDir = resolve(pkgDir, rest)
      const wsName = workspaceNameByDir.get(targetDir)
      if (wsName) return { alias, specifier, target: wsName, isAlias: wsName !== alias }
    }
    // `workspace:^`, `workspace:*`, `workspace:~`, `workspace:0.0.0` are normal ranges, not aliases.
    // Workspace aliases have the form `workspace:@scope/name@<range>` or `workspace:name@<range>`.
    if (rest.startsWith('@') || /^[a-z0-9][a-z0-9._-]*@/i.test(rest)) {
      const target = parsePackageNameFromSpec(rest)
      if (target) return { alias, specifier, target, isAlias: target !== alias }
    }
    return { alias, specifier, target: alias, isAlias: false }
  }

  for (const prefix of ['file:', 'link:', 'portal:'] as const) {
    if (spec.startsWith(prefix) && pkgDir && workspaceNameByDir) {
      const targetDir = resolve(pkgDir, spec.slice(prefix.length))
      const wsName = workspaceNameByDir.get(targetDir)
      if (wsName) return { alias, specifier, target: wsName, isAlias: wsName !== alias }
    }
  }

  return { alias, specifier, target: alias, isAlias: false }
}

/** Resolves every entry in a single dependency record (`dependencies`, `peerDependencies`, etc.). */
export function resolveDependencyRecord(
  deps: Record<string, string> | undefined,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): ResolvedDependency[] {
  if (!deps) return []
  return Object.entries(deps).map(([alias, specifier]) =>
    resolveDependencyTarget(alias, specifier, pkgDir, workspaceNameByDir),
  )
}

/** Resolves runtime dependency records (`dependencies`, `peerDependencies`, `optionalDependencies`). */
export function resolveRuntimeDependencies(
  json: PackageJsonLike,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): ResolvedDependency[] {
  return [
    ...resolveDependencyRecord(json.dependencies, pkgDir, workspaceNameByDir),
    ...resolveDependencyRecord(json.peerDependencies, pkgDir, workspaceNameByDir),
    ...resolveDependencyRecord(json.optionalDependencies, pkgDir, workspaceNameByDir),
  ]
}

/** Resolves all dependency records including `devDependencies`. */
export function resolveAllDependencies(
  json: PackageJsonLike,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): ResolvedDependency[] {
  return [
    ...resolveRuntimeDependencies(json, pkgDir, workspaceNameByDir),
    ...resolveDependencyRecord(json.devDependencies, pkgDir, workspaceNameByDir),
  ]
}

/** Builds a lookup map of alias key → ResolvedDependency for entries whose target differs from key. */
export function buildAliasMap(
  json: PackageJsonLike,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): Map<string, ResolvedDependency> {
  const map = new Map<string, ResolvedDependency>()
  for (const dep of resolveAllDependencies(json, pkgDir, workspaceNameByDir)) {
    if (dep.target !== dep.alias) map.set(dep.alias, dep)
  }
  return map
}

/** Rewrites an imported specifier (exact package or subpath) through the package's alias map. */
export function rewriteAliasedSpecifier(
  specifier: string,
  aliasMap: ReadonlyMap<string, ResolvedDependency>,
): { readonly resolved: string; readonly viaAlias?: ResolvedDependency } {
  const exact = aliasMap.get(specifier)
  if (exact) return { resolved: exact.target, viaAlias: exact }
  for (const [alias, dep] of aliasMap) {
    if (specifier.startsWith(`${alias}/`)) {
      return { resolved: dep.target + specifier.slice(alias.length), viaAlias: dep }
    }
  }
  return { resolved: specifier }
}

/** Context passed to `checkFileModuleRefs` for one workspace package. */
export interface SourceImportCheckContext {
  readonly rootDir: string
  readonly pkgDir: string
  readonly pkgRel: string
  readonly apiExports: readonly string[]
  readonly aliasMap: ReadonlyMap<string, ResolvedDependency>
}

/** Evaluates extracted module references for a single file against package boundary rules. */
export function checkFileModuleRefs(
  filePath: string,
  refs: readonly ModuleRef[],
  ctx: SourceImportCheckContext,
): string[] {
  const violations: string[] = []
  const relFile = relative(ctx.rootDir, filePath)
  const srcRoot = resolve(ctx.pkgDir, 'src')

  for (const ref of refs) {
    if (ref.kind === 'dynamic') {
      const prefix = ref.staticPrefix
      const where = `${relFile} -> ${ref.form}(${ref.raw})`
      if (prefix !== undefined) {
        const { resolved } = rewriteAliasedSpecifier(prefix, ctx.aliasMap)
        if (resolved.startsWith('@conductable/')) {
          violations.push(`${where} (dynamic import targeting @conductable/ package)`)
          continue
        }
        if (/^@deepseek-ai\/[^/]+\/(src|lib)(\/|$)/.test(resolved) || resolved.startsWith('@deepseek-ai/')) {
          violations.push(`${where} (dynamic import targeting @deepseek-ai/ package)`)
          continue
        }
        if (resolved.startsWith('..')) {
          violations.push(`${where} (dynamic relative import may escape package src)`)
          continue
        }
      }
      violations.push(`${where} (unverifiable dynamic module specifier)`)
      continue
    }

    const rawSpec = ref.specifier
    const { resolved: spec, viaAlias } = rewriteAliasedSpecifier(rawSpec, ctx.aliasMap)
    const where = viaAlias
      ? `${relFile} -> ${rawSpec} [alias for ${viaAlias.target}]`
      : `${relFile} -> ${spec}`

    if (spec.startsWith('.')) {
      const target = resolve(dirname(filePath), spec)
      if (!(target + sep).startsWith(srcRoot + sep) && target !== srcRoot) {
        violations.push(`${where} (relative import escapes package src)`)
      }
    } else if (spec.startsWith('@conductable/')) {
      if (ctx.pkgRel === 'packages/api-v1') {
        violations.push(`${where} (api-v1 must not import conductable packages)`)
      } else if (!ctx.apiExports.includes(spec)) {
        violations.push(`${where} (only ${ctx.apiExports.join(', ')} allowed)`)
      }
    } else if (/^@deepseek-ai\/[^/]+\/(src|lib)(\/|$)/.test(spec)) {
      violations.push(`${where} (deep import into DSH internals)`)
    } else if (
      ctx.pkgRel === 'packages/api-v1' &&
      !filePath.endsWith('.test.ts') &&
      !spec.startsWith('node:') &&
      spec !== '@deepseek-ai/cordis'
    ) {
      violations.push(`${where} (api-v1 may not import implementation libraries)`)
    }
  }

  return violations
}

/** Returns any `@conductable/*` dependencies (resolved through aliases) that are forbidden for a plugin/example. */
export function findForbiddenConductableDeps(
  json: PackageJsonLike,
  allowedTarget: string | undefined,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): string[] {
  const violations: string[] = []
  for (const dep of resolveAllDependencies(json, pkgDir, workspaceNameByDir)) {
    const hitsConductable = dep.target.startsWith('@conductable/') || dep.alias.startsWith('@conductable/')
    if (!hitsConductable) continue
    if (allowedTarget !== undefined && dep.target === allowedTarget && dep.alias === allowedTarget) continue
    violations.push(
      dep.target !== dep.alias
        ? `${dep.alias} (${dep.specifier} -> ${dep.target})`
        : `${dep.alias} (${dep.specifier})`,
    )
  }
  return violations
}

/** Returns any `@deepseek-ai/*` runtime dependencies (dependencies/optionalDependencies, including aliases). */
export function findForbiddenDshRuntimeDeps(
  json: PackageJsonLike,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): string[] {
  const runtimeDirect = [
    ...resolveDependencyRecord(json.dependencies, pkgDir, workspaceNameByDir),
    ...resolveDependencyRecord(json.optionalDependencies, pkgDir, workspaceNameByDir),
  ]
  const violations: string[] = []
  for (const dep of runtimeDirect) {
    if (dep.target.startsWith('@deepseek-ai/') || dep.alias.startsWith('@deepseek-ai/')) {
      violations.push(
        dep.target !== dep.alias
          ? `${dep.alias} (${dep.specifier} -> ${dep.target}) must be a peer, not a dependency`
          : `${dep.alias} must be a peer, not a dependency`,
      )
    }
  }
  return violations
}

/** Returns runtime dependency violations for `@conductable/api-v1` (contracts only, no runtime deps). */
export function findApiV1ManifestViolations(
  json: PackageJsonLike,
  pkgDir?: string,
  workspaceNameByDir?: ReadonlyMap<string, string>,
): string[] {
  const violations: string[] = []
  for (const dep of [
    ...resolveDependencyRecord(json.dependencies, pkgDir, workspaceNameByDir),
    ...resolveDependencyRecord(json.optionalDependencies, pkgDir, workspaceNameByDir),
  ]) {
    violations.push(`runtime dependency not allowed in api-v1: ${dep.alias} (${dep.specifier})`)
  }
  for (const dep of resolveDependencyRecord(json.peerDependencies, pkgDir, workspaceNameByDir)) {
    if (!dep.target.startsWith('@deepseek-ai/cordis')) {
      violations.push(`peerDependency not allowed in api-v1: ${dep.alias} (${dep.specifier} -> ${dep.target})`)
    }
  }
  return violations
}

