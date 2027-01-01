/**
 * Deterministic Integration Candidate dry-run tool (`tools/ic-dryrun`).
 *
 * Pure Node.js (zero external dependencies). Creates a throwaway worktree under `artifacts/tmp/`,
 * starts from `origin/integration/m2`, merges every open PR targeting `integration/m2` (including
 * stacked PRs after their base) in PR-number order, records any merge conflicts (files + branch
 * pairs), runs the non-host verification suites, writes `docs/delivery/ic-dryrun.md`, and always
 * cleans up the throwaway worktree without pushing.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import {
  DIRECTIVE_10_JOINT_GATES,
  evaluateJointGates,
  parseVitestFileStats,
  renderJointGateTable,
} from './gates.mjs'

export { DIRECTIVE_10_JOINT_GATES, evaluateJointGates, parseVitestFileStats, renderJointGateTable }

/** Suites executed on the combined tree (never includes real-host suites). */
export const IC_DRYRUN_CHECKS = [
  { id: 'lint', command: ['corepack', 'pnpm', 'lint'], vitestSuite: null },
  { id: 'typecheck', command: ['corepack', 'pnpm', 'typecheck'], vitestSuite: null },
  { id: 'build', command: ['corepack', 'pnpm', 'build'], vitestSuite: null },
  { id: 'test:architecture', command: ['corepack', 'pnpm', 'test:architecture'], vitestSuite: 'architecture' },
  { id: 'test:unit', command: ['corepack', 'pnpm', 'test:unit'], vitestSuite: 'unit' },
  { id: 'test:contract', command: ['corepack', 'pnpm', 'test:contract'], vitestSuite: 'contract' },
  { id: 'test:integration', command: ['corepack', 'pnpm', 'test:integration'], vitestSuite: 'integration' },
  { id: 'test:security', command: ['corepack', 'pnpm', 'test:security'], vitestSuite: 'security' },
  { id: 'test:e2e:fake', command: ['corepack', 'pnpm', 'test:e2e:fake'], vitestSuite: 'e2e' },
]

/**
 * @typedef {object} PrInfo
 * @property {number} number
 * @property {string} title
 * @property {string} headRefName
 * @property {string} baseRefName
 * @property {string} [headRefOid]
 * @property {boolean} [isDraft]
 */

/**
 * Orders open PRs targeting `rootBase` (directly or stacked on another included PR) in ascending
 * PR-number order while guaranteeing every stacked PR comes strictly after its base PR.
 *
 * @param {readonly PrInfo[]} prs
 * @param {string} [rootBase]
 * @returns {{ ordered: PrInfo[], excluded: PrInfo[], cycles: PrInfo[] }}
 */
export function orderPrsForIntegration(prs, rootBase = 'integration/m2') {
  const sorted = [...prs].toSorted((a, b) => a.number - b.number)
  /** @type {Map<string, PrInfo[]>} */
  const byBase = new Map()
  for (const pr of sorted) {
    const list = byBase.get(pr.baseRefName) ?? []
    list.push(pr)
    byBase.set(pr.baseRefName, list)
  }

  // Transitive closure of PRs reachable from rootBase.
  /** @type {Set<number>} */
  const reachableNumbers = new Set()
  /** @type {string[]} */
  const queue = [rootBase]
  /** @type {Set<string>} */
  const seenBases = new Set([rootBase])

  while (queue.length > 0) {
    const base = queue.shift()
    const children = byBase.get(base) ?? []
    for (const pr of children) {
      if (!reachableNumbers.has(pr.number)) {
        reachableNumbers.add(pr.number)
        if (!seenBases.has(pr.headRefName)) {
          seenBases.add(pr.headRefName)
          queue.push(pr.headRefName)
        }
      }
    }
  }

  const included = sorted.filter(pr => reachableNumbers.has(pr.number))
  const excluded = sorted.filter(pr => !reachableNumbers.has(pr.number))

  // Kahn's topological sort with smallest PR-number tie-breaking.
  /** @type {Set<string>} */
  const satisfiedBases = new Set([rootBase])
  /** @type {PrInfo[]} */
  const remaining = [...included]
  /** @type {PrInfo[]} */
  const ordered = []

  while (remaining.length > 0) {
    const idx = remaining.findIndex(pr => satisfiedBases.has(pr.baseRefName))
    if (idx === -1) break
    const [next] = remaining.splice(idx, 1)
    ordered.push(next)
    satisfiedBases.add(next.headRefName)
  }

  return { ordered, excluded, cycles: remaining }
}

/**
 * Extracts the owning lane from a git branch name (e.g. `lane/L5-org-messaging` -> `L5`).
 * Non-lane branches map to `coordinator`.
 *
 * @param {string} branchName
 * @returns {string}
 */
export function laneFromBranch(branchName) {
  const normalized = branchName.replace(/^origin\//, '')
  const match = /^lane\/(L\d+)\b/i.exec(normalized)
  if (match && match[1]) return match[1].toUpperCase()
  return 'coordinator'
}

/**
 * Returns the agent-deck session name for a lane identifier (`L1` -> `dsh-gem-1`), or null.
 *
 * @param {string} lane
 * @returns {string | null}
 */
export function sessionForLane(lane) {
  const match = /^L(\d+)$/i.exec(lane)
  return match && match[1] ? `dsh-gem-${match[1]}` : null
}

/** @type {ReadonlyArray<readonly [RegExp, string]>} */
const FILE_OWNERSHIP_RULES = [
  [/^(packages\/session\/|tests\/contracts\/session)/, 'L1'],
  [/^(packages\/provider-codex\/|tests\/integration\/codex\/|tests\/probes\/codex\/|tests\/smoke\/codex|tests\/contracts\/provider-codex)/, 'L2'],
  [/^(packages\/provider-claude\/|tests\/integration\/claude\/|tests\/probes\/claude\/|tests\/smoke\/claude|tests\/contracts\/provider-claude)/, 'L3'],
  [/^tests\/host\/recovery\//, 'L9'],
  [/^(packages\/provider-dsh\/|tests\/host\/|tests\/probes\/dsh\/|tests\/smoke\/dsh|tests\/contracts\/provider-dsh)/, 'L4'],
  [/^(packages\/organization\/|packages\/messaging\/|packages\/agent-tools\/|tests\/contracts\/(organization|messaging|agent-tools)|tests\/security\/org-messaging-security\.test\.ts)/, 'L5'],
  [/^(packages\/api-v1\/|tests\/architecture\/|scripts\/architecture\/|tools\/ic-dryrun\/)/, 'L6'],
  [/^tests\/e2e\/.*authz/i, 'L7'],
  [/^tests\/e2e\/.*runtime/i, 'L8'],
  [/^(docs\/delivery\/|tools\/evidence-index\/)/, 'L10'],
  [/^(tests\/pending-gates\.json|tests\/suites\.json|\.github\/)/, 'coordinator'],
]

/**
 * Maps a workspace-relative file path to its owning lane, falling back to the merged PR branch(es)
 * that modified the file if no static ownership rule matches.
 *
 * @param {string} filePath
 * @param {ReadonlyMap<string, readonly string[]>} [fileTouchBranches]
 * @returns {string}
 */
export function ownerForFile(filePath, fileTouchBranches) {
  const clean = filePath.replaceAll('\\', '/').replace(/^\.\//, '')
  for (const [pattern, lane] of FILE_OWNERSHIP_RULES) {
    if (pattern.test(clean)) return lane
  }
  const branches = fileTouchBranches?.get(clean)
  if (branches && branches.length > 0) {
    const lanes = [...new Set(branches.map(laneFromBranch))]
    if (lanes.length === 1 && lanes[0]) return lanes[0]
    if (lanes.length > 1) return lanes.join(', ')
  }
  return 'coordinator'
}

/**
 * Parses a Vitest JSON report (`--reporter=json`) into failing test entries.
 *
 * @param {string} reportPath
 * @param {string} worktreeDir
 * @returns {Array<{ file: string, testName: string }>}
 */
export function parseVitestFailures(reportPath, worktreeDir) {
  if (!existsSync(reportPath)) return []
  let report
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'))
  } catch {
    return []
  }
  const failures = []
  for (const suite of report.testResults ?? []) {
    const relFile = suite.name ? relative(worktreeDir, suite.name).replaceAll('\\', '/') : '<unknown>'
    const failedAssertions = (suite.assertionResults ?? []).filter(a => a.status === 'failed')
    if (failedAssertions.length > 0) {
      for (const a of failedAssertions) {
        failures.push({ file: relFile, testName: a.fullName || a.title || relFile })
      }
    } else if (suite.status === 'failed') {
      const firstLine = String(suite.message ?? 'suite failed to load').split('\n')[0]?.trim() || 'suite failed'
      failures.push({ file: relFile, testName: `${relFile}: ${firstLine}` })
    }
  }
  return failures
}

/**
 * Extracts workspace-relative file paths referenced in tsc / oxlint / build failure output.
 *
 * @param {string} output
 * @returns {string[]}
 */
export function extractFilesFromOutput(output) {
  const found = new Set()
  const patterns = [
    /(?:^|[\s([`])((?:packages|examples|tests|scripts|tools)\/[A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|json|yml|yaml|md))(?:[:(\s,\]]|$)/gm,
  ]
  for (const re of patterns) {
    for (const match of output.matchAll(re)) {
      if (match[1]) found.add(match[1])
    }
  }
  return [...found].toSorted()
}

/**
 * Runs a command synchronously and captures stdout/stderr + exit code.
 *
 * @param {string} cmd
 * @param {readonly string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv }} opts
 */
function execCmd(cmd, args, opts) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  }
}

/**
 * Lists open PRs from GitHub via `gh pr list`.
 *
 * @param {string} repoRoot
 * @returns {PrInfo[]}
 */
export function fetchOpenPrs(repoRoot) {
  const res = execCmd(
    'gh',
    ['pr', 'list', '--state', 'open', '--limit', '100', '--json', 'number,title,headRefName,baseRefName,headRefOid,isDraft'],
    { cwd: repoRoot },
  )
  if (res.status !== 0) {
    throw new Error(`gh pr list failed (exit ${res.status}): ${res.stderr.trim() || res.stdout.trim()}`)
  }
  return JSON.parse(res.stdout)
}

/**
 * Renders the deterministic markdown report for `docs/delivery/ic-dryrun.md`.
 *
 * @param {{
 *   baseRef: string,
 *   baseSha: string,
 *   combinedHead: string,
 *   merges: ReadonlyArray<{
 *     number: number,
 *     headRefName: string,
 *     baseRefName: string,
 *     headSha: string,
 *     ownerLane: string,
 *     status: 'merged' | 'conflict' | 'fetch-error',
 *     conflictFiles: readonly string[],
 *     conflictPairs: readonly string[],
 *     detail?: string,
 *   }>,
 *   suites: ReadonlyArray<{
 *     id: string,
 *     status: 'PASS' | 'FAIL' | 'NOT_RUN',
 *     exitCode: number | null,
 *     failures: ReadonlyArray<{ file: string, testName: string, ownerLane: string }>,
 *   }>,
 *   jointGates?: ReadonlyArray<{
 *     id: string,
 *     name: string,
 *     status: 'PASS' | 'FAIL' | 'NOT_VERIFIED' | 'MISSING',
 *     suites: readonly string[],
 *     evidence: readonly string[],
 *   }>,
 * }} data
 * @returns {string}
 */
export function renderDryRunReport(data) {
  const lines = [
    '# Integration Candidate Dry-Run Report',
    '',
    `- Base ref: \`${data.baseRef}\` (\`${data.baseSha}\`)`,
    `- Combined head (throwaway, never pushed): \`${data.combinedHead}\``,
    `- Open PRs evaluated: ${data.merges.length}`,
    '',
    '## Merge Results',
    '',
  ]

  if (data.merges.length === 0) {
    lines.push('No open PRs targeting `integration/m2`.', '')
  } else {
    lines.push('| PR | Branch | Base | Head SHA | Owner | Result | Conflicts (files / branch pair) |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const m of data.merges) {
      const conflictText = m.status === 'conflict'
        ? `${m.conflictFiles.map(f => `\`${f}\``).join(', ')} (${m.conflictPairs.join('; ')})`
        : m.detail ? m.detail.replaceAll('|', '\\|') : '-'
      lines.push(
        `| #${m.number} | \`${m.headRefName}\` | \`${m.baseRefName}\` | \`${m.headSha.slice(0, 7)}\` | ${m.ownerLane} | \`${m.status}\` | ${conflictText} |`,
      )
    }
    lines.push('')
  }

  lines.push('## Suite Results', '')
  lines.push('| Suite | Result | Exit | Failing Tests / Files | Owning Lane(s) |')
  lines.push('| --- | --- | --- | --- | --- |')
  for (const s of data.suites) {
    if (s.status === 'PASS') {
      lines.push(`| \`${s.id}\` | \`PASS\` | 0 | - | - |`)
    } else if (s.status === 'NOT_RUN') {
      lines.push(`| \`${s.id}\` | \`NOT_RUN\` | - | (not run after install failure) | - |`)
    } else if (s.failures.length === 0) {
      lines.push(`| \`${s.id}\` | \`FAIL\` | ${s.exitCode} | (no file/test parsed; inspect command output) | coordinator |`)
    } else {
      const names = s.failures.map(f => `\`${f.testName.replaceAll('|', '\\|')}\``).join('<br>')
      const owners = [...new Set(s.failures.map(f => f.ownerLane))].toSorted().join(', ')
      lines.push(`| \`${s.id}\` | \`FAIL\` | ${s.exitCode} | ${names} | ${owners} |`)
    }
  }
  lines.push('')

  if (data.jointGates && data.jointGates.length > 0) {
    lines.push(...renderJointGateTable(data.jointGates))
  }

  // Per-lane summary for direct notification
  /** @type {Map<string, string[]>} */
  const byLane = new Map()
  const pushLane = (lane, item) => {
    const list = byLane.get(lane) ?? []
    list.push(item)
    byLane.set(lane, list)
  }

  for (const m of data.merges) {
    if (m.status === 'conflict') {
      pushLane(m.ownerLane, `merge conflict on PR #${m.number} (\`${m.headRefName}\`): ${m.conflictFiles.join(', ')} [${m.conflictPairs.join('; ')}]`)
    } else if (m.status === 'fetch-error') {
      pushLane(m.ownerLane, `fetch error on PR #${m.number} (\`${m.headRefName}\`): ${m.detail ?? 'unknown'}`)
    }
  }
  for (const s of data.suites) {
    if (s.status !== 'FAIL') continue
    if (s.failures.length === 0) {
      pushLane('coordinator', `suite \`${s.id}\` failed (exit ${s.exitCode})`)
      continue
    }
    for (const f of s.failures) {
      pushLane(f.ownerLane, `\`${s.id}\`: ${f.testName} (\`${f.file}\`)`)
    }
  }

  lines.push('## Failures by Owning Lane', '')
  if (byLane.size === 0) {
    lines.push('None — all merges and suites passed.', '')
  } else {
    for (const lane of [...byLane.keys()].toSorted()) {
      const items = byLane.get(lane) ?? []
      lines.push(`### ${lane}`, '')
      for (const item of items) lines.push(`- ${item}`)
      lines.push('')
    }
  }

  return `${lines.join('\n')}`
}

/**
 * Executes the full Integration Candidate dry-run in a throwaway worktree under `artifacts/tmp`.
 *
 * @param {{
 *   repoRoot: string,
 *   baseRef?: string,
 *   outputPath?: string,
 *   prs?: readonly PrInfo[],
 *   checks?: ReadonlyArray<{ id: string, command: readonly string[], vitestSuite: string | null }>,
 *   installCommand?: readonly string[],
 *   skipInstall?: boolean,
 *   skipFetch?: boolean,
 *   gates?: boolean,
 *   jointGateSpecs?: typeof DIRECTIVE_10_JOINT_GATES,
 * }} opts
 */
export function runIcDryRun(opts) {
  const repoRoot = resolve(opts.repoRoot)
  const baseRef = opts.baseRef ?? 'origin/integration/m2'
  const rootBranchName = baseRef.replace(/^origin\//, '')
  const outputPath = opts.outputPath ? resolve(repoRoot, opts.outputPath) : join(repoRoot, 'docs/delivery/ic-dryrun.md')
  const checks = opts.checks ?? IC_DRYRUN_CHECKS
  const installCommand = opts.installCommand ?? ['corepack', 'pnpm', 'install', '--frozen-lockfile', '--prefer-offline']

  if (!opts.skipFetch) {
    const fetchBase = execCmd('git', ['fetch', '--no-tags', 'origin', rootBranchName], { cwd: repoRoot })
    if (fetchBase.status !== 0) {
      throw new Error(`git fetch origin ${rootBranchName} failed: ${fetchBase.stderr.trim()}`)
    }
  }

  const baseShaRes = execCmd('git', ['rev-parse', baseRef], { cwd: repoRoot })
  if (baseShaRes.status !== 0) {
    throw new Error(`git rev-parse ${baseRef} failed: ${baseShaRes.stderr.trim()}`)
  }
  const baseSha = baseShaRes.stdout.trim()

  const allPrs = opts.prs ?? fetchOpenPrs(repoRoot)
  const { ordered } = orderPrsForIntegration(allPrs, rootBranchName)

  const tmpRoot = join(repoRoot, 'artifacts/tmp')
  mkdirSync(tmpRoot, { recursive: true })
  const worktreeDir = join(tmpRoot, `ic-dryrun-${Date.now()}-${process.pid}`)

  const addRes = execCmd('git', ['worktree', 'add', '--detach', worktreeDir, baseSha], { cwd: repoRoot })
  if (addRes.status !== 0) {
    throw new Error(`git worktree add failed: ${addRes.stderr.trim()}`)
  }

  /** @type {Array<{ number: number, headRefName: string, baseRefName: string, headSha: string, ownerLane: string, status: 'merged' | 'conflict' | 'fetch-error', conflictFiles: string[], conflictPairs: string[], detail?: string }>} */
  const merges = []
  /** @type {Map<string, string[]>} */
  const fileTouchBranches = new Map()
  /** @type {Map<string, string>} */
  const mergedBranchSha = new Map()
  /** @type {Array<{ id: string, status: 'PASS' | 'FAIL' | 'NOT_RUN', exitCode: number | null, failures: Array<{ file: string, testName: string, ownerLane: string }> }>} */
  const suites = []
  let combinedHead = baseSha
  /** @type {string | null} */
  let installError = null
  /** @type {Array<{ id: string, name: string, status: 'PASS' | 'FAIL' | 'NOT_VERIFIED' | 'MISSING', suites: string[], evidence: string[] }> | undefined} */
  let jointGates = undefined
  /** @type {Map<string, import('./gates.mjs').VitestFileStat>} */
  const vitestFileStats = new Map()
  /** @type {Set<string>} */
  const executedSuites = new Set()
  /** @type {Set<string>} */
  const failedSuites = new Set()

  try {
    for (const pr of ordered) {
      const ownerLane = laneFromBranch(pr.headRefName)
      let targetSha = pr.headRefOid ?? ''

      if (!opts.skipFetch) {
        const fetched = execCmd('git', ['fetch', '--no-tags', 'origin', `refs/pull/${pr.number}/head`], { cwd: worktreeDir })
        if (fetched.status !== 0) {
          merges.push({
            number: pr.number,
            headRefName: pr.headRefName,
            baseRefName: pr.baseRefName,
            headSha: targetSha || 'unknown',
            ownerLane,
            status: 'fetch-error',
            conflictFiles: [],
            conflictPairs: [],
            detail: fetched.stderr.trim().split('\n')[0] || 'fetch failed',
          })
          continue
        }
        const fetchedSha = execCmd('git', ['rev-parse', 'FETCH_HEAD'], { cwd: worktreeDir }).stdout.trim()
        if (pr.headRefOid && fetchedSha !== pr.headRefOid) {
          merges.push({
            number: pr.number,
            headRefName: pr.headRefName,
            baseRefName: pr.baseRefName,
            headSha: fetchedSha,
            ownerLane,
            status: 'fetch-error',
            conflictFiles: [],
            conflictPairs: [],
            detail: `fetched refs/pull/${pr.number}/head (${fetchedSha.slice(0, 7)}) != listed headRefOid (${pr.headRefOid.slice(0, 7)})`,
          })
          continue
        }
        targetSha = fetchedSha
      } else if (!targetSha) {
        const rev = execCmd('git', ['rev-parse', pr.headRefName], { cwd: worktreeDir })
        if (rev.status !== 0) {
          merges.push({
            number: pr.number,
            headRefName: pr.headRefName,
            baseRefName: pr.baseRefName,
            headSha: 'unknown',
            ownerLane,
            status: 'fetch-error',
            conflictFiles: [],
            conflictPairs: [],
            detail: rev.stderr.trim().split('\n')[0] || 'ref not found',
          })
          continue
        }
        targetSha = rev.stdout.trim()
      }

      const preMergeHead = execCmd('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir }).stdout.trim()
      const mergeRes = execCmd(
        'git',
        [
          '-c', 'user.name=conductable-ic-dryrun',
          '-c', 'user.email=ic-dryrun@conductable.local',
          'merge', '--no-ff', '--no-edit', '-m', `ic-dryrun: merge #${pr.number} (${pr.headRefName})`,
          targetSha,
        ],
        { cwd: worktreeDir },
      )

      if (mergeRes.status === 0) {
        mergedBranchSha.set(pr.headRefName, targetSha)
        const changed = execCmd('git', ['diff', '--name-only', preMergeHead, 'HEAD'], { cwd: worktreeDir })
          .stdout.split('\n').map(s => s.trim()).filter(Boolean)
        for (const f of changed) {
          const list = fileTouchBranches.get(f) ?? []
          list.push(pr.headRefName)
          fileTouchBranches.set(f, list)
        }
        merges.push({
          number: pr.number,
          headRefName: pr.headRefName,
          baseRefName: pr.baseRefName,
          headSha: targetSha,
          ownerLane,
          status: 'merged',
          conflictFiles: [],
          conflictPairs: [],
        })
      } else {
        const conflictFiles = execCmd('git', ['diff', '--name-only', '--diff-filter=U'], { cwd: worktreeDir })
          .stdout.split('\n').map(s => s.trim()).filter(Boolean).toSorted()
        execCmd('git', ['merge', '--abort'], { cwd: worktreeDir })

        /** @type {Set<string>} */
        const candidates = new Set()
        for (const f of conflictFiles) {
          for (const prevBranch of fileTouchBranches.get(f) ?? []) candidates.add(prevBranch)
        }
        /** @type {Set<string>} */
        const confirmedPairs = new Set()
        for (const prevBranch of candidates) {
          const prevSha = mergedBranchSha.get(prevBranch)
          if (!prevSha) continue
          const treeCheck = execCmd('git', ['merge-tree', '--write-tree', prevSha, targetSha], { cwd: worktreeDir })
          if (treeCheck.status !== 0) {
            confirmedPairs.add(`${pr.headRefName} <-> ${prevBranch}`)
          }
        }
        if (confirmedPairs.size === 0) {
          confirmedPairs.add(
            candidates.size > 0
              ? `${pr.headRefName} <-> combined-tree`
              : `${pr.headRefName} <-> ${baseRef}`,
          )
        }

        merges.push({
          number: pr.number,
          headRefName: pr.headRefName,
          baseRefName: pr.baseRefName,
          headSha: targetSha,
          ownerLane,
          status: 'conflict',
          conflictFiles,
          conflictPairs: [...confirmedPairs].toSorted(),
        })
      }
    }

    combinedHead = execCmd('git', ['rev-parse', 'HEAD'], { cwd: worktreeDir }).stdout.trim()

    let installOk = true
    if (!opts.skipInstall && checks.length > 0) {
      const [installBin, ...installArgs] = installCommand
      const installRes = execCmd(installBin, installArgs, { cwd: worktreeDir })
      if (installRes.status !== 0) {
        installOk = false
        const firstLine = (installRes.stderr.trim() || installRes.stdout.trim()).split('\n')[0] || `exit ${installRes.status}`
        installError = `install failed (exit ${installRes.status}): ${firstLine}`
        suites.push({
          id: 'install',
          status: 'FAIL',
          exitCode: installRes.status,
          failures: [{ file: 'pnpm-lock.yaml', testName: installError, ownerLane: 'coordinator' }],
        })
        for (const check of checks) {
          suites.push({ id: check.id, status: 'NOT_RUN', exitCode: null, failures: [] })
        }
      }
    }

    if (installOk) {
      const isolatedTmp = join(worktreeDir, 'artifacts/tmp')
      mkdirSync(isolatedTmp, { recursive: true })
      const checkEnv = {
        ...process.env,
        DSH_HOME: join(isolatedTmp, 'dsh-home'),
        CODEX_HOME: join(isolatedTmp, 'codex-home'),
        CLAUDE_CONFIG_DIR: join(isolatedTmp, 'claude-home'),
      }

      for (const check of checks) {
        const [cmd, ...args] = check.command
        const res = execCmd(cmd, args, { cwd: worktreeDir, env: checkEnv })
        executedSuites.add(check.id)
        if (check.vitestSuite) {
          const reportPath = join(isolatedTmp, `vitest-${check.vitestSuite}.json`)
          for (const [k, v] of parseVitestFileStats(reportPath, worktreeDir, check.id)) {
            vitestFileStats.set(k, v)
          }
        }
        if (res.status === 0) {
          suites.push({ id: check.id, status: 'PASS', exitCode: 0, failures: [] })
        } else {
          failedSuites.add(check.id)
          /** @type {Array<{ file: string, testName: string, ownerLane: string }>} */
          let failures = []
          if (check.vitestSuite) {
            const reportPath = join(isolatedTmp, `vitest-${check.vitestSuite}.json`)
            failures = parseVitestFailures(reportPath, worktreeDir).map(f => ({
              ...f,
              ownerLane: ownerForFile(f.file, fileTouchBranches),
            }))
          }
          if (failures.length === 0) {
            const files = extractFilesFromOutput(`${res.stdout}\n${res.stderr}`)
            failures = files.map(file => ({
              file,
              testName: file,
              ownerLane: ownerForFile(file, fileTouchBranches),
            }))
          }
          suites.push({ id: check.id, status: 'FAIL', exitCode: res.status, failures })
        }
      }
    }

    if (opts.gates) {
      jointGates = evaluateJointGates({
        worktreeDir,
        fileStats: vitestFileStats,
        executedSuites,
        failedSuites,
        ...(opts.jointGateSpecs ? { gates: opts.jointGateSpecs } : {}),
      })
    }
  } finally {
    execCmd('git', ['worktree', 'remove', '--force', worktreeDir], { cwd: repoRoot })
    rmSync(worktreeDir, { recursive: true, force: true })
    execCmd('git', ['worktree', 'prune'], { cwd: repoRoot })
  }

  const reportData = { baseRef, baseSha, combinedHead, merges, suites, ...(jointGates ? { jointGates } : {}) }
  const markdown = renderDryRunReport(reportData)
  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(outputPath, markdown, 'utf8')

  return { ...reportData, outputPath, markdown, installError }
}
