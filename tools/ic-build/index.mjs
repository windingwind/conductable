/**
 * M2 Integration Candidate assembly tool (`tools/ic-build`).
 *
 * 1. Verifies `origin/integration/m2`'s latest push CI concluded `verify=SUCCESS` and
 *    `host=SUCCESS` with NO `host skipped` warning annotation across all annotation pages
 *    (refuses on missing/pending/failed runs, missing host job ID, or unreadable annotations).
 * 2. Computes diffstat and files present on `origin/main` but absent on `origin/integration/m2`.
 * 3. Generates public-safe `docs/delivery/M2-evidence.md` from `requirements/R01.yaml`..`R08.yaml`,
 *    `tools/evidence-index` (`artifacts/evidence/`), and trade-off rows from `docs/assumptions*.md`.
 * 4. Drafts the `ic/m2-<yyyymmdd>` -> `main` PR body (scope summary, gates table, evidence link,
 *    and D300b gate-change list since `origin/main`).
 * 5. In live mode, creates a single squash commit on `ic/m2-<yyyymmdd>` from `origin/main` with
 *    `origin/integration/m2`'s exact tree and pushes it (never opens the PR itself).
 *    In `--dry-run`, writes all outputs under `artifacts/tmp/ic/` and pushes nothing.
 *
 * Zero external dependencies; git/gh are injectable for deterministic unit testing.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { scanEvidenceDir } from '../evidence-index/index.mjs'
import { findHostSkippedReason } from '../merge-pr/batch.mjs'

const EXEC_TIMEOUT_MS = 30_000
const GATE_PATHS = [
  '.github/',
  'tests/pending-gates.json',
  'tests/suites.json',
  'tests/architecture/',
  'scripts/architecture/',
]

/** Patterns forbidden in public-safe delivery docs (`docs/delivery/M2-evidence.md`, PR body). */
const PUBLIC_LEAK_PATTERNS = [
  { label: 'macOS external volume path', re: /\/Volumes\/[^\s)`"']+/ },
  { label: 'macOS home path', re: /\/Users\/[^\s)`"']+/ },
  { label: 'Linux home path', re: /\/home\/[a-z0-9._-]+\//i },
  { label: 'internal session id', re: /\b[0-9a-f]{8}-\d{10}\b/ },
  { label: 'internal owner-directives reference', re: /owner-directives\//i },
  { label: 'internal directive section reference', re: /\bdirective\s*§\s*\d+/i },
  { label: 'internal PROCESS.md reference', re: /\bPROCESS\.md\b/ },
  { label: 'internal AUDIT file reference', re: /\bAUDIT-\d{8}\.md\b/ },
]

/**
 * Deterministic metadata for each R01–R08 acceptance test ID:
 * acceptance criterion summary, reproducible command, and default public-safe NOT_VERIFIED
 * reason when no release-candidate evidence manifest exists under `artifacts/evidence/`.
 */
export const ACCEPTANCE_TEST_META = {
  'PROV-01': {
    criterion: 'Real DSH provider session lifecycle, history, send/resume/interrupt, and approval round trip',
    command: 'pnpm test:smoke:dsh',
    defaultReason: 'no release-candidate manifest under artifacts/evidence/PROV-01/',
  },
  'PROV-02': {
    criterion: 'Real Codex provider active tool comms, session lifecycle, and approval round trip',
    command: 'pnpm test:smoke:codex',
    defaultReason: 'isolated test-home login pending (CONDUCTABLE_TEST_CODEX_HOME)',
  },
  'PROV-03': {
    criterion: 'Real Claude Code provider native config, tools, approvals, defer/resume, and restart',
    command: 'pnpm test:smoke:claude',
    defaultReason: 'no release-candidate manifest under artifacts/evidence/PROV-03/',
  },
  'ORG-01': {
    criterion: 'Participant identity, binding epochs, and acyclic scope management',
    command: 'pnpm test:contract',
    defaultReason: 'covered by deterministic contract suite; no artifacts/evidence/ORG-01/ manifest',
  },
  'ORG-02': {
    criterion: 'Independent reporting routes, deterministic resolution order, and dead-letter handling',
    command: 'pnpm test:contract',
    defaultReason: 'covered by deterministic contract suite; no artifacts/evidence/ORG-02/ manifest',
  },
  'ORG-03': {
    criterion: 'Default personal organization creation and cross-group membership',
    command: 'pnpm test:contract',
    defaultReason: 'covered by deterministic contract suite; no artifacts/evidence/ORG-03/ manifest',
  },
  'AUTH-01': {
    criterion: 'Default-deny grants, explicit delegation, and temporary grant expiry',
    command: 'pnpm test:security',
    defaultReason: 'covered by deterministic security suite; no artifacts/evidence/AUTH-01/ manifest',
  },
  'AUTH-02': {
    criterion: 'Group/endpoint impersonation and revoked-binding rejection',
    command: 'pnpm test:security',
    defaultReason: 'covered by deterministic security suite; channel ingress pending wave-2',
  },
  'AUTH-03': {
    criterion: 'Standalone owner-only fail-closed policy when organization authority is absent',
    command: 'pnpm test:security',
    defaultReason: 'covered by deterministic security suite; no artifacts/evidence/AUTH-03/ manifest',
  },
  'MSG-01': {
    criterion: 'Authenticated direct messaging with durable inbox/outbox and delivery states',
    command: 'pnpm test:contract',
    defaultReason: 'covered by deterministic contract suite; no artifacts/evidence/MSG-01/ manifest',
  },
  'MSG-02': {
    criterion: 'Wakeup batching, cooldown, hop limit, budget, and IN_DOUBT reconciliation',
    command: 'pnpm test:contract',
    defaultReason: 'covered by deterministic contract suite; no artifacts/evidence/MSG-02/ manifest',
  },
  'MSG-03': {
    criterion: 'Three-harness active communication ring (DSH <-> Codex <-> Claude) without conductor relay',
    command: 'pnpm test:probes',
    defaultReason: 'isolated test-home login pending (Codex/Claude live credentials)',
  },
  'TASK-01': {
    criterion: 'Distinct Task, Assignment, Run, Attempt, and Turn lifecycle',
    command: 'pnpm test:contract',
    defaultReason: 'wave-2 scope (packages/coordination stubbed in M2)',
  },
  'TASK-02': {
    criterion: 'Exclusive atomic CAS claim and collaborative assignments with active lease',
    command: 'pnpm test:contract',
    defaultReason: 'wave-2 scope (packages/coordination stubbed in M2)',
  },
  'TASK-03': {
    criterion: 'Explicit task completion with evidence and scoped cross-team task grants',
    command: 'pnpm test:contract',
    defaultReason: 'wave-2 scope (packages/coordination stubbed in M2)',
  },
  'DEC-01': {
    criterion: 'Nested ordinary DSH session conductors with serial escalation keeping original Decision ID',
    command: 'pnpm test:contract',
    defaultReason: 'wave-2 scope (packages/conductor stubbed in M2)',
  },
  'DEC-02': {
    criterion: 'Multiple human decision makers routed by domain with revision CAS',
    command: 'pnpm test:contract',
    defaultReason: 'wave-2 scope (packages/coordination and packages/conductor stubbed in M2)',
  },
  'DEC-03': {
    criterion: 'Decision bound to live native request ID, action digest, and session generation',
    command: 'pnpm test:contract',
    defaultReason: 'wave-2 scope (packages/coordination stubbed in M2)',
  },
  'EXT-01': {
    criterion: 'Independent external provider and policy example packages over api-v1',
    command: 'pnpm test:compat',
    defaultReason: 'wave-2/R1 scope (examples/provider and examples/policy scaffolds in M2)',
  },
  'EXT-02': {
    criterion: 'Independent external custom client example over authorized remote surface',
    command: 'pnpm test:compat',
    defaultReason: 'wave-2/R1 scope (examples/custom-client scaffold in M2)',
  },
  'COMP-01': {
    criterion: 'Host support matrix and api-v1 public/browser consumer compatibility gate',
    command: 'pnpm test:compat',
    defaultReason: 'covered by deterministic compat suite; no artifacts/evidence/COMP-01/ manifest',
  },
  'COMP-02': {
    criterion: 'Frozen RC tarball compatibility without recompilation',
    command: 'pnpm test:compat',
    defaultReason: 'awaiting first frozen RC candidate tarballs (R1 gate)',
  },
  'COMP-03': {
    criterion: 'API-range negotiation rejects incompatible versions cleanly',
    command: 'pnpm test:compat',
    defaultReason: 'covered by deterministic compat suite; no artifacts/evidence/COMP-03/ manifest',
  },
  'REC-01': {
    criterion: 'Real DSH host restart recovery order, generation fencing, and stale-approval expiration',
    command: 'pnpm test:host',
    defaultReason: 'no release-candidate manifest under artifacts/evidence/REC-01/',
  },
  'REC-02': {
    criterion: 'Pre-migration SQLite backup, crash injection, and IN_DOUBT no-blind-resend',
    command: 'pnpm test:host',
    defaultReason: 'no release-candidate manifest under artifacts/evidence/REC-02/',
  },
  'INSTALL-01': {
    criterion: 'Clean-profile pack, install, activation, upgrade, and rollback on pinned DSH host',
    command: 'pnpm test:install',
    defaultReason: 'no release-candidate manifest under artifacts/evidence/INSTALL-01/',
  },
  'E01': {
    criterion: 'Provider install/reload/uninstall isolation without stopping other owners sessions',
    command: 'pnpm test:e2e:fake',
    defaultReason: 'real three-provider E01 run pending R1 acceptance',
  },
  'E02': {
    criterion: 'End-to-end active multi-harness communication without conductor relay',
    command: 'pnpm test:e2e:fake',
    defaultReason: 'real three-provider E02 run pending live test-home credentials',
  },
  'E03': {
    criterion: 'End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting',
    command: 'pnpm test:e2e:fake',
    defaultReason: 'wave-2/R1 E03 scenario pending coordination package',
  },
  'E04': {
    criterion: 'End-to-end nested conductor escalation and two-human approval routing',
    command: 'pnpm test:e2e:fake',
    defaultReason: 'wave-2/R1 E04 scenario pending conductor and channel packages',
  },
  'E04-channels': {
    criterion: 'Real Telegram and Discord channel adapters with two distinct human identities',
    command: 'pnpm test:smoke:channels',
    defaultReason: 'wave-2/R1 scope (channel adapters stubbed; dedicated test bots pending)',
  },
  'E05': {
    criterion: 'End-to-end host/provider crash recovery and safe reconciliation',
    command: 'pnpm test:e2e:fake',
    defaultReason: 'deterministic E05 matrix in e2e suite; real-host R1 run pending',
  },
  'E06': {
    criterion: 'Personal and team organization templates with preserved user configuration',
    command: 'pnpm test:e2e:fake',
    defaultReason: 'wave-2/R1 scope (templates and UI stubbed in M2)',
  },
  'E07': {
    criterion: 'Independent extension compatibility and API-range rejection across upgrades',
    command: 'pnpm test:compat',
    defaultReason: 'awaiting first frozen RC candidate tarballs (R1 gate)',
  },
}

/**
 * Formats a UTC date as `YYYYMMDD`.
 * @param {Date} [date]
 * @returns {string}
 */
export function formatUtcDateStamp(date = new Date()) {
  const y = String(date.getUTCFullYear())
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  return `${y}${m}${d}`
}

/**
 * Scans public-facing text for forbidden local paths, session IDs, or internal doc citations.
 * @param {string} text
 * @returns {string[]} list of violation descriptions (empty if clean)
 */
export function findPublicSafetyViolations(text) {
  const violations = []
  for (const { label, re } of PUBLIC_LEAK_PATTERNS) {
    const match = re.exec(text)
    if (match) {
      violations.push(`${label}: "${match[0]}"`)
    }
  }
  return violations
}

/**
 * Neutralizes internal-only parenthetical references from assumption/trade-off text
 * so generated public docs never leak internal directives or local paths.
 * @param {string} text
 * @returns {string}
 */
export function sanitizePublicText(text) {
  return String(text ?? '')
    .replace(/\(\s*directive\s*§\s*\d+[^)]*\)/gi, '(project policy)')
    .replace(/\bforbidden by directive\s*§\s*\d+/gi, 'forbidden by project evidence policy')
    .replace(/\bdirective\s*§\s*\d+/gi, 'project policy')
    .replace(/\bPROCESS\.md\s*§?\s*\d*/g, 'owner decision D303')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Parses `requirements/R01.yaml`..`R08.yaml` with zero external dependencies.
 * Extracts `id`, `title`, and `acceptance_tests` array from each file.
 * @param {string} requirementsDir
 * @returns {Array<{ id: string, title: string, acceptanceTests: string[] }>}
 */
export function parseRequirementsDir(requirementsDir) {
  if (!existsSync(requirementsDir)) return []
  const files = readdirSync(requirementsDir)
    .filter((f) => /^R\d+\.ya?ml$/i.test(f))
    .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  const requirements = []
  for (const file of files) {
    const raw = readFileSync(join(requirementsDir, file), 'utf8')
    const idMatch = /^id:\s*([A-Za-z0-9_-]+)/m.exec(raw)
    const titleMatch = /^title:\s*"?([^"\n]+)"?/m.exec(raw)
    const testsMatch = /^acceptance_tests:\s*\[([^\]]*)\]/m.exec(raw)
    const id = idMatch?.[1]?.trim() ?? file.replace(/\.ya?ml$/i, '')
    const title = titleMatch?.[1]?.trim() ?? id
    const acceptanceTests = testsMatch?.[1]
      ? testsMatch[1]
          .split(',')
          .map((s) => s.trim().replace(/^["']|["']$/g, ''))
          .filter(Boolean)
      : []
    requirements.push({ id, title, acceptanceTests })
  }
  return requirements
}

/**
 * Splits a Markdown table row into cells while ignoring `|` inside backtick code spans
 * or escaped as `\|`.
 * @param {string} line
 * @returns {string[]}
 */
function splitMarkdownTableRow(line) {
  const inner = line.slice(1, line.endsWith('|') ? -1 : undefined)
  const cells = []
  let current = ''
  let inCode = false
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (ch === '\\' && inner[i + 1] === '|') {
      current += '|'
      i += 1
      continue
    }
    if (ch === '`') {
      inCode = !inCode
      current += ch
      continue
    }
    if (ch === '|' && !inCode) {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += ch
  }
  cells.push(current.trim())
  return cells
}

/**
 * Extracts all rows from `## Trade-offs` / `## Trade-offs taken` tables across
 * `docs/assumptions.md` and `docs/assumptions/*.md`.
 * @param {string} repoRoot
 * @returns {Array<{ id: string, tradeOff: string, alternativeRejected: string, source: string }>}
 */
export function parseTradeOffsFromAssumptions(repoRoot) {
  const candidates = []
  const mainFile = join(repoRoot, 'docs/assumptions.md')
  if (existsSync(mainFile)) candidates.push({ abs: mainFile, rel: 'docs/assumptions.md' })

  const laneDir = join(repoRoot, 'docs/assumptions')
  if (existsSync(laneDir)) {
    const laneFiles = readdirSync(laneDir)
      .filter((f) => f.endsWith('.md'))
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const f of laneFiles) {
      candidates.push({ abs: join(laneDir, f), rel: `docs/assumptions/${f}` })
    }
  }

  const rows = []
  for (const { abs, rel } of candidates) {
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/)
    let inTradeOffs = false
    for (const rawLine of lines) {
      const line = rawLine.trim()
      if (/^##\s+/.test(line)) {
        inTradeOffs = /^##\s+Trade-offs\b/i.test(line)
        continue
      }
      if (!inTradeOffs) continue
      if (!line.startsWith('|')) continue
      const cells = splitMarkdownTableRow(line)
      if (cells.length < 3) continue
      const [id, tradeOff, alternativeRejected] = cells
      if (!id || id.toLowerCase() === 'id' || /^-+$/.test(id)) continue
      rows.push({
        id: sanitizePublicText(id),
        tradeOff: sanitizePublicText(tradeOff ?? ''),
        alternativeRejected: sanitizePublicText(alternativeRejected ?? ''),
        source: rel,
      })
    }
  }
  return rows
}

/**
 * Reads an optional human-readable reason from an evidence manifest file if present.
 * @param {string} repoRoot
 * @param {string} manifestRelPath
 * @returns {string | null}
 */
function readManifestReason(repoRoot, manifestRelPath) {
  const abs = resolve(repoRoot, manifestRelPath)
  if (!existsSync(abs)) return null
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8'))
    for (const candidate of [
      parsed?.reason,
      parsed?.actual?.reason,
      parsed?.actual?.note,
      parsed?.notes,
      parsed?.blocker,
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return sanitizePublicText(candidate)
      }
    }
  } catch {
    // Ignore parse error; scanEvidenceDir already validated the manifest.
  }
  return null
}

/**
 * Generates public-safe `docs/delivery/M2-evidence.md` from requirements, evidence-index,
 * and trade-offs from `docs/assumptions*.md`.
 * @param {{
 *   repoRoot: string,
 *   evidenceDir?: string,
 *   candidateSha?: string,
 *   candidateBranch?: string,
 * }} opts
 * @returns {{ markdown: string, counts: Record<string, number>, rowCount: number, tradeOffCount: number }}
 */
export function generateM2Evidence({
  repoRoot,
  evidenceDir = join(repoRoot, 'artifacts/evidence'),
  candidateSha = 'unknown',
  candidateBranch = 'integration/m2',
}) {
  const requirements = parseRequirementsDir(join(repoRoot, 'requirements'))
  const { entries, violations } = scanEvidenceDir(evidenceDir, 'artifacts/evidence')
  if (violations.length > 0) {
    throw new Error(`Evidence validation failed (${violations.length} violation(s)):\n- ${violations.join('\n- ')}`)
  }
  const byTestId = new Map(entries.map((e) => [e.testId, e]))
  const tradeOffs = parseTradeOffsFromAssumptions(repoRoot)

  const counts = { PASS: 0, NOT_VERIFIED: 0, FAIL: 0, BLOCKED: 0, NOT_APPLICABLE: 0 }
  let rowCount = 0

  const lines = [
    '# M2 Integration Candidate — Acceptance Evidence',
    '',
    `Generated deterministically by \`node tools/ic-build/cli.mjs\` for \`${escapeCell(candidateBranch)}\` (\`${escapeCell(candidateSha.slice(0, 7))}\`).`,
    '',
    '- Evidence index: [evidence-index.md](evidence-index.md)',
    '- Status vocabulary: `PASS` | `FAIL` | `BLOCKED` | `NOT_VERIFIED` | `NOT_APPLICABLE`',
    '- Missing credentials or unrun release-candidate manifests are recorded as `NOT_VERIFIED` with their reason, never `PASS`.',
    '',
  ]

  for (const req of requirements) {
    lines.push(`## ${req.id}: ${req.title}`)
    lines.push('')
    lines.push('| Acceptance Criterion | Test ID | Command | Latest Artifact | Status | Notes / Reason |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const testId of req.acceptanceTests) {
      const meta = ACCEPTANCE_TEST_META[testId] ?? {
        criterion: `${req.id} acceptance check (${testId})`,
        command: 'pnpm test',
        defaultReason: `no release-candidate manifest under artifacts/evidence/${testId}/`,
      }
      const evidence = byTestId.get(testId)
      const status = evidence?.status ?? 'NOT_VERIFIED'
      counts[status] = (counts[status] ?? 0) + 1
      rowCount += 1

      const artifactCell = evidence ? `\`${escapeCell(evidence.path)}\`` : '—'
      let note = ''
      if (status === 'PASS') {
        note = evidence ? `run \`${escapeCell(evidence.latestRun)}\` (${escapeCell(evidence.commit)})` : 'verified'
      } else {
        const manifestReason = evidence ? readManifestReason(repoRoot, evidence.path) : null
        note = manifestReason ?? meta.defaultReason
      }
      lines.push(
        `| ${escapeCell(meta.criterion)} | \`${escapeCell(testId)}\` | \`${escapeCell(meta.command)}\` | ${artifactCell} | \`${escapeCell(status)}\` | ${escapeCell(note)} |`,
      )
    }
    lines.push('')
  }

  lines.push('## Known limits')
  lines.push('')
  lines.push('Trade-offs recorded in `docs/assumptions.md` and `docs/assumptions/L*.md`:')
  lines.push('')
  lines.push('| ID | Trade-off / Known Limit | Alternative Rejected | Source |')
  lines.push('| --- | --- | --- | --- |')
  if (tradeOffs.length === 0) {
    lines.push('| _none_ | — | — | — |')
  } else {
    for (const t of tradeOffs) {
      lines.push(
        `| \`${escapeCell(t.id)}\` | ${escapeCell(t.tradeOff)} | ${escapeCell(t.alternativeRejected)} | \`${escapeCell(t.source)}\` |`,
      )
    }
  }
  lines.push('')

  const markdown = lines.join('\n')
  const leakViolations = findPublicSafetyViolations(markdown)
  if (leakViolations.length > 0) {
    throw new Error(
      `Public-safety check failed for docs/delivery/M2-evidence.md:\n- ${leakViolations.join('\n- ')}`,
    )
  }

  return { markdown, counts, rowCount, tradeOffCount: tradeOffs.length }
}

/**
 * Renders the draft PR body for `ic/m2-<yyyymmdd>` -> `main`.
 * @param {{
 *   icBranch: string,
 *   mainBranch: string,
 *   integrationBranch: string,
 *   mainSha: string,
 *   integrationSha: string,
 *   ciRunId: number | string,
 *   diffstat: string,
 *   removedFromMain: readonly string[],
 *   suites: Record<string, readonly string[]>,
 *   pendingGates: readonly string[],
 *   evidenceCounts: Record<string, number>,
 *   gateChanges: readonly { sha: string, prNumber: string | null, subject: string }[],
 * }} data
 * @returns {string}
 */
export function renderIcPrBody(data) {
  const shortMain = data.mainSha.slice(0, 7)
  const shortInt = data.integrationSha.slice(0, 7)
  const pendingSet = new Set(data.pendingGates)

  const lines = [
    `# M2 Integration Candidate (\`${data.icBranch}\` -> \`${data.mainBranch}\`)`,
    '',
    '## Scope summary',
    '',
    `- **Base:** \`${data.mainBranch}\` (\`${shortMain}\`)`,
    `- **Source tree:** \`${data.integrationBranch}\` (\`${shortInt}\`) assembled as a single squash commit on \`${data.icBranch}\``,
    `- **Verified integration push CI:** run \`${data.ciRunId}\` — \`verify=SUCCESS\`, \`host=SUCCESS\` (real DSH host ran; no \`host skipped\` annotation)`,
    `- **Files removed from \`${data.mainBranch}\`:** ${data.removedFromMain.length === 0 ? 'none' : `${data.removedFromMain.length} file(s)`}`,
    '',
  ]

  if (data.removedFromMain.length > 0) {
    lines.push('<details>')
    lines.push(`<summary>Files present on <code>${data.mainBranch}</code> but absent on <code>${data.integrationBranch}</code> (${data.removedFromMain.length})</summary>`)
    lines.push('')
    for (const file of data.removedFromMain) {
      lines.push(`- \`${file}\``)
    }
    lines.push('')
    lines.push('</details>')
    lines.push('')
  }

  lines.push('## Gates table')
  lines.push('')
  lines.push('| Gate / Suite | Patterns | Pending (`tests/pending-gates.json`) | Integration CI Status |')
  lines.push('| --- | --- | --- | --- |')
  lines.push(`| \`verify\` (cloud CI) | lint, typecheck, build, unit, contract, integration, security, e2e, compat, pack, secret-scan, api-diff | no | \`PASS\` (run \`${data.ciRunId}\`) |`)
  lines.push(`| \`host\` (GitHub macOS, real DSH) | \`tests/host/**/*.test.ts\` | no | \`PASS\` (run \`${data.ciRunId}\`, real DSH) |`)
  for (const suiteName of Object.keys(data.suites).toSorted()) {
    const patterns = (data.suites[suiteName] ?? []).map((p) => `\`${p}\``).join(', ')
    const isPending = pendingSet.has(suiteName)
    lines.push(
      `| \`${suiteName}\` | ${patterns || '—'} | ${isPending ? 'YES' : 'no'} | ${isPending ? '`NOT_VERIFIED`' : '`ACTIVE`'} |`,
    )
  }
  lines.push('')

  lines.push('## Evidence')
  lines.push('')
  lines.push('- Acceptance matrix: [`docs/delivery/M2-evidence.md`](docs/delivery/M2-evidence.md)')
  lines.push('- Evidence index: [`docs/delivery/evidence-index.md`](docs/delivery/evidence-index.md)')
  lines.push(
    `- Requirement row counts: \`PASS=${data.evidenceCounts.PASS ?? 0}\`, \`NOT_VERIFIED=${data.evidenceCounts.NOT_VERIFIED ?? 0}\`, \`FAIL=${data.evidenceCounts.FAIL ?? 0}\`, \`BLOCKED=${data.evidenceCounts.BLOCKED ?? 0}\``,
  )
  lines.push('')

  lines.push('## Gate changes since `main` (owner decision D300b audit list)')
  lines.push('')
  lines.push(
    'Every commit touching `.github/`, `tests/pending-gates.json`, `tests/suites.json`, `tests/architecture/`, or `scripts/architecture/` between `origin/main` and `origin/integration/m2` for post-merge audit:',
  )
  lines.push('')
  lines.push('| PR | Commit | Summary |')
  lines.push('| --- | --- | --- |')
  if (data.gateChanges.length === 0) {
    lines.push('| _none_ | — | No gate files changed since `main` |')
  } else {
    for (const change of data.gateChanges) {
      const prCell = change.prNumber ? `#${change.prNumber}` : '—'
      lines.push(`| ${prCell} | \`${change.sha.slice(0, 7)}\` | ${escapeCell(change.subject)} |`)
    }
  }
  lines.push('')

  const markdown = lines.join('\n')
  const leakViolations = findPublicSafetyViolations(markdown)
  if (leakViolations.length > 0) {
    throw new Error(`Public-safety check failed for IC PR body:\n- ${leakViolations.join('\n- ')}`)
  }
  return markdown
}

/**
 * Parses `git log --format=%H%x09%s` lines into structured gate-change entries.
 * @param {string} rawLog
 * @returns {Array<{ sha: string, prNumber: string | null, subject: string }>}
 */
export function parseGateChangeLog(rawLog) {
  const out = []
  const seen = new Set()
  for (const rawLine of String(rawLog ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const tabIdx = line.indexOf('\t')
    if (tabIdx <= 0) continue
    const sha = line.slice(0, tabIdx).trim()
    const subject = sanitizePublicText(line.slice(tabIdx + 1).trim())
    if (!sha || seen.has(sha)) continue
    seen.add(sha)
    const prMatch = /\(#(\d+)\)/.exec(subject) ?? /#(\d+)\b/.exec(subject)
    out.push({ sha, prNumber: prMatch?.[1] ?? null, subject })
  }
  return out
}

/** @param {readonly string[]} args @param {string} cwd */
function runGit(args, cwd) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: EXEC_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

/**
 * Creates the live git/gh adapter for `tools/ic-build`.
 * @param {{ repo: string, repoRoot: string }} opts
 */
export function createLiveIcAdapter({ repo, repoRoot }) {
  return {
    fetchBranches(mainBranch, integrationBranch) {
      const res = runGit(['fetch', '--no-tags', '--quiet', 'origin', mainBranch, integrationBranch], repoRoot)
      if (res.status !== 0) {
        throw new Error(`git fetch origin ${mainBranch} ${integrationBranch} failed: ${res.stderr.trim()}`)
      }
    },
    revParse(ref) {
      const res = runGit(['rev-parse', ref], repoRoot)
      if (res.status !== 0) throw new Error(`git rev-parse ${ref} failed: ${res.stderr.trim()}`)
      return res.stdout.trim()
    },
    diffStat(fromRef, toRef) {
      const res = runGit(['diff', '--stat', `${fromRef}..${toRef}`], repoRoot)
      if (res.status !== 0) throw new Error(`git diff --stat ${fromRef}..${toRef} failed: ${res.stderr.trim()}`)
      return res.stdout.trimEnd()
    },
    listRemovedFromBase(fromRef, toRef) {
      const res = runGit(['diff', '--name-only', '--diff-filter=D', `${fromRef}..${toRef}`], repoRoot)
      if (res.status !== 0) {
        throw new Error(`git diff --diff-filter=D ${fromRef}..${toRef} failed: ${res.stderr.trim()}`)
      }
      return res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .toSorted()
    },
    listGateChangeCommits(fromRef, toRef) {
      const res = runGit(
        ['log', '--format=%H\t%s', `${fromRef}..${toRef}`, '--', ...GATE_PATHS],
        repoRoot,
      )
      if (res.status !== 0) throw new Error(`git log gate changes failed: ${res.stderr.trim()}`)
      return parseGateChangeLog(res.stdout)
    },
    /**
     * Verifies `integrationBranch`'s latest push CI at `integrationSha` concluded with
     * `verify=SUCCESS` and `host=SUCCESS` and NO `host skipped` warning annotation.
     * Fails closed on missing run, non-SUCCESS job, missing `host` databaseId, or API errors.
     */
    verifyIntegrationPushCi({ integrationBranch, integrationSha }) {
      const listRaw = execFileSync(
        'gh',
        [
          'run',
          'list',
          '--repo',
          repo,
          '--branch',
          integrationBranch,
          '--event',
          'push',
          '--limit',
          '10',
          '--json',
          'databaseId,headSha,status,conclusion',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      const runs = JSON.parse(listRaw)
      const run = Array.isArray(runs) ? runs.find((r) => r.headSha === integrationSha) : null
      if (!run) {
        return {
          ok: false,
          reason: `no push CI workflow run found on ${integrationBranch} for ${integrationSha.slice(0, 7)}`,
        }
      }
      const viewRaw = execFileSync(
        'gh',
        ['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'status,conclusion,jobs'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
      )
      const details = JSON.parse(viewRaw)
      const runStatus = String(details.status ?? '').toLowerCase()
      const runConclusion = String(details.conclusion ?? '').toUpperCase()
      if (runStatus !== 'completed' || runConclusion !== 'SUCCESS') {
        return {
          ok: false,
          reason: `latest push CI run ${run.databaseId} on ${integrationSha.slice(0, 7)} is ${runStatus}/${runConclusion || 'PENDING'} (requires completed/SUCCESS)`,
        }
      }
      const jobs = Array.isArray(details.jobs) ? details.jobs : []
      const verifyJob = jobs.find((j) => String(j.name ?? '') === 'verify')
      const hostJob = jobs.find((j) => String(j.name ?? '') === 'host')
      if (!verifyJob || String(verifyJob.conclusion ?? '').toUpperCase() !== 'SUCCESS') {
        return {
          ok: false,
          reason: `verify job on run ${run.databaseId} is ${verifyJob?.conclusion ?? 'MISSING'} (requires SUCCESS)`,
        }
      }
      if (!hostJob || String(hostJob.conclusion ?? '').toUpperCase() !== 'SUCCESS') {
        return {
          ok: false,
          reason: `host job on run ${run.databaseId} is ${hostJob?.conclusion ?? 'MISSING'} (requires SUCCESS)`,
        }
      }
      const hostJobId = Number(hostJob.databaseId ?? 0)
      if (!Number.isInteger(hostJobId) || hostJobId <= 0) {
        return {
          ok: false,
          reason: `host job databaseId missing on run ${run.databaseId} (cannot verify host annotations; NOT_VERIFIED)`,
        }
      }
      let annotations = []
      try {
        const annRaw = execFileSync(
          'gh',
          ['api', '--paginate', '--slurp', `repos/${repo}/check-runs/${hostJobId}/annotations`],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: EXEC_TIMEOUT_MS },
        )
        const parsed = JSON.parse(annRaw)
        annotations = Array.isArray(parsed) ? parsed.flat(Infinity) : []
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return {
          ok: false,
          reason: `unable to read host check-run annotations on run ${run.databaseId} (NOT_VERIFIED): ${msg}`,
        }
      }
      const skippedReason = findHostSkippedReason(annotations)
      if (skippedReason) {
        return {
          ok: false,
          reason: `host job on run ${run.databaseId} was SKIPPED (NOT_VERIFIED): ${skippedReason}`,
        }
      }
      return { ok: true, runId: run.databaseId }
    },
    /**
     * Creates a single squash commit on top of `mainSha` with `integrationTreeSha`
     * and updates local branch `icBranch`, then pushes `origin <icBranch>`.
     */
    createAndPushSquashBranch({ icBranch, mainSha, integrationTreeSha, commitMessage }) {
      const commitRes = runGit(['commit-tree', integrationTreeSha, '-p', mainSha, '-m', commitMessage], repoRoot)
      if (commitRes.status !== 0) {
        throw new Error(`git commit-tree failed: ${commitRes.stderr.trim()}`)
      }
      const squashSha = commitRes.stdout.trim()
      const refRes = runGit(['update-ref', `refs/heads/${icBranch}`, squashSha], repoRoot)
      if (refRes.status !== 0) {
        throw new Error(`git update-ref refs/heads/${icBranch} failed: ${refRes.stderr.trim()}`)
      }
      const pushRes = runGit(['push', 'origin', `${squashSha}:refs/heads/${icBranch}`], repoRoot)
      if (pushRes.status !== 0) {
        throw new Error(`git push origin ${icBranch} failed: ${pushRes.stderr.trim()}`)
      }
      return squashSha
    },
  }
}

/**
 * Runs the M2 Integration Candidate assembly workflow.
 * @param {{
 *   repo?: string,
 *   repoRoot?: string,
 *   mainBranch?: string,
 *   integrationBranch?: string,
 *   dateStamp?: string,
 *   dryRun?: boolean,
 *   writeEvidence?: boolean,
 *   outDir?: string,
 *   evidenceDir?: string,
 *   adapter?: ReturnType<typeof createLiveIcAdapter>,
 * }} [options]
 */
export function runIcBuild(options = {}) {
  const repo = options.repo ?? 'windingwind/conductable'
  const repoRoot = resolve(options.repoRoot ?? process.cwd())
  const mainBranch = options.mainBranch ?? 'main'
  const integrationBranch = options.integrationBranch ?? 'integration/m2'
  const dateStamp = options.dateStamp ?? formatUtcDateStamp()
  if (!/^\d{8}$/.test(dateStamp)) {
    throw new RangeError(`Invalid dateStamp "${dateStamp}" (expected YYYYMMDD)`)
  }
  const dryRun = options.dryRun === true
  const writeEvidence = options.writeEvidence === true
  const outDir = resolve(options.outDir ?? join(repoRoot, 'artifacts/tmp/ic'))
  const evidenceDir = resolve(options.evidenceDir ?? join(repoRoot, 'artifacts/evidence'))
  const icBranch = `ic/m2-${dateStamp}`

  const adapter = options.adapter ?? createLiveIcAdapter({ repo, repoRoot })
  adapter.fetchBranches(mainBranch, integrationBranch)

  const mainRef = `origin/${mainBranch}`
  const integrationRef = `origin/${integrationBranch}`
  const mainSha = adapter.revParse(mainRef)
  const integrationSha = adapter.revParse(integrationRef)
  const integrationTreeSha = adapter.revParse(`${integrationRef}^{tree}`)

  const ci = adapter.verifyIntegrationPushCi({ integrationBranch, integrationSha })
  if (!ci.ok) {
    return {
      ok: false,
      dryRun,
      icBranch,
      mainSha,
      integrationSha,
      message: `refusing IC assembly: ${ci.reason}`,
    }
  }

  const diffstat = adapter.diffStat(mainRef, integrationRef)
  const removedFromMain = adapter.listRemovedFromBase(mainRef, integrationRef)
  const gateChanges = adapter.listGateChangeCommits(mainRef, integrationRef)

  const suitesPath = join(repoRoot, 'tests/suites.json')
  const pendingPath = join(repoRoot, 'tests/pending-gates.json')
  const suites = existsSync(suitesPath) ? JSON.parse(readFileSync(suitesPath, 'utf8')) : {}
  const pendingGates = existsSync(pendingPath) ? JSON.parse(readFileSync(pendingPath, 'utf8')) : []

  const evidence = generateM2Evidence({
    repoRoot,
    evidenceDir,
    candidateSha: integrationSha,
    candidateBranch: integrationBranch,
  })

  const prBody = renderIcPrBody({
    icBranch,
    mainBranch,
    integrationBranch,
    mainSha,
    integrationSha,
    ciRunId: ci.runId,
    diffstat,
    removedFromMain,
    suites,
    pendingGates,
    evidenceCounts: evidence.counts,
    gateChanges,
  })

  mkdirSync(outDir, { recursive: true })
  const evidenceOutPath = join(outDir, 'M2-evidence.md')
  const prBodyOutPath = join(outDir, 'pr-body.md')
  const diffstatOutPath = join(outDir, 'diffstat.txt')
  const removedOutPath = join(outDir, 'removed-from-main.txt')
  const summaryOutPath = join(outDir, 'ic-summary.json')

  writeFileSync(evidenceOutPath, evidence.markdown, 'utf8')
  writeFileSync(prBodyOutPath, prBody, 'utf8')
  writeFileSync(diffstatOutPath, `${diffstat}\n`, 'utf8')
  writeFileSync(removedOutPath, removedFromMain.length > 0 ? `${removedFromMain.join('\n')}\n` : '', 'utf8')

  if (writeEvidence && !dryRun) {
    const trackedEvidencePath = join(repoRoot, 'docs/delivery/M2-evidence.md')
    mkdirSync(dirname(trackedEvidencePath), { recursive: true })
    writeFileSync(trackedEvidencePath, evidence.markdown, 'utf8')
  }

  let squashSha = null
  if (!dryRun) {
    const commitMessage = `chore(ic): M2 Integration Candidate (${icBranch} from ${integrationBranch}@${integrationSha.slice(0, 7)})`
    squashSha = adapter.createAndPushSquashBranch({
      icBranch,
      mainSha,
      integrationTreeSha,
      commitMessage,
    })
  }

  const summary = {
    ok: true,
    dryRun,
    icBranch,
    mainSha,
    integrationSha,
    integrationTreeSha,
    squashSha,
    ciRunId: ci.runId,
    removedFromMain,
    gateChangeCount: gateChanges.length,
    evidenceCounts: evidence.counts,
    outputs: {
      evidence: evidenceOutPath,
      prBody: prBodyOutPath,
      diffstat: diffstatOutPath,
      removedFromMain: removedOutPath,
      summary: summaryOutPath,
    },
  }
  writeFileSync(summaryOutPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8')

  return {
    ...summary,
    diffstat,
    gateChanges,
    evidenceMarkdown: evidence.markdown,
    prBody,
    message: dryRun
      ? `dry-run OK: verified ${integrationBranch}@${integrationSha.slice(0, 7)} (CI run ${ci.runId}), wrote artifacts under ${outDir} (nothing pushed)`
      : `created and pushed ${icBranch} (${squashSha?.slice(0, 7)}) from ${mainBranch}@${mainSha.slice(0, 7)} with ${integrationBranch}@${integrationSha.slice(0, 7)} tree`,
  }
}

/** @param {string} value @returns {string} */
function escapeCell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ')
}
