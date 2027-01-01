// Evidence manifest writer (spec p.35). Status vocabulary is fixed by AGENTS.md.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

export const STATUSES = ['PASS', 'FAIL', 'BLOCKED', 'NOT_VERIFIED', 'NOT_APPLICABLE']

export function conductableCommit(cwd = process.cwd()) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

/**
 * Reports whether the git working tree has tracked or untracked non-ignored changes
 * (`git status --porcelain`). Returns `null` when git status cannot be determined.
 * @param {string} [cwd]
 * @returns {boolean | null}
 */
export function isGitDirty(cwd = process.cwd()) {
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return out.trim().length > 0
  } catch {
    return null
  }
}

/**
 * @param {object} m
 * @param {string} m.requirement e.g. "R03"
 * @param {string} m.test e.g. "MSG-03"
 * @param {'PASS'|'FAIL'|'BLOCKED'|'NOT_VERIFIED'|'NOT_APPLICABLE'} m.status
 * @param {'real'|'fake'|'deterministic'} m.mode
 */
export function writeEvidence(m) {
  if (!STATUSES.includes(m.status)) throw new Error(`invalid status ${m.status}`)
  const runId = m.runId ?? new Date().toISOString().replace(/[:.]/g, '-')
  const manifest = {
    requirement: m.requirement,
    test: m.test,
    status: m.status,
    mode: m.mode,
    conductableCommit: m.conductableCommit !== undefined ? m.conductableCommit : conductableCommit(),
    gitDirty: typeof m.gitDirty === 'boolean' ? m.gitDirty : isGitDirty(),
    versions: m.versions ?? {},
    environment: { os: process.platform, arch: process.arch, node: process.version, ...(m.environment ?? {}) },
    command: m.command ?? process.argv.slice(1).join(' '),
    expected: m.expected ?? null,
    actual: m.actual ?? null,
    trace: m.trace ?? [],
    sideEffects: m.sideEffects ?? null,
    notes: m.notes ?? '',
    recordedAt: new Date().toISOString(),
  }
  const dir = join('artifacts', 'evidence', m.test, runId)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  return { dir, manifest }
}
