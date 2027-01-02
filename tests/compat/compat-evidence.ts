/**
 * Evidence manifest emitter for R07/R08 compatibility gates (`COMP-01`, `COMP-02`, `COMP-02-SURFACE`, `COMP-03`, `E07-compat`).
 *
 * Writes manifests under `artifacts/evidence/<COMP-ID>/<timestamp>/manifest.json` via the shared
 * `scripts/lib/evidence.mjs` writer and validates each emitted manifest with `tools/evidence-index`
 * so `docs/delivery/evidence-index.md` can index them cleanly with zero schema violations.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { writeEvidence } from '../../scripts/lib/evidence.mjs'
import { parseAndValidateManifest } from '../../tools/evidence-index/index.mjs'

const ROOT = resolve(import.meta.dirname, '../..')

export type CompatTestId = 'COMP-01' | 'COMP-02' | 'COMP-02-SURFACE' | 'COMP-03' | 'E07-compat'

export interface EmitCompatEvidenceInput {
  readonly requirement: 'R07' | 'R08'
  readonly test: CompatTestId
  readonly status: 'PASS' | 'FAIL' | 'NOT_VERIFIED'
  readonly command: string
  readonly expected: Record<string, unknown>
  readonly actual: Record<string, unknown>
  readonly notes: string
}

function readPackageVersion(relPath: string): string {
  const pkg = JSON.parse(readFileSync(join(ROOT, relPath), 'utf8')) as { version?: string }
  return pkg.version ?? 'unknown'
}

/** Detects the actual invoking pnpm version from `npm_config_user_agent` or `corepack pnpm --version`. */
export function detectRuntimePnpmVersion(): string {
  const ua = process.env['npm_config_user_agent'] ?? ''
  const uaMatch = /\bpnpm\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(ua)
  if (uaMatch?.[1]) return uaMatch[1]
  return execFileSync('corepack', ['pnpm', '--version'], { encoding: 'utf8' }).trim()
}

/** Emits a `COMP-01..03` evidence manifest and asserts it passes `tools/evidence-index` validation. */
export function emitCompatEvidence(input: EmitCompatEvidenceInput): { dir: string; manifestPath: string } {
  const versions = {
    node: process.versions.node,
    pnpm: detectRuntimePnpmVersion(),
    typescript: readPackageVersion('node_modules/typescript/package.json'),
    cordis: readPackageVersion('node_modules/@deepseek-ai/cordis/package.json'),
    apiV1: readPackageVersion('packages/api-v1/package.json'),
  }

  const payload = {
    requirement: input.requirement,
    test: input.test,
    status: input.status,
    mode: 'deterministic' as const,
    versions,
    command: input.command,
    expected: input.expected,
    actual: input.actual,
    notes: input.notes,
  }
  const { dir } = writeEvidence(payload)

  const runId = dir.split(/[\\/]/).pop() ?? 'unknown'
  const manifestPath = join(dir, 'manifest.json')
  const raw = readFileSync(manifestPath, 'utf8')
  const check = parseAndValidateManifest(raw, {
    testId: input.test,
    runId,
    relPath: `artifacts/evidence/${input.test}/${runId}/manifest.json`,
  })
  if (check.violations.length > 0) {
    throw new Error(`Emitted ${input.test} manifest failed validation: ${check.violations.join('; ')}`)
  }
  return { dir, manifestPath }
}
