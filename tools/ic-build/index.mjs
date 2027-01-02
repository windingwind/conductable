/**
 * M2 Integration Candidate assembly tool (`tools/ic-build`).
 *
 * 1. Verifies `origin/integration/m2`'s latest push CI concluded `verify=SUCCESS` and
 *    `host=SUCCESS` with NO `host skipped` warning annotation across all annotation pages
 *    (refuses on missing/pending/failed runs, missing host job ID, or unreadable annotations).
 * 2. Computes diffstat, removed-from-main list, gate changes, suites, and candidate evidence
 *    strictly from the pinned `mainSha` and `integrationSha` commits (never from mutable refs
 *    or local working-tree state).
 * 3. Generates public-safe `docs/delivery/M2-evidence.md` from `requirements/R01.yaml`..`R08.yaml`,
 *    `tools/evidence-index` (`artifacts/evidence/`), and trade-off rows from `docs/assumptions*.md`,
 *    enforcing candidate-commit provenance, required evidence mode (`real` for live-harness tests),
 *    and redaction/rejection of local paths, emails, and secrets.
 * 4. Drafts the `ic/m2-<yyyymmdd>` -> `main` PR body (scope summary, gates table, evidence link,
 *    and D300b gate-change list since `mainSha`).
 * 5. In live mode, refuses if `docs/delivery/M2-evidence.md` is missing or stale at `integrationSha`,
 *    then creates a single squash commit on `ic/m2-<yyyymmdd>` from `mainSha` with `integrationSha`'s
 *    exact tree and pushes it (never opens the PR itself).
 *    In `--dry-run`, writes all outputs under `artifacts/tmp/ic/` and pushes nothing.
 *
 * Zero external dependencies; git/gh are injectable for deterministic unit testing.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { renderEvidenceIndex, scanEvidenceDir } from '../evidence-index/index.mjs'
import { findHostSkippedReason } from '../merge-pr/batch.mjs'

const EXEC_TIMEOUT_MS = 30_000
const PNPM_PACKAGE_MANAGER_RE = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+.*)?$/
const PNPM_USER_AGENT_RE = /\bpnpm\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/

/**
 * Reads the pinned `pnpm` version from `<repoRoot>/package.json`'s `packageManager` field.
 * Returns `null` when `package.json` is absent or does not pin a `pnpm@<ver>` packageManager.
 * @param {string} repoRoot
 * @returns {string | null}
 */
export function readPinnedPnpmVersion(repoRoot) {
  const pkgPath = join(repoRoot, 'package.json')
  if (!existsSync(pkgPath)) return null
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const pm = typeof pkg?.packageManager === 'string' ? pkg.packageManager.trim() : ''
    const match = PNPM_PACKAGE_MANAGER_RE.exec(pm)
    return match?.[1] ?? null
  } catch {
    return null
  }
}

/**
 * Verifies that the active `pnpm` version matches `<repoRoot>/package.json`'s `packageManager`.
 * Refuses to run when invoked under a mismatched `npm_config_user_agent` (`pnpm/<ver>`) or when
 * bare `pnpm --version` on `PATH` differs from `packageManager` (preventing false `COMP-01`
 * failures from bare `pnpm 9.x` instead of `corepack pnpm@11.x`).
 * @param {{
 *   repoRoot: string,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   execVersionFn?: (cmd: string, args: string[]) => string | null,
 * }} opts
 * @returns {{ ok: boolean, expected: string | null, actual: string | null, source: string, message?: string }}
 */
export function checkPinnedPnpmVersion({
  repoRoot,
  env = process.env,
  execVersionFn,
}) {
  const expected = readPinnedPnpmVersion(repoRoot)
  if (!expected) {
    return { ok: true, expected: null, actual: null, source: 'unpinned' }
  }

  const ua = typeof env?.npm_config_user_agent === 'string' ? env.npm_config_user_agent : ''
  const uaMatch = PNPM_USER_AGENT_RE.exec(ua)
  if (uaMatch?.[1]) {
    const actual = uaMatch[1]
    if (actual === expected) {
      return { ok: true, expected, actual, source: 'npm_config_user_agent' }
    }
    return {
      ok: false,
      expected,
      actual,
      source: 'npm_config_user_agent',
      message: `refusing to run tools/ic-build: invoking pnpm ${actual} (npm_config_user_agent) differs from package.json packageManager pnpm@${expected}; re-run with \`corepack pnpm\``,
    }
  }

  const runVersion =
    execVersionFn ??
    ((cmd, args) => {
      try {
        return execFileSync(cmd, args, {
          cwd: repoRoot,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: EXEC_TIMEOUT_MS,
          env: /** @type {NodeJS.ProcessEnv} */ (env),
        }).trim()
      } catch {
        return null
      }
    })

  const rawActual = runVersion('pnpm', ['--version'])
  const actual = typeof rawActual === 'string' && rawActual.trim().length > 0 ? rawActual.trim() : null
  if (actual === expected) {
    return { ok: true, expected, actual, source: 'PATH' }
  }
  return {
    ok: false,
    expected,
    actual,
    source: 'PATH',
    message: `refusing to run tools/ic-build: active pnpm on PATH (${actual ?? 'unavailable'}) differs from package.json packageManager pnpm@${expected}; re-run via \`corepack pnpm exec node tools/ic-build/cli.mjs ...\` or enable corepack shims`,
  }
}
export const REAL_MODES = ['real', 'real-l3']
export const DETERMINISTIC_MODES = ['deterministic']
export const RECOVERY_MODES = ['scripted', 'real', 'real-l3']

/**
 * Evaluates affirmative sub-criteria across all eligible same-commit runs and
 * derives `proven` / `missing` lists directly from the checked manifest fields.
 * Returns `null` when every sub-criterion is proven, or a derived reason string otherwise.
 * @param {readonly { label: string, check: (m: { actual: unknown, expected?: unknown }) => boolean }[]} subcriteria
 * @param {readonly { actual: unknown, expected?: unknown }[]} manifests
 * @returns {string | null}
 */
export function evaluateSubcriteria(subcriteria, manifests) {
  const proven = []
  const missing = []
  for (const sc of subcriteria) {
    if (manifests.some((m) => Boolean(m && sc.check(m)))) {
      proven.push(sc.label)
    } else {
      missing.push(sc.label)
    }
  }
  if (missing.length === 0) return null
  return `proven: ${proven.length > 0 ? proven.join(', ') : 'none'}; missing: ${missing.join(', ')}`
}

/** @param {unknown} v @returns {Record<string, unknown> | null} */
export function asRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? /** @type {Record<string, unknown>} */ (v) : null
}
const GATE_PATHS = [
  '.github/',
  'tests/pending-gates.json',
  'tests/suites.json',
  'tests/architecture/',
  'scripts/architecture/',
  'scripts/run-suite.mjs',
  'scripts/lib/suite-runner.mjs',
  'tools/merge-pr/',
]

/** Patterns forbidden in public-safe delivery docs (`docs/delivery/M2-evidence.md`, PR body). */
const PUBLIC_LEAK_PATTERNS = [
  { label: 'macOS external volume path', re: /\/Volumes\/[^\s)`"',;]+/ },
  { label: 'macOS home path', re: /\/Users\/[^\s)`"',;]+/ },
  { label: 'macOS private temp path', re: /(?:^|[\s(`"'=:,])\/private\/(?:tmp|var)\/[^\s)`"',;]+/ },
  { label: 'POSIX temp path', re: /(?:^|[\s(`"'=:,])\/tmp\/[^\s)`"',;]+/ },
  { label: 'Linux home path', re: /(?:^|[\s(`"'=:,])\/home\/[a-z0-9._-]+\/[^\s)`"',;]*/i },
  { label: 'email address', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { label: 'bearer authorization value', re: /\b(?:Authorization:\s*)?Bearer\s+[A-Za-z0-9._~+/-]{4,}/i },
  { label: 'token/key-like value', re: /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16})\b/ },
  { label: 'internal session id', re: /\b[0-9a-f]{8}-\d{10}\b/ },
  { label: 'internal owner-directives reference', re: /owner-directives\//i },
  { label: 'internal directive section reference', re: /\bdirective\s*§\s*\d+/i },
  { label: 'internal PROCESS.md reference', re: /\bPROCESS\.md\b/ },
  { label: 'internal AUDIT file reference', re: /\bAUDIT-\d{8}\.md\b/ },
]

/**
 * Deterministic metadata for each R01–R08 acceptance test ID:
 * acceptance criterion summary, reproducible command, M2 vs wave-2 scope (`m2` | `wave2`),
 * required evidence mode (`real` vs `any`), and default public-safe NOT_VERIFIED/wave-2 reason.
 */
export const ACCEPTANCE_TEST_META = {
  'PROV-01': {
    criterion: 'Real DSH provider session lifecycle, history, send/resume/interrupt, and approval round trip',
    command: 'pnpm test:smoke:dsh',
    scope: 'm2',
    allowedModes: REAL_MODES,
    defaultReason: 'no release-candidate manifest under artifacts/evidence/PROV-01/',
  },
  'PROV-02': {
    criterion: 'Real Codex provider active tool comms, session lifecycle, and approval round trip',
    command: 'pnpm test:smoke:codex',
    scope: 'm2',
    allowedModes: REAL_MODES,
    defaultReason: 'isolated test-home login pending (CONDUCTABLE_TEST_CODEX_HOME)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'session lifecycle (create, detach/resume, interrupt)',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                a?.createAccepted === true &&
                a?.detachAccepted === true &&
                a?.resumeAccepted === true &&
                a?.interruptAccepted === true &&
                a?.interruptOutcome === 'interrupted'
              )
            },
          },
          {
            label: 'active tool communications',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                (Number(a?.approvedToolCalls) >= 1 && a?.sendAccepted === true) ||
                (a?.exactApprovalAccepted === true && Number(a?.approvedDeliveries) >= 1)
              )
            },
          },
          {
            label: 'approval round trip',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                a?.approvalRoundTripAccepted === true ||
                (a?.digestMismatchRejected === true &&
                  a?.exactApprovalAccepted === true &&
                  a?.sideEffectsBeforeApproval === 0)
              )
            },
          },
          {
            label: 'native session history/restart persistence',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                (a?.nativeIdPreserved === true && Number(a?.historyEntriesCount) >= 1) ||
                (a?.nativeIdPreserved === true &&
                  a?.recallTurnCompleted === true &&
                  a?.recalledFactInRecallTurn === true)
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'PROV-03': {
    criterion: 'Real Claude Code provider native config, tools, approvals, defer/resume, and restart',
    command: 'pnpm test:smoke:claude',
    scope: 'm2',
    allowedModes: REAL_MODES,
    defaultReason: 'no release-candidate manifest under artifacts/evidence/PROV-03/',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'native session smoke (config + tools)',
            check: (m) =>
              (typeof m.actual === 'string' && /PROV-03 checks passed/i.test(m.actual)) ||
              asRecord(m.actual)?.smokePassed === true,
          },
          {
            label: 'interrupt',
            check: (m) => {
              const a = asRecord(m.actual)
              return a?.turnCompletedOutcome === 'interrupted' || a?.interruptVerified === true
            },
          },
          {
            label: 'detach/resume',
            check: (m) => {
              const a = asRecord(m.actual)
              return (a?.resumeStatus === 'accepted' && a?.sameNativeSession === true) || a?.resumeVerified === true
            },
          },
          {
            label: 'native approval round trip',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                (a?.allReceiptsAccepted === true && a?.tamperedRejectedBeforeWrite === true) ||
                a?.approvalVerified === true
              )
            },
          },
          {
            label: 'reserved-to-created restart',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                (a?.beforeNativeState === 'reserved' && a?.afterNativeState === 'created') ||
                a?.reservedRestartVerified === true
              )
            },
          },
          {
            label: 'memory recall after restart',
            check: (m) => {
              const a = asRecord(m.actual)
              return (a?.rediscovered === true && a?.exactNewReplyMatch === true) || a?.memoryRecallVerified === true
            },
          },
          {
            label: 'defer/resume (expires in M2 per T-L3-04)',
            check: (m) => asRecord(m.actual)?.deferExercised === true,
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'ORG-01': {
    criterion: 'Participant identity, binding epochs, and acyclic scope management',
    command: 'pnpm test:contract',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    additionalTestIds: ['ORG-02'],
    defaultReason: 'pending evidence manifest (L5)',
  },
  'ORG-02': {
    criterion: 'Independent reporting routes, deterministic resolution order, and dead-letter handling',
    command: 'pnpm test:contract',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending evidence manifest (L5)',
  },
  'ORG-03': {
    criterion: 'Default personal organization creation and cross-group membership',
    command: 'pnpm test:contract',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    additionalTestIds: ['ORG-02'],
    defaultReason: 'pending evidence manifest (L5)',
  },
  'AUTH-01': {
    criterion: 'Default-deny grants, explicit delegation, and temporary grant expiry',
    command: 'pnpm test:security',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending evidence manifest (L5)',
  },
  'AUTH-02': {
    criterion: 'Group/endpoint impersonation and revoked-binding rejection',
    command: 'pnpm test:security',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending evidence manifest (L5); channel ingress in wave 2',
  },
  'AUTH-03': {
    criterion: 'Standalone owner-only fail-closed policy when organization authority is absent',
    command: 'pnpm test:security',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending evidence manifest (L5)',
  },
  'MSG-01': {
    criterion: 'Authenticated direct messaging with durable inbox/outbox and delivery states',
    command: 'pnpm test:contract',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending evidence manifest (L5)',
  },
  'MSG-02': {
    criterion: 'Wakeup batching, cooldown, hop limit, budget, and IN_DOUBT reconciliation',
    command: 'pnpm test:contract',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending evidence manifest (L5)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'IN_DOUBT parking on lost receipt',
            check: (m) => asRecord(m.actual)?.inDoubtPreserved === true,
          },
          {
            label: 'per-member batch settlement',
            check: (m) => asRecord(m.actual)?.batchSettledPerMember === true,
          },
          {
            label: 'bounded reconciliation with failure isolation',
            check: (m) => {
              const a = asRecord(m.actual)
              return Number(a?.reconciledIsolatedCount) >= 1 || a?.reconciliationVerified === true
            },
          },
          {
            label: 'cooldown',
            check: (m) => asRecord(m.actual)?.cooldownVerified === true,
          },
          {
            label: 'hop limit',
            check: (m) => asRecord(m.actual)?.hopLimitVerified === true,
          },
          {
            label: 'budget',
            check: (m) => asRecord(m.actual)?.budgetVerified === true,
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'MSG-03': {
    criterion: 'Three-harness active communication ring (DSH <-> Codex <-> Claude) without conductor relay',
    command: 'pnpm test:probes',
    scope: 'm2',
    allowedModes: REAL_MODES,
    defaultReason: 'isolated test-home login pending (Codex/Claude live credentials)',
  },
  'TASK-01': {
    criterion: 'Distinct Task, Assignment, Run, Attempt, and Turn lifecycle',
    command: 'pnpm test:contract',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'packages/coordination stubbed in M2',
  },
  'TASK-02': {
    criterion: 'Exclusive atomic CAS claim and collaborative assignments with active lease',
    command: 'pnpm test:contract',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'packages/coordination stubbed in M2',
  },
  'TASK-03': {
    criterion: 'Explicit task completion with evidence and scoped cross-team task grants',
    command: 'pnpm test:contract',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'packages/coordination stubbed in M2',
  },
  'DEC-01': {
    criterion: 'Nested ordinary DSH session conductors with serial escalation keeping original Decision ID',
    command: 'pnpm test:contract',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'packages/conductor stubbed in M2',
  },
  'DEC-02': {
    criterion: 'Multiple human decision makers routed by domain with revision CAS',
    command: 'pnpm test:contract',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'packages/coordination and packages/conductor stubbed in M2',
  },
  'DEC-03': {
    criterion: 'Decision bound to live native request ID, action digest, and session generation',
    command: 'pnpm test:contract',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'packages/coordination stubbed in M2',
  },
  'EXT-01': {
    criterion: 'Independent external provider and policy example packages over api-v1',
    command: 'pnpm test:compat',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'examples/provider and examples/policy scaffolds in M2',
  },
  'EXT-02': {
    criterion: 'Independent external custom client example over authorized remote surface',
    command: 'pnpm test:compat',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'examples/custom-client scaffold in M2',
  },
  'COMP-01': {
    criterion: 'Host support matrix alignment',
    command: 'pnpm test:compat',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    evidenceTestId: 'COMP-03',
    defaultReason: 'pending host support matrix evidence manifest (L6)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'host support matrix alignment (DSH CLI, Cordis, pnpm, Node, platform)',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                Number(a?.passedCases) >= 15 &&
                a?.dshCliChecked === true &&
                typeof a?.detectedDshCliVersion === 'string' &&
                a.detectedDshCliVersion.trim().length > 0 &&
                typeof a?.detectedCordisVersion === 'string' &&
                a.detectedCordisVersion.trim().length > 0
              )
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'COMP-02': {
    criterion: 'Frozen RC tarball compatibility without recompilation',
    command: 'pnpm test:compat',
    scope: 'wave2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'awaiting first frozen RC candidate tarballs (R1 gate)',
  },
  'COMP-03': {
    criterion: 'API-range negotiation rejects incompatible versions cleanly',
    command: 'pnpm test:compat',
    scope: 'm2',
    allowedModes: DETERMINISTIC_MODES,
    defaultReason: 'pending evidence manifest (L6)',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'incompatible apiRange negotiation refusal (host support matrix proof maps to COMP-01)',
            check: (m) => {
              const a = asRecord(m.actual)
              return a?.apiRangeRefused === true || a?.incompatibleApiRangeRejected === true
            },
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'REC-01': {
    criterion: 'Real DSH host restart recovery order, generation fencing, and stale-approval expiration',
    command: 'pnpm test:host',
    scope: 'm2',
    allowedModes: RECOVERY_MODES,
    defaultReason: 'no release-candidate manifest under artifacts/evidence/REC-01/',
  },
  'REC-02': {
    criterion: 'Pre-migration SQLite backup, crash injection, and IN_DOUBT no-blind-resend',
    command: 'pnpm test:host',
    scope: 'm2',
    allowedModes: RECOVERY_MODES,
    defaultReason: 'no release-candidate manifest under artifacts/evidence/REC-02/',
    completenessCheck: (primaryDetails, companionDetails) =>
      evaluateSubcriteria(
        [
          {
            label: 'epoch rotation and stale approval rejection',
            check: (m) => {
              const a = asRecord(m.actual)
              return Number(a?.rotatedEpoch) >= 2 && a?.staleApprovalStatus === 'rejected'
            },
          },
          {
            label: 'IN_DOUBT side-effect count on SIGKILL crash',
            check: (m) => {
              const a = asRecord(m.actual)
              return (
                a?.deliveryStateBoot2 === 'IN_DOUBT' &&
                a?.gatedSideEffects === 0 &&
                a?.externalDeliveries === 1
              )
            },
          },
          {
            label: 'pre-migration SQLite backup',
            check: (m) => asRecord(m.actual)?.preMigrationBackup === true,
          },
          {
            label: 'multiple crash points',
            check: (m) => Number(asRecord(m.actual)?.crashPoints) >= 2,
          },
          {
            label: 'non-sleep no-blind-resend proof',
            check: (m) => asRecord(m.actual)?.deterministicNoResend === true,
          },
        ],
        [primaryDetails, ...companionDetails],
      ),
  },
  'INSTALL-01': {
    criterion: 'Clean-profile pack, install, activation, upgrade, and rollback on packaged Desktop host',
    command: 'pnpm test:install',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'packaged Desktop acceptance in wave 2/R1 (M2 runs CLI staging-registry install smoke)',
  },
  'E01': {
    criterion: 'Provider install/reload/uninstall isolation without stopping other owners sessions',
    command: 'pnpm test:e2e:fake',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'real three-provider E01 scenario in wave 2/R1',
  },
  'E02': {
    criterion: 'End-to-end active multi-harness communication without conductor relay',
    command: 'pnpm test:e2e:fake',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'real three-provider E02 scenario in wave 2/R1',
  },
  'E03': {
    criterion: 'End-to-end multi-level hierarchy (Root -> Lead -> Sublead -> Worker) and reporting',
    command: 'pnpm test:e2e:fake',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'E03 scenario pending packages/coordination in wave 2',
  },
  'E04': {
    criterion: 'End-to-end nested conductor escalation and two-human approval routing',
    command: 'pnpm test:e2e:fake',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'E04 scenario pending conductor and channels in wave 2',
  },
  'E04-channels': {
    criterion: 'Real Telegram and Discord channel adapters with two distinct human identities',
    command: 'pnpm test:smoke:channels',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'channel adapters stubbed; dedicated test bots pending wave 2',
  },
  'E05': {
    criterion: 'End-to-end host/provider crash recovery and safe reconciliation',
    command: 'pnpm test:e2e:fake',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'real-host E05 acceptance scenario in wave 2/R1',
  },
  'E06': {
    criterion: 'Personal and team organization templates with preserved user configuration',
    command: 'pnpm test:e2e:fake',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'templates and UI stubbed in M2',
  },
  'E07': {
    criterion: 'Independent extension compatibility and API-range rejection across upgrades',
    command: 'pnpm test:compat',
    scope: 'wave2',
    allowedModes: REAL_MODES,
    defaultReason: 'awaiting first frozen RC candidate tarballs in wave 2/R1',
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
 * Scans public-facing text for forbidden local paths, emails, secrets, session IDs,
 * or internal doc citations.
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
 * Neutralizes internal-only parenthetical references from assumption/trade-off text.
 * @param {string} text
 * @returns {string}
 */
export function sanitizePublicText(text) {
  return String(text ?? '')
    .replace(/\(\s*directive\s*§\s*\d+[^)]*\)/gi, '(project policy)')
    .replace(/\bforbidden by directive\s*§\s*\d+/gi, 'forbidden by project evidence policy')
    .replace(/\bdirective\s*§\s*\d+/gi, 'project policy')
    .replace(/\bPROCESS\.md\s*§?\s*\d*/g, 'owner decision D303')
    .replace(/\boutside\s+L\d+\s+ownership\s+in\s+a\s+cleanup\s+PR\b/gi, 'outside package scope in a follow-up PR')
    .replace(/\boutside\s+L\d+\s+ownership\b/gi, 'outside package scope')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Redacts local filesystem paths, emails, session IDs, and token-like values from
 * free-form manifest reason/notes strings before placing them in a public matrix.
 * @param {string} raw
 * @returns {string}
 */
export function redactManifestReason(raw) {
  return sanitizePublicText(raw)
    .replace(/\/Volumes\/[^\s)`"',;]+/g, '<redacted-path>')
    .replace(/\/Users\/[^\s)`"',;]+/g, '<redacted-path>')
    .replace(/(^|[\s(`"'=:,])\/private\/(?:tmp|var)\/[^\s)`"',;]+/g, '$1<redacted-path>')
    .replace(/(^|[\s(`"'=:,])\/tmp\/[^\s)`"',;]+/g, '$1<redacted-path>')
    .replace(/(^|[\s(`"'=:,])\/home\/[a-z0-9._-]+\/[^\s)`"',;]*/gi, '$1<redacted-path>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<redacted-email>')
    .replace(/\b(?:Authorization:\s*)?Bearer\s+[A-Za-z0-9._~+/-]{4,}/gi, '<redacted-bearer>')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]+|AKIA[0-9A-Z]{16})\b/g, '<redacted-token>')
    .replace(/\b[0-9a-f]{8}-\d{10}\b/g, '<redacted-id>')
}

/**
 * Parses a single requirement YAML string (`requirements/R01.yaml`..`R08.yaml`).
 * @param {string} raw
 * @param {string} fallbackId
 * @returns {{ id: string, title: string, acceptanceTests: string[] }}
 */
export function parseRequirementYaml(raw, fallbackId) {
  const idMatch = /^id:\s*([A-Za-z0-9_-]+)/m.exec(raw)
  const titleMatch = /^title:\s*"?([^"\n]+)"?/m.exec(raw)
  const testsMatch = /^acceptance_tests:\s*\[([^\]]*)\]/m.exec(raw)
  const id = idMatch?.[1]?.trim() ?? fallbackId
  const title = titleMatch?.[1]?.trim() ?? id
  const acceptanceTests = testsMatch?.[1]
    ? testsMatch[1]
        .split(',')
        .map((s) => s.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean)
    : []
  return { id, title, acceptanceTests }
}

/**
 * Parses `requirements/R01.yaml`..`R08.yaml` from the filesystem.
 * @param {string} requirementsDir
 * @returns {Array<{ id: string, title: string, acceptanceTests: string[] }>}
 */
export function parseRequirementsDir(requirementsDir) {
  if (!existsSync(requirementsDir)) return []
  const files = readdirSync(requirementsDir)
    .filter((f) => /^R\d+\.ya?ml$/i.test(f))
    .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  return files.map((file) =>
    parseRequirementYaml(readFileSync(join(requirementsDir, file), 'utf8'), file.replace(/\.ya?ml$/i, '')),
  )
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
 * Parses `## Trade-offs` / `## Trade-offs taken` rows from an array of `{ rel, content }` docs.
 * @param {readonly { rel: string, content: string }[]} docs
 * @returns {Array<{ id: string, tradeOff: string, alternativeRejected: string, source: string }>}
 */
export function parseTradeOffsFromDocs(docs) {
  const rows = []
  for (const { rel, content } of docs) {
    const lines = String(content ?? '').split(/\r?\n/)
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
 * Extracts all rows from `## Trade-offs` / `## Trade-offs taken` tables across
 * `docs/assumptions.md` and `docs/assumptions/*.md` on disk.
 * @param {string} repoRoot
 * @returns {Array<{ id: string, tradeOff: string, alternativeRejected: string, source: string }>}
 */
export function parseTradeOffsFromAssumptions(repoRoot) {
  const docs = []
  const mainFile = join(repoRoot, 'docs/assumptions.md')
  if (existsSync(mainFile)) docs.push({ rel: 'docs/assumptions.md', content: readFileSync(mainFile, 'utf8') })

  const laneDir = join(repoRoot, 'docs/assumptions')
  if (existsSync(laneDir)) {
    const laneFiles = readdirSync(laneDir)
      .filter((f) => f.endsWith('.md'))
      .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    for (const f of laneFiles) {
      docs.push({ rel: `docs/assumptions/${f}`, content: readFileSync(join(laneDir, f), 'utf8') })
    }
  }
  return parseTradeOffsFromDocs(docs)
}

/**
 * Reads structured provenance details (`mode`, `commit`, `gitDirty`, `command`, `reason`, `actual`)
 * from an evidence manifest.
 * @param {string} repoRoot
 * @param {string} manifestRelPath
 * @returns {{ mode: string, commit: string, gitDirty: boolean | null, command: string | null, reason: string | null, actual: unknown } | null}
 */
export function readManifestDetails(repoRoot, manifestRelPath) {
  const abs = resolve(repoRoot, manifestRelPath)
  if (!existsSync(abs)) return null
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8'))
    const mode = typeof parsed?.mode === 'string' ? parsed.mode.trim() : ''
    const commit = typeof parsed?.conductableCommit === 'string' ? parsed.conductableCommit.trim() : ''
    const gitDirty = typeof parsed?.gitDirty === 'boolean' ? parsed.gitDirty : null
    let command = null
    if (typeof parsed?.command === 'string' && parsed.command.trim().length > 0) {
      command = redactManifestReason(parsed.command.trim())
    }
    let reason = null
    for (const candidate of [
      parsed?.reason,
      parsed?.actual?.reason,
      parsed?.actual?.note,
      parsed?.notes,
      parsed?.blocker,
    ]) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        reason = redactManifestReason(candidate)
        break
      }
    }
    return {
      mode,
      commit,
      gitDirty,
      command,
      reason,
      expected: parsed?.expected ?? null,
      actual: parsed?.actual ?? null,
      credentialsPresent: typeof parsed?.credentialsPresent === 'boolean' ? parsed.credentialsPresent : null,
      models: Array.isArray(parsed?.models) ? parsed.models : [],
      logFile: typeof parsed?.logFile === 'string' && parsed.logFile.trim().length > 0 ? parsed.logFile.trim() : null,
      traceFile: typeof parsed?.traceFile === 'string' && parsed.traceFile.trim().length > 0 ? parsed.traceFile.trim() : null,
      traceCount: parsed?.traceCount ?? null,
      trace: Array.isArray(parsed?.trace) ? parsed.trace : [],
    }
  } catch {
    return null
  }
}

/**
 * Checks whether a manifest commit SHA matches any accepted candidate SHA
 * (>= 7 hex chars prefix match).
 * @param {string} manifestCommit
 * @param {readonly string[]} acceptedCandidateShas
 * @returns {boolean}
 */
export function commitsMatchAnyCandidate(manifestCommit, acceptedCandidateShas) {
  const m = String(manifestCommit ?? '').trim().toLowerCase()
  if (!/^[0-9a-f]{7,40}$/.test(m)) return false
  for (const candidateSha of acceptedCandidateShas) {
    const c = String(candidateSha ?? '').trim().toLowerCase()
    if (!/^[0-9a-f]{7,40}$/.test(c)) continue
    if (c.startsWith(m) || m.startsWith(c)) return true
  }
  return false
}

/**
 * Counts the three row states (`M2: PASS`, `M2: NOT_VERIFIED`, `Out of M2 scope (wave 2)`)
 * in a rendered `M2-evidence.md` document.
 * @param {string} markdown
 * @returns {{ PASS: number, NOT_VERIFIED: number, OUT_OF_M2_SCOPE: number }}
 */
export function countEvidenceStatusesInMarkdown(markdown) {
  const counts = { PASS: 0, NOT_VERIFIED: 0, OUT_OF_M2_SCOPE: 0 }
  for (const rawLine of String(markdown ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('|')) continue
    const cells = splitMarkdownTableRow(line)
    if (cells.length < 6) continue
    const statusCell = (cells[4] ?? '').replace(/^`|`$/g, '').trim()
    if (statusCell === 'Out of M2 scope (wave 2)') {
      counts.OUT_OF_M2_SCOPE += 1
    } else if (statusCell === 'M2: PASS') {
      counts.PASS += 1
    } else if (statusCell === 'M2: NOT_VERIFIED') {
      counts.NOT_VERIFIED += 1
    }
  }
  return counts
}

/**
 * Resolves the candidate SHA plus any single-parent evidence-only publication ancestors
 * (commits whose diff vs their parent touches ONLY `docs/delivery/M2-evidence.md` / `evidence-index.md`).
 * Used identically by `--evidence-only` and `runIcBuild`.
 * @param {{ getParents?: (sha: string) => string[], listChangedFiles?: (fromSha: string, toSha: string) => string[] | null }} adapter
 * @param {string} candidateSha
 * @returns {string[]}
 */
/**
 * Returns other clean passing runs under `<evidenceDir>/<testId>/` matching `acceptedShas`
 * and `allowedModes`, excluding `latestRun`, so multi-manifest gates (e.g. smoke + probes)
 * cite all same-commit runs.
 * @param {string} evidenceDir
 * @param {string} testId
 * @param {string} latestRun
 * @param {readonly string[]} acceptedShas
 * @param {readonly string[]} allowedModes
 * @returns {Array<{ runId: string, actual: unknown }>}
 */
export function listCompanionPassingRuns(evidenceDir, testId, latestRun, acceptedShas, allowedModes) {
  const dir = join(evidenceDir, testId)
  if (!existsSync(dir)) return []
  const runs = readdirSync(dir)
    .filter((name) => name !== latestRun)
    .toSorted()
  const companions = []
  for (const run of runs) {
    const manifestPath = join(dir, run, 'manifest.json')
    if (!existsSync(manifestPath)) continue
    try {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (String(m?.status ?? '').toUpperCase() !== 'PASS') continue
      if (m?.gitDirty !== false) continue
      const commit = String(m?.conductableCommit ?? '')
      if (!commitsMatchAnyCandidate(commit, acceptedShas)) continue
      const mode = String(m?.mode ?? '')
      if (!allowedModes.includes(mode)) continue
      companions.push({ runId: run, expected: m?.expected ?? null, actual: m?.actual ?? null })
    } catch {
      // Ignore malformed companion manifests
    }
  }
  return companions
}

/**
 * Returns any same-commit `FAIL` run IDs under `<evidenceDir>/<testId>/` so a later
 * passing retry can never silently drop an earlier failure at the same commit.
 * @param {string} evidenceDir
 * @param {string} testId
 * @param {readonly string[]} acceptedShas
 * @returns {string[]}
 */
export function listSameCommitFailedRuns(evidenceDir, testId, acceptedShas) {
  const dir = join(evidenceDir, testId)
  if (!existsSync(dir)) return []
  const runs = readdirSync(dir).toSorted()
  const failed = []
  for (const run of runs) {
    const manifestPath = join(dir, run, 'manifest.json')
    if (!existsSync(manifestPath)) continue
    try {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (String(m?.status ?? '').toUpperCase() !== 'FAIL') continue
      const commit = String(m?.conductableCommit ?? '')
      if (!commitsMatchAnyCandidate(commit, acceptedShas)) continue
      failed.push(run)
    } catch {
      // Ignore malformed manifests
    }
  }
  return failed
}

export function collectAcceptedCandidateShas(adapter, candidateSha) {
  const accepted = [candidateSha]
  if (!candidateSha || candidateSha === 'unknown') return accepted
  const isDeliveryOnlyFile = (f) => f.startsWith('docs/delivery/')
  if (typeof adapter?.getParents === 'function' && typeof adapter?.listChangedFiles === 'function') {
    let cursor = candidateSha
    for (let depth = 0; depth < 3; depth += 1) {
      const parents = adapter.getParents(cursor)
      if (parents.length !== 1 || !parents[0]) break
      const parentSha = parents[0]
      const changed = adapter.listChangedFiles(parentSha, cursor)
      if (!changed || changed.length === 0 || !changed.every(isDeliveryOnlyFile)) break
      accepted.push(parentSha)
      cursor = parentSha
    }
  }
  return accepted
}

/**
 * Generates public-safe `docs/delivery/M2-evidence.md` from requirements, evidence-index,
 * and trade-offs from `docs/assumptions*.md`.
 * Each criterion is placed in one of three states:
 *   - `M2: PASS` / `M2: NOT_VERIFIED` (or `M2: FAIL` / `M2: BLOCKED`)
 *   - `Out of M2 scope (wave 2)` (never omitted and never counted as a pass)
 * Enforces candidate-commit provenance (including evidence-only publication parents) and
 * required evidence mode before awarding `M2: PASS`.
 * @param {{
 *   repoRoot: string,
 *   evidenceDir?: string,
 *   candidateSha?: string,
 *   acceptedCandidateShas?: readonly string[],
 *   candidateBranch?: string,
 *   requirements?: Array<{ id: string, title: string, acceptanceTests: string[] }>,
 *   tradeOffs?: Array<{ id: string, tradeOff: string, alternativeRejected: string, source: string }>,
 * }} opts
 * @returns {{ markdown: string, counts: Record<string, number>, rowCount: number, tradeOffCount: number }}
 */
export function generateM2Evidence({
  repoRoot,
  evidenceDir = join(repoRoot, 'artifacts/evidence'),
  candidateSha = 'unknown',
  acceptedCandidateShas: acceptedShasOverride,
  candidateBranch = 'integration/m2',
  requirements: requirementsOverride,
  tradeOffs: tradeOffsOverride,
}) {
  const requirements = requirementsOverride ?? parseRequirementsDir(join(repoRoot, 'requirements'))
  const { entries, violations } = scanEvidenceDir(evidenceDir, 'artifacts/evidence')
  if (violations.length > 0) {
    throw new Error(`Evidence validation failed (${violations.length} violation(s)):\n- ${violations.join('\n- ')}`)
  }
  const byTestId = new Map(entries.map((e) => [e.testId, e]))
  const tradeOffs = tradeOffsOverride ?? parseTradeOffsFromAssumptions(repoRoot)
  const acceptedShas =
    Array.isArray(acceptedShasOverride) && acceptedShasOverride.length > 0
      ? [...acceptedShasOverride]
      : [candidateSha]

  const counts = { PASS: 0, NOT_VERIFIED: 0, OUT_OF_M2_SCOPE: 0 }
  let rowCount = 0

  const lines = [
    '# M2 Integration Candidate — Acceptance Evidence',
    '',
    `Generated deterministically by \`node tools/ic-build/cli.mjs\` for \`${escapeCell(candidateBranch)}\`.`,
    '',
    '- Evidence index: [evidence-index.md](evidence-index.md)',
    '- Row states: `M2: PASS` | `M2: NOT_VERIFIED` | `Out of M2 scope (wave 2)`',
    '- Per-row mode rule (spec p.36): live-harness criteria (`PROV-01`, `PROV-02`, `PROV-03`, `MSG-03`) accept only `mode=real` (or `real-l3`) with live credentials; contract, security, and compatibility criteria (`ORG-*`, `AUTH-*`, `MSG-01`, `MSG-02`, `COMP-*`) accept only `mode=deterministic`; host-recovery criteria (`REC-01`, `REC-02`) accept `mode=scripted` or `mode=real` (`real-l3`). `mode=fake` is never accepted for `M2: PASS`.',
    '- Provenance and completeness rules: every `M2: PASS` requires a clean-tree manifest (`gitDirty=false`) whose `conductableCommit` matches the candidate (or an ancestor separated only by `docs/delivery/**` commits), zero same-commit `FAIL` runs for that test ID (any failed same-commit run forces `M2: NOT_VERIFIED` and cites the failed run), and full criterion coverage (partial coverage renders as `M2: NOT_VERIFIED` naming what is proven vs missing).',
    '- Wave-2 criteria are listed explicitly as `Out of M2 scope (wave 2)` and never counted as a pass. Any non-passing M2 outcome (`FAIL`, `BLOCKED`, `NOT_APPLICABLE`, dirty tree, stale commit, failed same-commit attempt, missing required mode, incomplete criterion coverage, or missing manifest) renders as `M2: NOT_VERIFIED` with the reason in Notes.',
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
        scope: 'm2',
        allowedModes: DETERMINISTIC_MODES,
        defaultReason: `no release-candidate manifest under artifacts/evidence/${testId}/`,
      }
      const allowedModes = Array.isArray(meta.allowedModes) ? meta.allowedModes : DETERMINISTIC_MODES

      if (meta.scope === 'wave2') {
        counts.OUT_OF_M2_SCOPE += 1
        rowCount += 1
        lines.push(
          `| ${escapeCell(meta.criterion)} | \`${escapeCell(testId)}\` | \`${escapeCell(meta.command)}\` | — | \`Out of M2 scope (wave 2)\` | ${escapeCell(meta.defaultReason)} |`,
        )
        continue
      }

      const primaryTestId = typeof meta.evidenceTestId === 'string' ? meta.evidenceTestId : testId
      const evidence = byTestId.get(primaryTestId)
      const details = evidence
        ? readManifestDetails(evidenceDir, join(evidence.testId, evidence.latestRun, 'manifest.json'))
        : null
      const commandCell = details?.command || meta.command
      const additionalIds = Array.isArray(meta.additionalTestIds) ? meta.additionalTestIds : []
      const artifactPaths = []
      if (evidence) artifactPaths.push(`\`${escapeCell(evidence.path)}\``)
      for (const extraId of additionalIds) {
        const extraEv = byTestId.get(extraId)
        if (extraEv) artifactPaths.push(`\`${escapeCell(extraEv.path)}\``)
      }
      const artifactCell = artifactPaths.length > 0 ? artifactPaths.join(', ') : '—'

      let rowStatus = 'M2: NOT_VERIFIED'
      let note = ''

      if (evidence && evidence.status === 'PASS') {
        const manifestCommit = details?.commit || evidence.commit
        const manifestMode = details?.mode || 'unknown'
        const failedRuns = listSameCommitFailedRuns(evidenceDir, primaryTestId, acceptedShas)
        if (!commitsMatchAnyCandidate(manifestCommit, acceptedShas)) {
          note = `evidence commit ${manifestCommit.slice(0, 7) || 'unknown'} does not match candidate (mode=${manifestMode})`
        } else if (details?.gitDirty === true) {
          note = `evidence manifest recorded dirty working tree (gitDirty=true) at ${manifestCommit.slice(0, 7)}`
        } else if (details?.gitDirty !== false) {
          note = `evidence manifest missing clean-tree attestation (gitDirty!==false) at ${manifestCommit.slice(0, 7)}`
        } else if (failedRuns.length > 0) {
          note = `same-commit FAIL run(s) present (${failedRuns.map((r) => `\`${escapeCell(r)}\``).join(', ')}); latest run \`${escapeCell(evidence.latestRun)}\` cannot override a failed run at the same commit`
        } else if (!allowedModes.includes(manifestMode)) {
          note = `manifest mode "${manifestMode}" at ${manifestCommit.slice(0, 7)} is not in accepted modes [${allowedModes.join(', ')}] for ${testId}`
        } else {
          const companions = listCompanionPassingRuns(evidenceDir, primaryTestId, evidence.latestRun, acceptedShas, allowedModes)
          const incompleteReason =
            typeof meta.completenessCheck === 'function' ? meta.completenessCheck(details, companions) : null
          if (incompleteReason) {
            note = incompleteReason
          } else {
            // Verify any additional cited test IDs (e.g. ORG-02 for ORG-01/ORG-03, COMP-03/COMP-02 for COMP-01)
            let additionalFailure = null
            const additionalNotes = []
            for (const extraId of additionalIds) {
              const extraEv = byTestId.get(extraId)
              const extraDetails = extraEv
                ? readManifestDetails(evidenceDir, join(extraEv.testId, extraEv.latestRun, 'manifest.json'))
                : null
              if (!extraEv || extraEv.status !== 'PASS') {
                additionalFailure = `companion test ID ${extraId} is ${extraEv?.status ?? 'missing'}`
                break
              }
              const extraCommit = extraDetails?.commit || extraEv.commit
              const extraMode = extraDetails?.mode || 'unknown'
              const extraFailed = listSameCommitFailedRuns(evidenceDir, extraId, acceptedShas)
              if (!commitsMatchAnyCandidate(extraCommit, acceptedShas)) {
                additionalFailure = `companion test ID ${extraId} commit ${extraCommit.slice(0, 7) || 'unknown'} does not match candidate`
                break
              }
              if (extraDetails?.gitDirty !== false) {
                additionalFailure = `companion test ID ${extraId} missing clean-tree attestation (gitDirty=${String(extraDetails?.gitDirty)})`
                break
              }
              if (!allowedModes.includes(extraMode)) {
                additionalFailure = `companion test ID ${extraId} mode "${extraMode}" not in accepted modes [${allowedModes.join(', ')}]`
                break
              }
              if (extraFailed.length > 0) {
                additionalFailure = `companion test ID ${extraId} has same-commit FAIL run(s): ${extraFailed.join(', ')}`
                break
              }
              additionalNotes.push(`${extraId} run \`${escapeCell(extraEv.latestRun)}\``)
            }
            if (additionalFailure) {
              note = additionalFailure
            } else {
              rowStatus = 'M2: PASS'
              const companionNote =
                companions.length > 0
                  ? `; companion runs: ${companions.map((c) => `\`${escapeCell(c.runId)}\``).join(', ')}`
                  : ''
              const citedNote =
                additionalNotes.length > 0 ? `; also cites ${additionalNotes.join(', ')}` : ''
              note = `run \`${escapeCell(evidence.latestRun)}\` (${escapeCell(manifestCommit.slice(0, 7))}, mode=${escapeCell(manifestMode)})${companionNote}${citedNote}`
            }
          }
        }
      } else if (evidence) {
        let reasonText = details?.reason ?? meta.defaultReason
        if (testId === 'REC-01' && /offline\s+sqlite\s+backup/i.test(reasonText)) {
          reasonText = reasonText.replace(
            /offline\s+sqlite\s+backup/gi,
            'test-harness SQLite file copy (product backup path unverified)',
          )
        }
        note =
          evidence.status === 'NOT_VERIFIED'
            ? reasonText
            : `manifest status=${evidence.status}: ${reasonText}`
      } else {
        note = meta.defaultReason
      }

      if (rowStatus === 'M2: PASS') {
        counts.PASS += 1
      } else {
        counts.NOT_VERIFIED += 1
      }
      rowCount += 1

      lines.push(
        `| ${escapeCell(meta.criterion)} | \`${escapeCell(testId)}\` | \`${escapeCell(commandCell)}\` | ${artifactCell} | \`${escapeCell(rowStatus)}\` | ${escapeCell(note)} |`,
      )
    }
    lines.push('')
  }

  // Supplementary checks (never counted in R01–R08 PASS totals)
  const supplementaryRows = []
  const comp02Supplementary = byTestId.get('COMP-02')
  if (comp02Supplementary) {
    const supDetails = readManifestDetails(
      evidenceDir,
      join(comp02Supplementary.testId, comp02Supplementary.latestRun, 'manifest.json'),
    )
    const supCommit = supDetails?.commit || comp02Supplementary.commit
    const supFailed = listSameCommitFailedRuns(evidenceDir, 'COMP-02', acceptedShas)
    const supCleanMatch =
      comp02Supplementary.status === 'PASS' &&
      commitsMatchAnyCandidate(supCommit, acceptedShas) &&
      supDetails?.gitDirty === false &&
      DETERMINISTIC_MODES.includes(supDetails?.mode || '') &&
      supFailed.length === 0
    const supStatus = supCleanMatch ? 'Supplementary: PASS' : 'Supplementary: NOT_VERIFIED'
    const supNote = supCleanMatch
      ? `run \`${escapeCell(comp02Supplementary.latestRun)}\` (${escapeCell(supCommit.slice(0, 7))}, mode=${escapeCell(supDetails?.mode || 'deterministic')}); informational only, not counted in R01–R08 PASS totals`
      : `informational only (status=${comp02Supplementary.status}, commit=${supCommit.slice(0, 7) || 'unknown'}, gitDirty=${String(supDetails?.gitDirty)})`
    supplementaryRows.push(
      `| Public \`@conductable/api-v1\` browser safety and declaration portability | \`${escapeCell(supDetails?.command || 'pnpm test:compat')}\` | \`${escapeCell(comp02Supplementary.path)}\` | \`${supStatus}\` | ${escapeCell(supNote)} |`,
    )
  }
  const comp01Supplementary = byTestId.get('COMP-01')
  if (comp01Supplementary) {
    const c1Details = readManifestDetails(
      evidenceDir,
      join(comp01Supplementary.testId, comp01Supplementary.latestRun, 'manifest.json'),
    )
    const c1Actual = asRecord(c1Details?.actual)
    if (c1Actual?.devRoundTripStatus === 'PASS') {
      const c1Commit = c1Details?.commit || comp01Supplementary.commit
      const c1CleanMatch =
        commitsMatchAnyCandidate(c1Commit, acceptedShas) &&
        c1Details?.gitDirty === false &&
        DETERMINISTIC_MODES.includes(c1Details?.mode || '')
      const c1Status = c1CleanMatch ? 'Supplementary: PASS' : 'Supplementary: NOT_VERIFIED'
      const c1Note = c1CleanMatch
        ? `run \`${escapeCell(comp01Supplementary.latestRun)}\` (${escapeCell(c1Commit.slice(0, 7))}, devRoundTripStatus=PASS; frozen-RC baseline still pending); informational only, not counted in R01–R08 PASS totals`
        : `informational only (devRoundTripStatus=PASS, commit=${c1Commit.slice(0, 7) || 'unknown'}, gitDirty=${String(c1Details?.gitDirty)})`
      supplementaryRows.push(
        `| Packed \`@conductable/api-v1\` dev round-trip and deep-import rejection | \`${escapeCell(c1Details?.command || 'pnpm test:compat')}\` | \`${escapeCell(comp01Supplementary.path)}\` | \`${c1Status}\` | ${escapeCell(c1Note)} |`,
      )
    }
  }
  if (supplementaryRows.length > 0) {
    lines.push('## Supplementary checks (not counted in R01–R08 PASS totals)')
    lines.push('')
    lines.push('| Check | Command | Latest Artifact | Status | Notes |')
    lines.push('| --- | --- | --- | --- | --- |')
    lines.push(...supplementaryRows)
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

  const evidenceIndexMarkdown = renderEvidenceIndex(entries)
  const indexLeakViolations = findPublicSafetyViolations(evidenceIndexMarkdown)
  if (indexLeakViolations.length > 0) {
    throw new Error(
      `Public-safety check failed for docs/delivery/evidence-index.md:\n- ${indexLeakViolations.join('\n- ')}`,
    )
  }

  return {
    markdown,
    evidenceIndexMarkdown,
    counts,
    rowCount,
    tradeOffCount: tradeOffs.length,
  }
}

const OWNER_INPUT_BLOCKER_RE = /\b(owner input|D321|re-login|bot credentials|test app credentials|frozen RC candidate tarball|Wave-2 RC)\b/i
const TEMPLATE_PLACEHOLDER_RE = /\b(?:TODO|TBD|FIXME|XXX|PLACEHOLDER)\b|<[^>/\s][^>]*>/i
const AUDIT_SUMMARY_PLACEHOLDER_RE = /^\s*(?:TODO|TBD|FIXME|XXX|PLACEHOLDER)\s*$/i
const ALLOWED_GATE_PENDING = new Set(['no', 'YES'])
const ALLOWED_GATE_STATUS_RE = /^`(?:PASS|PENDING|ACTIVE|NOT_VERIFIED)`(?:\s+\([^)]+\))?$/
const ALLOWED_ARTIFACT_CELL_RE = /^(?:—|(?:`artifacts\/evidence\/[^`\s]+\/manifest\.json`(?:,\s*)?)+)$/
const ALLOWED_SUP_STATUS = new Set(['Supplementary: PASS', 'Supplementary: NOT_VERIFIED'])
const ALLOWED_HEX_SHA_RE = /^[0-9a-f]{7,40}$/i

/** @param {string} reason */
export function classifyNotVerifiedBlocker(reason) {
  return OWNER_INPUT_BLOCKER_RE.test(String(reason ?? '')) ? 'owner input' : 'code / evidence run'
}

/**
 * Builds the structured Wave-2 Integration Candidate PR-body model from raw inputs.
 * `allPass` is derived strictly from the validated counts and blocker rows, never supplied
 * separately; verbatim file lists (`removedFromMain`) and commit subjects (`gateChanges`)
 * pass through without template placeholder scanning.
 * @param {Parameters<typeof renderIcPrBody>[0]} data
 */
export function buildW2IcPrBodyModel(data) {
  const pendingSet = new Set(data.pendingGates ?? [])
  const evidenceStatus = data.committedEvidenceStatus ?? 'up-to-date'
  const suites = data.suites ?? {}

  const gates = [
    {
      name: '`verify` (cloud push CI)',
      patterns: 'lint, typecheck, build, architecture, unit, contract, integration, security, e2e, compat, pack, secret-scan',
      pending: 'no',
      status: `\`PASS\` (run \`${data.ciRunId}\`)`,
    },
    {
      name: '`api-diff` (PR-only step in `verify`)',
      patterns: '`packages/api-v1/**` public surface diff',
      pending: 'no',
      status: `\`PENDING\` (runs on IC PR to \`${data.mainBranch}\`)`,
    },
    {
      name: '`host` (GitHub macOS, real DSH)',
      patterns: '`tests/host/**/*.test.ts`',
      pending: 'no',
      status: `\`PASS\` (run \`${data.ciRunId}\`, real DSH)`,
    },
    {
      name: '`install` (GitHub macOS, packaged DSH DMG, D316)',
      patterns: '`scripts/test-install.mjs`, `tests/install/**/*.test.ts`',
      pending: 'no',
      status: '`ACTIVE` (runs on `main` / IC PR)',
    },
    ...Object.keys(suites)
      .toSorted()
      .map((suiteName) => {
        const patterns = (suites[suiteName] ?? []).map((p) => `\`${p}\``).join(', ')
        const isPending = pendingSet.has(suiteName)
        return {
          name: `\`${suiteName}\``,
          patterns: patterns || '—',
          pending: isPending ? 'YES' : 'no',
          status: isPending ? '`NOT_VERIFIED`' : '`ACTIVE`',
        }
      }),
  ]

  const notVerifiedRows = Array.isArray(data.notVerifiedRows)
    ? data.notVerifiedRows.map((row) => ({
        testId: row?.testId,
        artifact: row?.artifact,
        blocker: classifyNotVerifiedBlocker(row?.reason ?? ''),
        reason: row?.reason,
      }))
    : null

  const committedPass = data.evidenceCounts?.PASS
  const committedNotVerified = data.evidenceCounts?.NOT_VERIFIED
  const freshCounts =
    data.freshEvidenceCounts !== undefined && data.freshEvidenceCounts !== null
      ? {
          PASS: data.freshEvidenceCounts.PASS,
          NOT_VERIFIED: data.freshEvidenceCounts.NOT_VERIFIED,
        }
      : null

  const allPass =
    evidenceStatus === 'up-to-date' &&
    typeof committedPass === 'number' &&
    Number.isSafeInteger(committedPass) &&
    committedPass > 0 &&
    committedNotVerified === 0 &&
    Array.isArray(notVerifiedRows) &&
    notVerifiedRows.length === 0 &&
    (freshCounts === null ||
      (freshCounts.NOT_VERIFIED === 0 && freshCounts.PASS === committedPass))

  return {
    scope: {
      icBranch: data.icBranch,
      mainBranch: data.mainBranch,
      integrationBranch: data.integrationBranch,
      mainSha: data.mainSha,
      integrationSha: data.integrationSha,
      ciRunId: data.ciRunId,
      removedFromMain: Array.isArray(data.removedFromMain) ? [...data.removedFromMain] : [],
    },
    gates,
    expectedSuites: Object.keys(suites),
    expectedNotVerifiedTestIds: Array.isArray(notVerifiedRows)
      ? notVerifiedRows.map((r) => r.testId).filter((id) => typeof id === 'string' && id.trim().length > 0)
      : [],
    expectedSupplementaryChecks: Array.isArray(data.supplementaryRows)
      ? data.supplementaryRows.map((s) => s?.check).filter((c) => typeof c === 'string' && c.trim().length > 0)
      : [],
    evidence: {
      evidenceDocRel: 'docs/delivery/W2-evidence.md',
      evidenceIndexRel: 'docs/delivery/evidence-index.md',
      committedEvidenceStatus: evidenceStatus,
      committedCounts: {
        PASS: committedPass,
        NOT_VERIFIED: committedNotVerified,
      },
      freshCounts,
      notVerifiedRows,
      allPass,
      supplementaryRows: Array.isArray(data.supplementaryRows) ? [...data.supplementaryRows] : [],
    },
    gateChanges: Array.isArray(data.gateChanges) ? [...data.gateChanges] : [],
    knownIssues: {
      tradeOffCount: data.tradeOffCount ?? 0,
    },
  }
}

/**
 * Validates the structured Wave-2 IC PR-body model before rendering markdown.
 * Fails closed on missing sections/gates, missing or contradictory counts/blockers,
 * invalid statuses/artifacts, or template placeholders (`TODO`, `TBD`, `FIXME`, `<...>`).
 * Verbatim commit subjects and removed file paths are NOT scanned for `<...>`.
 * @param {ReturnType<typeof buildW2IcPrBodyModel>} model
 * @returns {string[]}
 */
export function validateW2IcPrBodyModel(model) {
  const violations = []
  if (!model || typeof model !== 'object') {
    return ['W2 IC PR body model must be an object']
  }

  // 1. Scope summary fields (removedFromMain passes through verbatim)
  const scope = model.scope
  if (!scope || typeof scope !== 'object') {
    violations.push('missing required section: scope')
  } else {
    for (const [label, val] of [
      ['icBranch', scope.icBranch],
      ['mainBranch', scope.mainBranch],
      ['integrationBranch', scope.integrationBranch],
    ]) {
      if (typeof val !== 'string' || val.trim().length === 0 || TEMPLATE_PLACEHOLDER_RE.test(val)) {
        violations.push(`scope.${label} is missing or contains a placeholder`)
      }
    }
    if (typeof scope.mainSha !== 'string' || !ALLOWED_HEX_SHA_RE.test(scope.mainSha)) {
      violations.push(`scope.mainSha must be a 7-40 hex SHA (got "${String(scope.mainSha)}")`)
    }
    if (typeof scope.integrationSha !== 'string' || !ALLOWED_HEX_SHA_RE.test(scope.integrationSha)) {
      violations.push(`scope.integrationSha must be a 7-40 hex SHA (got "${String(scope.integrationSha)}")`)
    }
    const ciStr = scope.ciRunId === undefined || scope.ciRunId === null ? '' : String(scope.ciRunId).trim()
    if (!ciStr || TEMPLATE_PLACEHOLDER_RE.test(ciStr)) {
      violations.push('scope.ciRunId is missing or contains a placeholder')
    }
  }

  // 2. Gates table rows
  const gates = Array.isArray(model.gates) ? model.gates : null
  if (!gates || gates.length === 0) {
    violations.push('missing required section: gates')
  } else {
    const gateNames = gates.map((g) => String(g?.name ?? '').trim())
    for (const requiredGate of ['`verify`', '`api-diff`', '`host` (GitHub macOS', '`install` (GitHub macOS']) {
      if (!gateNames.some((n) => n.startsWith(requiredGate))) {
        violations.push(`gates missing required row: ${requiredGate}`)
      }
    }
    for (const suite of model.expectedSuites ?? []) {
      if (!gateNames.some((n) => n === `\`${suite}\``)) {
        violations.push(`gates missing expected suite row: \`${suite}\``)
      }
    }
    for (const g of gates) {
      if (
        !g ||
        typeof g.name !== 'string' ||
        g.name.trim().length === 0 ||
        TEMPLATE_PLACEHOLDER_RE.test(g.name) ||
        typeof g.patterns !== 'string' ||
        g.patterns.trim().length === 0 ||
        TEMPLATE_PLACEHOLDER_RE.test(g.patterns)
      ) {
        violations.push(`gate row has missing or placeholder field: ${String(g?.name ?? 'unknown')}`)
      }
      if (!ALLOWED_GATE_PENDING.has(g?.pending)) {
        violations.push(`gate row "${String(g?.name ?? 'unknown')}" has invalid pending value "${String(g?.pending)}"`)
      }
      if (typeof g?.status !== 'string' || !ALLOWED_GATE_STATUS_RE.test(g.status.trim()) || TEMPLATE_PLACEHOLDER_RE.test(g.status)) {
        violations.push(`gate row "${String(g?.name ?? 'unknown')}" has invalid status "${String(g?.status)}"`)
      }
    }
  }

  // 3. Evidence counts, blocker consistency, and supplementary rows
  const ev = model.evidence
  if (!ev || typeof ev !== 'object') {
    violations.push('missing required section: evidence')
  } else {
    if (
      typeof ev.evidenceDocRel !== 'string' ||
      !ev.evidenceDocRel.endsWith('W2-evidence.md') ||
      TEMPLATE_PLACEHOLDER_RE.test(ev.evidenceDocRel)
    ) {
      violations.push(`evidence.evidenceDocRel invalid: "${String(ev.evidenceDocRel)}"`)
    }
    if (
      typeof ev.evidenceIndexRel !== 'string' ||
      !ev.evidenceIndexRel.endsWith('evidence-index.md') ||
      TEMPLATE_PLACEHOLDER_RE.test(ev.evidenceIndexRel)
    ) {
      violations.push(`evidence.evidenceIndexRel invalid: "${String(ev.evidenceIndexRel)}"`)
    }
    const status = ev.committedEvidenceStatus
    if (!['up-to-date', 'stale', 'missing'].includes(status)) {
      violations.push(`evidence.committedEvidenceStatus invalid: "${String(status)}"`)
    }

    const cPass = ev.committedCounts?.PASS
    const cNv = ev.committedCounts?.NOT_VERIFIED
    const hasValidCommittedPass = typeof cPass === 'number' && Number.isSafeInteger(cPass) && cPass >= 0
    const hasValidCommittedNv = typeof cNv === 'number' && Number.isSafeInteger(cNv) && cNv >= 0
    if (!hasValidCommittedPass) {
      violations.push('evidence.committedCounts.PASS must be an explicit non-negative integer')
    }
    if (!hasValidCommittedNv) {
      violations.push('evidence.committedCounts.NOT_VERIFIED must be an explicit non-negative integer')
    }

    const fPass = ev.freshCounts?.PASS
    const fNv = ev.freshCounts?.NOT_VERIFIED
    const hasFresh = ev.freshCounts !== null && ev.freshCounts !== undefined
    if (hasFresh) {
      if (typeof fPass !== 'number' || !Number.isSafeInteger(fPass) || fPass < 0) {
        violations.push('evidence.freshCounts.PASS must be a non-negative integer when provided')
      }
      if (typeof fNv !== 'number' || !Number.isSafeInteger(fNv) || fNv < 0) {
        violations.push('evidence.freshCounts.NOT_VERIFIED must be a non-negative integer when provided')
      }
    }

    if (!Array.isArray(ev.notVerifiedRows)) {
      violations.push(
        'notVerifiedRows must be provided explicitly (cannot default missing blocker data to all-pass)',
      )
    } else if (hasValidCommittedPass && hasValidCommittedNv) {
      const nvRows = ev.notVerifiedRows
      if (status === 'up-to-date') {
        if (cNv > 0 && nvRows.length === 0) {
          violations.push(
            `W2: NOT_VERIFIED=${cNv} but notVerifiedRows is empty (missing blocker data cannot produce an all-pass claim)`,
          )
        }
        if (cNv === 0 && nvRows.length > 0) {
          violations.push(
            `W2: NOT_VERIFIED=0 on up-to-date evidence contradicts ${nvRows.length} non-empty notVerifiedRows`,
          )
        }
        if (cNv === 0 && nvRows.length === 0 && cPass <= 0) {
          violations.push(
            `cannot claim all Wave-2 criteria PASS without affirmative W2: PASS>0 (PASS=${cPass})`,
          )
        }
        if (hasFresh && (fNv !== cNv || fPass !== cPass)) {
          violations.push(
            `up-to-date committed counts (PASS=${cPass}, NOT_VERIFIED=${cNv}) contradict fresh counts (PASS=${fPass}, NOT_VERIFIED=${fNv})`,
          )
        }
      } else {
        // Stale or missing committed matrix (dry-run refresh): clearing the final blocker is allowed
        // without claiming committed all-pass, while fresh contradictions still fail closed.
        if (hasFresh && fNv > 0 && nvRows.length === 0) {
          violations.push(
            `fresh dry-run reports W2: NOT_VERIFIED=${fNv} but notVerifiedRows is empty`,
          )
        }
        if (nvRows.length === 0 && hasFresh && fPass <= 0) {
          violations.push(`fresh dry-run has 0 blockers but W2: PASS=${fPass}`)
        }
        if (nvRows.length === 0 && !hasFresh && cNv === 0 && cPass <= 0) {
          violations.push(
            `cannot render empty blockers without affirmative PASS>0 (PASS=${cPass}, status=${status})`,
          )
        }
      }

      for (const expectedId of model.expectedNotVerifiedTestIds ?? []) {
        if (!nvRows.some((r) => r?.testId === expectedId)) {
          violations.push(`notVerifiedRows missing expected blocker ID: ${expectedId}`)
        }
      }

      for (const row of nvRows) {
        if (
          !row ||
          typeof row.testId !== 'string' ||
          row.testId.trim().length === 0 ||
          TEMPLATE_PLACEHOLDER_RE.test(row.testId)
        ) {
          violations.push(`invalid or placeholder NOT_VERIFIED testId: "${String(row?.testId)}"`)
        }
        if (
          typeof row?.artifact !== 'string' ||
          !ALLOWED_ARTIFACT_CELL_RE.test(row.artifact.trim()) ||
          TEMPLATE_PLACEHOLDER_RE.test(row.artifact)
        ) {
          violations.push(`invalid artifact cell for ${String(row?.testId ?? 'unknown')}: "${String(row?.artifact)}"`)
        }
        if (
          typeof row?.reason !== 'string' ||
          row.reason.trim().length < 5 ||
          TEMPLATE_PLACEHOLDER_RE.test(row.reason)
        ) {
          violations.push(
            `invalid or placeholder NOT_VERIFIED reason for ${String(row?.testId ?? 'unknown')}: "${String(row?.reason)}"`,
          )
        }
      }
    }

    // Supplementary rows
    if (!Array.isArray(ev.supplementaryRows)) {
      violations.push('evidence.supplementaryRows must be an array')
    } else {
      for (const expectedCheck of model.expectedSupplementaryChecks ?? []) {
        if (!ev.supplementaryRows.some((s) => s?.check === expectedCheck)) {
          violations.push(`supplementaryRows missing expected check: ${expectedCheck}`)
        }
      }
      for (const s of ev.supplementaryRows) {
        if (
          !s ||
          typeof s.check !== 'string' ||
          s.check.trim().length === 0 ||
          TEMPLATE_PLACEHOLDER_RE.test(s.check)
        ) {
          violations.push(`supplementary row has invalid or placeholder check: "${String(s?.check)}"`)
        }
        if (
          typeof s?.artifact !== 'string' ||
          s.artifact.trim() === '—' ||
          !ALLOWED_ARTIFACT_CELL_RE.test(s.artifact.trim()) ||
          TEMPLATE_PLACEHOLDER_RE.test(s.artifact)
        ) {
          violations.push(`supplementary row has invalid artifact: "${String(s?.artifact)}"`)
        }
        if (!ALLOWED_SUP_STATUS.has(s?.status)) {
          violations.push(`supplementary row has invalid status: "${String(s?.status)}"`)
        }
        if (
          typeof s?.notes !== 'string' ||
          s.notes.trim().length === 0 ||
          TEMPLATE_PLACEHOLDER_RE.test(s.notes)
        ) {
          violations.push(`supplementary row has invalid or placeholder notes: "${String(s?.notes)}"`)
        }
      }
    }
  }

  // 4. Gate changes (D300b audit list): verbatim commit subjects pass through cleanly
  if (!Array.isArray(model.gateChanges)) {
    violations.push('gateChanges must be an array')
  } else {
    for (const c of model.gateChanges) {
      if (c?.prNumber !== null && c?.prNumber !== undefined && !/^\d+$/.test(String(c.prNumber))) {
        violations.push(`gateChanges invalid prNumber: "${String(c.prNumber)}"`)
      }
      if (typeof c?.sha !== 'string' || !ALLOWED_HEX_SHA_RE.test(c.sha)) {
        violations.push(`gateChanges invalid commit sha: "${String(c?.sha)}"`)
      }
      const subj = typeof c?.subject === 'string' ? c.subject.trim() : ''
      if (!subj || AUDIT_SUMMARY_PLACEHOLDER_RE.test(subj)) {
        violations.push(`gateChanges invalid or placeholder summary: "${String(c?.subject)}"`)
      }
    }
  }

  // 5. Known issues
  if (
    !model.knownIssues ||
    typeof model.knownIssues.tradeOffCount !== 'number' ||
    !Number.isSafeInteger(model.knownIssues.tradeOffCount) ||
    model.knownIssues.tradeOffCount < 0
  ) {
    violations.push('knownIssues.tradeOffCount must be a non-negative integer')
  }

  return violations
}

/**
 * Renders the Wave-2 IC PR body markdown strictly from a validated structured model.
 * @param {ReturnType<typeof buildW2IcPrBodyModel>} model
 * @returns {string}
 */
export function renderW2IcPrBodyFromModel(model) {
  const violations = validateW2IcPrBodyModel(model)
  if (violations.length > 0) {
    throw new Error(`Refusing W2 IC PR body:\n- ${violations.join('\n- ')}`)
  }

  const { scope, gates, evidence, gateChanges, knownIssues } = model
  const shortMain = scope.mainSha.slice(0, 7)
  const shortInt = scope.integrationSha.slice(0, 7)
  const evStatus = evidence.committedEvidenceStatus
  const isDryRunRefreshState = evStatus === 'stale' || evStatus === 'missing'
  const nvRows = /** @type {NonNullable<typeof evidence.notVerifiedRows>} */ (evidence.notVerifiedRows)

  const lines = [
    `# Wave-2 Integration Candidate (\`${scope.icBranch}\` -> \`${scope.mainBranch}\`)`,
    '',
    '## Scope summary',
    '',
    `- **Base:** \`${scope.mainBranch}\` (\`${shortMain}\`)`,
    `- **Source tree:** \`${scope.integrationBranch}\` (\`${shortInt}\`) assembled as a single squash commit on \`${scope.icBranch}\``,
    `- **Verified integration push CI:** run \`${scope.ciRunId}\` — \`verify=SUCCESS\`, \`host=SUCCESS\` (real DSH host ran; no \`host skipped\` annotation)`,
    `- **Files removed from \`${scope.mainBranch}\`:** ${scope.removedFromMain.length === 0 ? 'none' : `${scope.removedFromMain.length} file(s)`}`,
    '',
  ]

  if (scope.removedFromMain.length > 0) {
    lines.push('<details>')
    lines.push(
      `<summary>Files present on <code>${scope.mainBranch}</code> but absent on <code>${scope.integrationBranch}</code> (${scope.removedFromMain.length})</summary>`,
    )
    lines.push('')
    for (const file of scope.removedFromMain) {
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
  for (const g of gates) {
    lines.push(`| ${g.name} | ${g.patterns} | ${g.pending} | ${g.status} |`)
  }
  lines.push('')

  lines.push('## Evidence')
  lines.push('')
  if (evStatus === 'missing') {
    lines.push(
      `- Acceptance matrix: \`${evidence.evidenceDocRel}\` (**NOT YET COMMITTED** on \`${scope.integrationBranch}@${shortInt}\`; publish via an integration PR before live IC assembly)`,
    )
  } else if (evStatus === 'stale') {
    lines.push(
      `- Acceptance matrix: [\`${evidence.evidenceDocRel}\`](${evidence.evidenceDocRel}) (**STALE** vs freshly generated matrix on \`${scope.integrationBranch}@${shortInt}\`; refresh before live IC assembly)`,
    )
  } else {
    lines.push(`- Acceptance matrix: [\`${evidence.evidenceDocRel}\`](${evidence.evidenceDocRel})`)
  }
  lines.push(`- Evidence index: [\`${evidence.evidenceIndexRel}\`](${evidence.evidenceIndexRel})`)
  if (evStatus === 'missing') {
    lines.push(
      `- Requirement row counts (from fresh dry-run on \`${scope.integrationBranch}@${shortInt}\`; \`${evidence.evidenceDocRel}\` not yet committed): \`W2: PASS=${evidence.committedCounts.PASS}\`, \`W2: NOT_VERIFIED=${evidence.committedCounts.NOT_VERIFIED}\``,
    )
  } else {
    lines.push(
      `- Requirement row counts (from committed \`${scope.integrationBranch}@${shortInt}\`): \`W2: PASS=${evidence.committedCounts.PASS}\`, \`W2: NOT_VERIFIED=${evidence.committedCounts.NOT_VERIFIED}\``,
    )
  }
  lines.push('')

  // Derive all-pass strictly at render time from validated evidence AND required gate states
  // (never trust a cached model.evidence.allPass flag; PR-only api-diff is explicitly PENDING).
  const pendingOrNotVerifiedGates = gates
    .filter((g) => g.pending === 'YES' || g.status.startsWith('`NOT_VERIFIED`'))
    .map((g) => g.name)
  const allRequiredGatesReady = pendingOrNotVerifiedGates.length === 0
  const derivedAllPass =
    allRequiredGatesReady &&
    evStatus === 'up-to-date' &&
    evidence.committedCounts.PASS > 0 &&
    evidence.committedCounts.NOT_VERIFIED === 0 &&
    nvRows.length === 0 &&
    (evidence.freshCounts === null ||
      (evidence.freshCounts.NOT_VERIFIED === 0 &&
        evidence.freshCounts.PASS === evidence.committedCounts.PASS))

  lines.push('### `NOT_VERIFIED` rows and blockers')
  lines.push('')
  if (isDryRunRefreshState && nvRows.length === 0) {
    const freshPassCount = evidence.freshCounts !== null ? evidence.freshCounts.PASS : evidence.committedCounts.PASS
    if (evStatus === 'missing') {
      lines.push(
        `> Note: \`${evidence.evidenceDocRel}\` is not yet committed on \`${scope.integrationBranch}@${shortInt}\`; fresh dry-run matrix has 0 \`NOT_VERIFIED\` blockers (\`W2: PASS=${freshPassCount}\`, \`W2: NOT_VERIFIED=0\`). Commit \`${evidence.evidenceDocRel}\` before live IC assembly.`,
      )
    } else {
      lines.push(
        `> Note: committed \`${evidence.evidenceDocRel}\` is stale (committed counts: \`W2: PASS=${evidence.committedCounts.PASS}\`, \`W2: NOT_VERIFIED=${evidence.committedCounts.NOT_VERIFIED}\`); fresh dry-run matrix has 0 \`NOT_VERIFIED\` blockers (\`W2: PASS=${freshPassCount}\`, \`W2: NOT_VERIFIED=0\`). Refresh and commit \`${evidence.evidenceDocRel}\` before live IC assembly.`,
      )
    }
    lines.push('')
  } else if (evStatus === 'stale' && nvRows.length > 0) {
    lines.push(
      `> Note: committed \`${evidence.evidenceDocRel}\` is stale (reported \`W2: NOT_VERIFIED=${evidence.committedCounts.NOT_VERIFIED}\`); the table below lists the ${nvRows.length} unique \`NOT_VERIFIED\` test ID(s) from the fresh dry-run matrix (not all pass).`,
    )
    lines.push('')
  }
  lines.push('| Test ID | Latest Artifact | Blocker | Reason |')
  lines.push('| --- | --- | --- | --- |')
  if (nvRows.length === 0) {
    if (derivedAllPass) {
      lines.push(
        '| _none_ | — | — | All Wave-2 acceptance criteria are `W2: PASS` (PR-only `api-diff` runs on IC PR to `main`) |',
      )
    } else if (!allRequiredGatesReady) {
      lines.push(
        `| _none_ | — | — | Not all pass: required gate(s) remain pending/NOT_VERIFIED (${pendingOrNotVerifiedGates.join(', ')}) |`,
      )
    } else {
      lines.push(
        `| _none_ | — | — | Fresh dry-run has 0 blockers; refresh committed \`${evidence.evidenceDocRel}\` before live IC assembly (committed matrix is ${evStatus}, not yet verified all-pass) |`,
      )
    }
  } else {
    for (const row of nvRows) {
      lines.push(
        `| \`${escapeCell(row.testId)}\` | ${row.artifact} | \`${row.blocker}\` | ${escapeCell(row.reason)} |`,
      )
    }
  }
  lines.push('')

  lines.push('### Supplementary checks (uncounted)')
  lines.push('')
  lines.push('| Check | Latest Artifact | Status | Notes |')
  lines.push('| --- | --- | --- | --- |')
  if (evidence.supplementaryRows.length === 0) {
    lines.push('| _none_ | — | — | No supplementary manifests present in this run |')
  } else {
    for (const s of evidence.supplementaryRows) {
      lines.push(
        `| ${escapeCell(s.check)} | ${s.artifact} | \`${escapeCell(s.status)}\` | ${escapeCell(s.notes)} |`,
      )
    }
  }
  lines.push('')

  lines.push('## Gate changes since `main` (owner decision D300b audit list)')
  lines.push('')
  lines.push(
    `Every commit touching \`.github/\`, \`tests/pending-gates.json\`, \`tests/suites.json\`, \`tests/architecture/\`, \`scripts/architecture/\`, \`scripts/run-suite.mjs\`, \`scripts/lib/suite-runner.mjs\`, or \`tools/merge-pr/\` between \`origin/${scope.mainBranch}\` and \`origin/${scope.integrationBranch}\` for post-merge audit:`,
  )
  lines.push('')
  lines.push('| PR | Commit | Summary |')
  lines.push('| --- | --- | --- |')
  if (gateChanges.length === 0) {
    lines.push('| _none_ | — | No gate files changed since `main` |')
  } else {
    for (const change of gateChanges) {
      const prCell = change.prNumber ? `#${change.prNumber}` : '—'
      lines.push(`| ${prCell} | \`${change.sha.slice(0, 7)}\` | ${escapeCell(change.subject)} |`)
    }
  }
  lines.push('')

  lines.push('## Known issues and trade-offs')
  lines.push('')
  lines.push('- **Owner-input blockers for remaining live Wave-2 gates:**')
  lines.push('  - `D321` Claude test-home re-login (`CONDUCTABLE_TEST_CLAUDE_HOME`): required for live `PROV-03`, `MSG-03`, `E01`, `E02`, and `E05` runs.')
  lines.push('  - Telegram and Discord test bot credentials: required for live `E04-channels` smoke.')
  lines.push('  - Feishu/Lark test app credentials (`D315`): required for live `E04-feishu` smoke.')
  lines.push(
    `- **Recorded trade-offs:** ${knownIssues.tradeOffCount} trade-off(s) in \`docs/assumptions.md\` and \`docs/assumptions/L*.md\` (full table in [\`${evidence.evidenceDocRel}#known-limits\`](${evidence.evidenceDocRel}#known-limits)).`,
  )
  lines.push('')

  const markdown = lines.join('\n')
  const leakViolations = findPublicSafetyViolations(markdown)
  if (leakViolations.length > 0) {
    throw new Error(`Public-safety check failed for IC PR body:\n- ${leakViolations.join('\n- ')}`)
  }
  return markdown
}

/**
 * Renders the draft PR body for `ic/m2-<yyyymmdd>` or `ic/w2-<yyyymmdd>` -> `main`.
 * @param {{
 *   wave?: 'm2' | 'w2',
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
 *   committedEvidenceStatus?: 'up-to-date' | 'stale' | 'missing',
 *   gateChanges: readonly { sha: string, prNumber: string | null, subject: string }[],
 *   notVerifiedRows?: readonly { testId: string, artifact: string, reason: string }[],
 *   supplementaryRows?: readonly { check: string, artifact: string, status: string, notes: string }[],
 *   tradeOffCount?: number,
 * }} data
 * @returns {string}
 */
export function renderIcPrBody(data) {
  if (data.wave === 'w2') {
    return renderW2IcPrBodyFromModel(buildW2IcPrBodyModel(data))
  }

  const shortMain = data.mainSha.slice(0, 7)
  const shortInt = data.integrationSha.slice(0, 7)
  const pendingSet = new Set(data.pendingGates)
  const evidenceStatus = data.committedEvidenceStatus ?? 'up-to-date'
  const evidenceDocRel = 'docs/delivery/M2-evidence.md'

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
  lines.push(
    `| \`verify\` (cloud push CI) | lint, typecheck, build, architecture, unit, contract, integration, security, e2e, compat, pack, secret-scan | no | \`PASS\` (run \`${data.ciRunId}\`) |`,
  )
  lines.push(
    `| \`api-diff\` (PR-only step in \`verify\`) | \`packages/api-v1/**\` public surface diff | no | \`PENDING\` (runs on IC PR to \`${data.mainBranch}\`) |`,
  )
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
  if (evidenceStatus === 'missing') {
    lines.push(
      `- Acceptance matrix: \`${evidenceDocRel}\` (**NOT YET COMMITTED** on \`${data.integrationBranch}@${shortInt}\`; publish via an integration PR before live IC assembly)`,
    )
  } else if (evidenceStatus === 'stale') {
    lines.push(
      `- Acceptance matrix: [\`${evidenceDocRel}\`](${evidenceDocRel}) (**STALE** vs freshly generated matrix on \`${data.integrationBranch}@${shortInt}\`; refresh before live IC assembly)`,
    )
  } else {
    lines.push(`- Acceptance matrix: [\`${evidenceDocRel}\`](${evidenceDocRel})`)
  }
  lines.push('- Evidence index: [`docs/delivery/evidence-index.md`](docs/delivery/evidence-index.md)')
  lines.push(
    `- Requirement row counts (from committed \`${data.integrationBranch}@${shortInt}\`): \`M2: PASS=${data.evidenceCounts.PASS ?? 0}\`, \`M2: NOT_VERIFIED=${data.evidenceCounts.NOT_VERIFIED ?? 0}\`, \`Out of M2 scope (wave 2)=${data.evidenceCounts.OUT_OF_M2_SCOPE ?? 0}\``,
  )
  lines.push('')

  lines.push('## Gate changes since `main` (owner decision D300b audit list)')
  lines.push('')
  lines.push(
    `Every commit touching \`.github/\`, \`tests/pending-gates.json\`, \`tests/suites.json\`, \`tests/architecture/\`, \`scripts/architecture/\`, \`scripts/run-suite.mjs\`, \`scripts/lib/suite-runner.mjs\`, or \`tools/merge-pr/\` between \`origin/${data.mainBranch}\` and \`origin/${data.integrationBranch}\` for post-merge audit:`,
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
      const refspecs = [
        ...new Set([
          `+refs/heads/${mainBranch}:refs/remotes/origin/${mainBranch}`,
          `+refs/heads/${integrationBranch}:refs/remotes/origin/${integrationBranch}`,
        ]),
      ]
      const res = runGit(['fetch', '--no-tags', '--quiet', 'origin', ...refspecs], repoRoot)
      if (res.status !== 0) {
        throw new Error(`git fetch origin ${mainBranch} ${integrationBranch} failed: ${res.stderr.trim()}`)
      }
    },
    revParse(ref) {
      const res = runGit(['rev-parse', ref], repoRoot)
      if (res.status !== 0) throw new Error(`git rev-parse ${ref} failed: ${res.stderr.trim()}`)
      return res.stdout.trim()
    },
    readFileAtRef(sha, relPath) {
      const res = runGit(['show', `${sha}:${relPath}`], repoRoot)
      return res.status === 0 ? res.stdout : null
    },
    listDirAtRef(sha, dirRelPath) {
      const res = runGit(['ls-tree', '--name-only', sha, `${dirRelPath}/`], repoRoot)
      if (res.status !== 0) return []
      return res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .toSorted()
    },
    getParents(sha) {
      const res = runGit(['rev-list', '--parents', '-n', '1', sha], repoRoot)
      return res.status === 0 ? res.stdout.trim().split(/\s+/).slice(1) : []
    },
    listChangedFiles(fromSha, toSha) {
      const res = runGit(['diff', '--no-renames', '--name-only', '-z', fromSha, toSha], repoRoot)
      if (res.status !== 0) return null
      return res.stdout.split('\0').filter((entry) => entry.length > 0)
    },
    diffStat(fromSha, toSha) {
      const res = runGit(['diff', '--stat', `${fromSha}..${toSha}`], repoRoot)
      if (res.status !== 0) throw new Error(`git diff --stat ${fromSha}..${toSha} failed: ${res.stderr.trim()}`)
      return res.stdout.trimEnd()
    },
    listRemovedFromBase(fromSha, toSha) {
      const res = runGit(['diff', '--name-only', '--diff-filter=D', `${fromSha}..${toSha}`], repoRoot)
      if (res.status !== 0) {
        throw new Error(`git diff --diff-filter=D ${fromSha}..${toSha} failed: ${res.stderr.trim()}`)
      }
      return res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
        .toSorted()
    },
    listGateChangeCommits(fromSha, toSha) {
      const res = runGit(['log', '--format=%H\t%s', `${fromSha}..${toSha}`, '--', ...GATE_PATHS], repoRoot)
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
 * Loads requirements and assumption trade-offs from a pinned git commit `sha`.
 * @param {ReturnType<typeof createLiveIcAdapter>} adapter
 * @param {string} sha
 */
function loadCandidateInputsFromCommit(adapter, sha, evidenceDocRel = 'docs/delivery/M2-evidence.md') {
  const reqPaths = adapter.listDirAtRef(sha, 'requirements').filter((p) => /\/R\d+\.ya?ml$/i.test(p))
  const requirements = reqPaths.map((p) => {
    const raw = adapter.readFileAtRef(sha, p) ?? ''
    const base = p.split('/').at(-1) ?? p
    return parseRequirementYaml(raw, base.replace(/\.ya?ml$/i, ''))
  })

  const assumptionDocs = []
  const rootAssumptions = adapter.readFileAtRef(sha, 'docs/assumptions.md')
  if (rootAssumptions !== null) assumptionDocs.push({ rel: 'docs/assumptions.md', content: rootAssumptions })
  const lanePaths = adapter.listDirAtRef(sha, 'docs/assumptions').filter((p) => p.endsWith('.md'))
  for (const p of lanePaths) {
    const content = adapter.readFileAtRef(sha, p)
    if (content !== null) assumptionDocs.push({ rel: p, content })
  }
  const tradeOffs = parseTradeOffsFromDocs(assumptionDocs)

  const suitesRaw = adapter.readFileAtRef(sha, 'tests/suites.json')
  const pendingRaw = adapter.readFileAtRef(sha, 'tests/pending-gates.json')
  const suites = suitesRaw ? JSON.parse(suitesRaw) : {}
  const pendingGates = pendingRaw ? JSON.parse(pendingRaw) : []
  const committedEvidence = adapter.readFileAtRef(sha, evidenceDocRel)

  return { requirements, tradeOffs, suites, pendingGates, committedEvidence }
}

/**
 * Runs the M2 Integration Candidate assembly workflow.
 * All candidate inputs, diffs, trees, and gate lists are resolved strictly from the
 * pinned `mainSha` and `integrationSha` commits.
 * @param {{
 *   repo?: string,
 *   repoRoot?: string,
 *   mainBranch?: string,
 *   integrationBranch?: string,
 *   dateStamp?: string,
 *   dryRun?: boolean,
 *   outDir?: string,
 *   evidenceDir?: string,
 *   adapter?: ReturnType<typeof createLiveIcAdapter>,
 * }} [options]
 */
export function runIcBuild(options = {}) {
  const wave = options.wave === 'w2' ? 'w2' : 'm2'
  const isW2 = wave === 'w2'
  const evidenceDocName = isW2 ? 'W2-evidence.md' : 'M2-evidence.md'
  const evidenceDocRel = `docs/delivery/${evidenceDocName}`
  const generateEvidenceFn = options.generateEvidenceFn ?? generateM2Evidence
  const countStatusesFn = options.countStatusesFn ?? countEvidenceStatusesInMarkdown
  const repo = options.repo ?? 'windingwind/conductable'
  const repoRoot = resolve(options.repoRoot ?? process.cwd())
  const mainBranch = options.mainBranch ?? 'main'
  const integrationBranch = options.integrationBranch ?? (isW2 ? 'integration/w2' : 'integration/m2')
  const dateStamp = options.dateStamp ?? formatUtcDateStamp()
  if (!/^\d{8}$/.test(dateStamp)) {
    throw new RangeError(`Invalid dateStamp "${dateStamp}" (expected YYYYMMDD)`)
  }
  const dryRun = options.dryRun === true
  const outDir = resolve(options.outDir ?? join(repoRoot, isW2 ? 'artifacts/tmp/ic-w2' : 'artifacts/tmp/ic'))
  const evidenceDir = resolve(options.evidenceDir ?? join(repoRoot, 'artifacts/evidence'))
  const icBranch = `${isW2 ? 'ic/w2-' : 'ic/m2-'}${dateStamp}`

  const pnpmCheck = checkPinnedPnpmVersion({
    repoRoot,
    env: options.pnpmEnv ?? process.env,
    execVersionFn: options.execPnpmVersion,
  })
  if (!pnpmCheck.ok) {
    return {
      ok: false,
      dryRun,
      icBranch,
      mainSha: null,
      integrationSha: null,
      message: pnpmCheck.message ?? 'refusing IC assembly: pnpm version mismatch',
    }
  }

  const adapter = options.adapter ?? createLiveIcAdapter({ repo, repoRoot })
  try {
    adapter.fetchBranches(mainBranch, integrationBranch)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    return {
      ok: false,
      dryRun,
      icBranch,
      mainSha: null,
      integrationSha: null,
      message: `refusing IC assembly: ${reason}`,
    }
  }

  const mainSha = adapter.revParse(`refs/remotes/origin/${mainBranch}`)
  const integrationSha = adapter.revParse(`refs/remotes/origin/${integrationBranch}`)
  const integrationTreeSha = adapter.revParse(`${integrationSha}^{tree}`)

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

  const diffstat = adapter.diffStat(mainSha, integrationSha)
  const removedFromMain = adapter.listRemovedFromBase(mainSha, integrationSha)
  const gateChanges = adapter.listGateChangeCommits(mainSha, integrationSha)

  const { requirements, tradeOffs, suites, pendingGates, committedEvidence } = loadCandidateInputsFromCommit(
    adapter,
    integrationSha,
    evidenceDocRel,
  )

  const acceptedCandidateShas = collectAcceptedCandidateShas(adapter, integrationSha)

  const generatedEvidence = generateEvidenceFn({
    repoRoot,
    evidenceDir,
    candidateSha: integrationSha,
    acceptedCandidateShas,
    candidateBranch: integrationBranch,
    requirements,
    tradeOffs,
  })

  /** @type {'up-to-date' | 'stale' | 'missing'} */
  const committedEvidenceStatus =
    committedEvidence === null
      ? 'missing'
      : committedEvidence === generatedEvidence.markdown
        ? 'up-to-date'
        : 'stale'

  if (!dryRun && committedEvidenceStatus !== 'up-to-date') {
    return {
      ok: false,
      dryRun,
      icBranch,
      mainSha,
      integrationSha,
      committedEvidenceStatus,
      message: `refusing live IC assembly: ${evidenceDocRel} is ${committedEvidenceStatus} on ${integrationBranch}@${integrationSha.slice(0, 7)}; refresh and merge it to ${integrationBranch} first`,
    }
  }

  const linkedCounts =
    committedEvidence !== null ? countStatusesFn(committedEvidence) : generatedEvidence.counts

  const prBody = renderIcPrBody({
    wave,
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
    evidenceCounts: linkedCounts,
    freshEvidenceCounts: generatedEvidence.counts,
    committedEvidenceStatus,
    gateChanges,
    notVerifiedRows: generatedEvidence.notVerifiedRows ?? [],
    supplementaryRows: generatedEvidence.supplementaryRows ?? [],
    tradeOffCount: generatedEvidence.tradeOffCount ?? 0,
  })

  mkdirSync(outDir, { recursive: true })
  const evidenceOutPath = join(outDir, evidenceDocName)
  const evidenceIndexOutPath = join(outDir, 'evidence-index.md')
  const prBodyOutPath = join(outDir, 'pr-body.md')
  const diffstatOutPath = join(outDir, 'diffstat.txt')
  const removedOutPath = join(outDir, 'removed-from-main.txt')
  const summaryOutPath = join(outDir, 'ic-summary.json')

  writeFileSync(evidenceOutPath, generatedEvidence.markdown, 'utf8')
  writeFileSync(evidenceIndexOutPath, generatedEvidence.evidenceIndexMarkdown, 'utf8')
  writeFileSync(prBodyOutPath, prBody, 'utf8')
  writeFileSync(diffstatOutPath, `${diffstat}\n`, 'utf8')
  writeFileSync(removedOutPath, removedFromMain.length > 0 ? `${removedFromMain.join('\n')}\n` : '', 'utf8')

  let squashSha = null
  if (!dryRun) {
    const commitMessage = `chore(ic): ${isW2 ? 'Wave-2' : 'M2'} Integration Candidate (${icBranch} from ${integrationBranch}@${integrationSha.slice(0, 7)})`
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
    committedEvidenceStatus,
    removedFromMain,
    gateChangeCount: gateChanges.length,
    evidenceCounts: linkedCounts,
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
    evidenceMarkdown: generatedEvidence.markdown,
    prBody,
    message: dryRun
      ? `dry-run OK: verified ${integrationBranch}@${integrationSha.slice(0, 7)} (CI run ${ci.runId}, committed ${evidenceDocName}=${committedEvidenceStatus}), wrote artifacts under ${outDir} (nothing pushed)`
      : `created and pushed ${icBranch} (${squashSha?.slice(0, 7)}) from ${mainBranch}@${mainSha.slice(0, 7)} with ${integrationBranch}@${integrationSha.slice(0, 7)} tree`,
  }
}

/** @param {string} value @returns {string} */
export function escapeCell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ')
}
