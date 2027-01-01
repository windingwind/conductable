/**
 * Wave-2 real-DSH-host E06 scenario driver (`tests/host/e2e/`, ADR-0008, ADR-0009, ADR-0015).
 *
 * Boots the unmodified pinned DSH 0.4.1-alpha.1 host twice on the same isolated profile home:
 * - Boot 1: default personal mode zero-setup, `team-two-level-conductor` preview/apply,
 *   idempotent re-apply, user edit preservation, and explicit `CONFLICT`.
 * - Boot 2 (after real DSH process restart): verifies restart persistence of applied template
 *   history + user edits, then exercises install -> load -> reload -> uninstall of packed
 *   `@conductable/example-provider`, `@conductable/example-policy`, and
 *   `@conductable/example-custom-client` tarballs resolved strictly by bare package name from
 *   an isolated `node_modules/` directory with zero core changes.
 *
 * Run via: `corepack pnpm@11.28.5 run test:host tests/host/e2e/e06-templates-and-extensions.host.test.ts`
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { extractTarballToNodeModules, sha256Hex } from '../../../scripts/compat/build-rc-fixture.mjs'
import {
  createIsolatedDshHost,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { emitAndValidateHostScenarioEvidence } from './host-evidence.js'
import {
  HOST_E2E_MODULE_URLS,
  waitForHostE2eEvent,
  writeHostE2ePatchFile,
} from './host-e2e-support.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const HOST_COMMAND = 'corepack pnpm@11.28.5 run test:host tests/host/e2e/e06-templates-and-extensions.host.test.ts'

function baseModuleEnv(): Record<string, string> {
  return {
    CONDUCTABLE_MOD_SESSION: HOST_E2E_MODULE_URLS.session,
    CONDUCTABLE_MOD_ORG: HOST_E2E_MODULE_URLS.organization,
    CONDUCTABLE_MOD_MSG: HOST_E2E_MODULE_URLS.messaging,
    CONDUCTABLE_MOD_TOOLS: HOST_E2E_MODULE_URLS.agentTools,
    CONDUCTABLE_MOD_PROVIDER_DSH: HOST_E2E_MODULE_URLS.providerDsh,
  }
}

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

function runPnpm(args: readonly string[], cwd: string): string {
  const execPath = process.env['npm_execpath']
  if (execPath && execPath.includes('pnpm')) {
    return execFileSync(process.execPath, [execPath, ...args], { cwd, encoding: 'utf8' })
  }
  return execFileSync('corepack', ['pnpm', ...args], { cwd, encoding: 'utf8' })
}

function packWorkspacePackage(pkgRelDir: string, packageName: string, tarDir: string) {
  mkdirSync(tarDir, { recursive: true })
  const pkgDir = resolve(REPO_ROOT, pkgRelDir)
  const tmpPack = mkdtempSync(join(tarDir, 'pack-'))
  try {
    const out = runPnpm(['pack', '--pack-destination', tmpPack, '--json'], pkgDir)
    const info = JSON.parse(out) as { filename?: string }
    const rawName = String(info.filename ?? '').split(/[\\/]/).pop() ?? ''
    if (!rawName) throw new Error(`pnpm pack did not report a tarball filename for ${packageName}`)
    const rawPath = join(tmpPack, rawName)
    const sha256 = sha256Hex(readFileSync(rawPath))
    const slug = packageName.replace(/^@/, '').replaceAll('/', '-')
    const tarballPath = join(tarDir, `${slug}-${sha256.slice(0, 12)}.tgz`)
    copyFileSync(rawPath, tarballPath)
    return { packageName, tarballPath, sha256 }
  } finally {
    rmSync(tmpPack, { recursive: true, force: true })
  }
}

describe('Wave-2 real-DSH-host E06 scenario driver (templates and third-party tarballs)', () => {
  const hosts: IsolatedDshHost[] = []
  const tempDirs: string[] = []

  afterEach(async () => {
    while (hosts.length > 0) {
      const host = hosts.pop()
      if (host) await host.cleanup()
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('E06 (real DSH host): verifies personal zero-setup, team template lifecycle across restart, and packed third-party tarballs', async () => {
    const host = await createIsolatedDshHost({ prefix: 'w2-host-e06', profile: 'web' })
    hosts.push(host)
    const workDir = makeTempDir('w2-host-e06-work')
    const evidenceRoot = join(workDir, 'evidence')
    const tarDir = join(workDir, 'tarballs')
    const installDir = join(workDir, 'isolated-extensions')
    tempDirs.push(workDir)
    mkdirSync(installDir, { recursive: true })

    // Pack @conductable/api-v1 + all three third-party examples into real tarballs and extract
    // into an isolated node_modules/ directory with a bare-specifier ESM loader.
    const apiTar = packWorkspacePackage('packages/api-v1', '@conductable/api-v1', tarDir)
    const providerTar = packWorkspacePackage('examples/provider', '@conductable/example-provider', tarDir)
    const policyTar = packWorkspacePackage('examples/policy', '@conductable/example-policy', tarDir)
    const clientTar = packWorkspacePackage('examples/custom-client', '@conductable/example-custom-client', tarDir)
    extractTarballToNodeModules(apiTar.tarballPath, installDir, apiTar.packageName)
    extractTarballToNodeModules(providerTar.tarballPath, installDir, providerTar.packageName)
    extractTarballToNodeModules(policyTar.tarballPath, installDir, policyTar.packageName)
    extractTarballToNodeModules(clientTar.tarballPath, installDir, clientTar.packageName)
    writeFileSync(
      join(installDir, 'package.json'),
      `${JSON.stringify({ name: 'e06-host-isolated-install', private: true, type: 'module' }, null, 2)}\n`,
      'utf8',
    )
    writeFileSync(
      join(installDir, 'loader.mjs'),
      [
        'export const resolvePkg = (specifier) => import.meta.resolve(specifier)',
        'export const importPkg = (specifier) => import(specifier)',
        '',
      ].join('\n'),
      'utf8',
    )

    const patchFile = writeHostE2ePatchFile(host.homeDir)
    const statePath = join(host.homeDir, 'e06-state.json')
    const trace1Path = join(host.homeDir, 'e06-boot1.jsonl')
    const trace2Path = join(host.homeDir, 'e06-boot2.jsonl')

    // Boot 1: zero-setup personal mode + team template lifecycle
    const proc1 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'e06-boot1',
        CONDUCTABLE_HOST_E2E_TRACE: trace1Path,
        CONDUCTABLE_HOST_E2E_STATE: statePath,
      },
    })
    let events1: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events1 = await waitForHostE2eEvent(trace1Path, 'probe/done', 30_000)
      expect(events1.find(e => e.event === 'probe/error')).toBeUndefined()
    } finally {
      await proc1.shutdown()
    }

    const boot1 = events1.find(e => e.event === 'e06/boot1')
    expect(boot1).toBeDefined()
    expect(boot1?.['hasPersonalScope']).toBe(true)
    expect(boot1?.['hasOwnerParticipant']).toBe(true)
    expect(boot1?.['builtinTemplateIds']).toEqual(['personal-default', 'team-two-level-conductor'])
    expect(boot1?.['initialAppliedCount']).toBe(0)
    expect(boot1?.['initialInboxCount']).toBe(0)
    expect(boot1?.['initialSessionCount']).toBe(0)
    expect(boot1?.['preview1Status']).toBe('ready')
    expect(boot1?.['apply1AlreadyApplied']).toBe(false)
    expect(Number(boot1?.['apply1AppliedCount'])).toBeGreaterThan(0)
    expect(boot1?.['scopeIdsAfterApply']).toEqual(expect.arrayContaining(['personal', 'team', 'delivery']))
    expect(boot1?.['allTeamParticipantsPresent']).toBe(true)
    expect(boot1?.['appliedHistoryRecorded']).toBe(true)
    expect(boot1?.['preview2Status']).toBe('already-applied')
    expect(boot1?.['apply2AlreadyApplied']).toBe(true)
    expect(boot1?.['apply2AppliedCount']).toBe(0)
    expect(boot1?.['reapplySameRevision']).toBe(true)
    expect(boot1?.['reapplySameCounts']).toBe(true)
    expect(boot1?.['preview3KeepUserEdit']).toBe(true)
    expect(boot1?.['apply3AppliedCount']).toBe(0)
    expect(boot1?.['preservedWorkerName']).toBe('Worker A (Real Host Custom Name)')
    expect(boot1?.['conflictPreviewStatus']).toBe('conflicts')
    expect(boot1?.['conflictCodes']).toContain('participant-kind-mismatch')
    expect(boot1?.['conflictApplyErrorCode']).toBe('CONFLICT')

    // Boot 2: real DSH restart persistence + third-party tarball lifecycle
    const proc2 = await host.boot({
      patches: [patchFile],
      timeoutMs: 45_000,
      extraEnv: {
        ...baseModuleEnv(),
        CONDUCTABLE_HOST_E2E_SCENARIO: 'e06-boot2',
        CONDUCTABLE_HOST_E2E_TRACE: trace2Path,
        CONDUCTABLE_HOST_E2E_STATE: statePath,
        CONDUCTABLE_E06_INSTALL_DIR: installDir,
      },
    })
    let events2: Awaited<ReturnType<typeof waitForHostE2eEvent>>
    try {
      events2 = await waitForHostE2eEvent(trace2Path, 'probe/done', 30_000)
      expect(events2.find(e => e.event === 'probe/error')).toBeUndefined()
    } finally {
      await proc2.shutdown()
    }

    const boot2 = events2.find(e => e.event === 'e06/boot2')
    expect(boot2).toBeDefined()
    expect(boot2?.['restartedAppliedRecorded']).toBe(true)
    expect(boot2?.['restartedScopeIds']).toEqual(expect.arrayContaining(['personal', 'team', 'delivery']))
    expect(boot2?.['restartedWorkerName']).toBe('Worker A (Real Host Custom Name)')
    expect(boot2?.['restartedAllTeamPresent']).toBe(true)
    expect(boot2?.['restartedKeepUserEdit']).toBe(true)
    expect(boot2?.['restartedConflictsCount']).toBe(0)
    expect(boot2?.['providerCreateSupported']).toBe(true)
    expect(Number(boot2?.['providerHistoryCount'])).toBeGreaterThan(0)
    expect(boot2?.['providerUnloadCode']).toBe('UNAVAILABLE')
    expect(boot2?.['providerReloadDistinctSessionId']).toBe(true)
    expect(boot2?.['providerSession2Id']).not.toBe(boot2?.['providerSession1Id'])
    expect(boot2?.['providerReloadReadbackTitle']).toBe('E06 Host Reloaded Provider Session')
    expect(boot2?.['providerUninstallCode']).toBe('UNAVAILABLE')
    expect(boot2?.['providerDirRemoved']).toBe(true)
    expect(boot2?.['policyLoadedDenyCode']).toBe('FORBIDDEN')
    expect(boot2?.['policyReloadedDenyCode']).toBe('FORBIDDEN')
    expect(boot2?.['policyDirRemoved']).toBe(true)
    expect(boot2?.['clientHandshakeVersion']).toBe('1.0.0')
    expect(boot2?.['clientHasTeamTemplate']).toBe(true)
    expect(boot2?.['clientCommandAccepted']).toBe(true)
    expect(boot2?.['clientCapturedCommands']).toEqual([
      {
        path: '/decisions/respond',
        payload: {
          action: 'approve',
          reason: 'E06 real host verified',
          requestId: 'e06-host-client-cmd-1',
        },
      },
    ])
    expect(boot2?.['clientSpoofCode']).toBe('INVALID')
    expect(boot2?.['client1DisconnectedNull']).toBe(true)
    expect(boot2?.['client1DisconnectedErrCode']).toBe('CONFLICT')
    expect(boot2?.['client2DisconnectedNull']).toBe(true)
    expect(boot2?.['client2DisconnectedErrCode']).toBe('CONFLICT')
    expect(boot2?.['clientDirRemoved']).toBe(true)

    const subCriteria = {
      personalDefaultZeroSetup: 'PASS',
      teamTemplatePreviewApply: 'PASS',
      templateReapplyIdempotent: 'PASS',
      templateUserEditsPreserved: 'PASS',
      templateConflictExplicit: 'PASS',
      thirdPartyTarballLifecycle: 'PASS',
    } as const

    const ev = await emitAndValidateHostScenarioEvidence({
      requirement: 'R07',
      testId: 'E06',
      status: 'PASS',
      command: HOST_COMMAND,
      expected: {
        subCriteria,
        restartPersistenceVerified: true,
        zeroCoreChanges: true,
      },
      actual: {
        subCriteria,
        restartPersistenceVerified: true,
        tarballSha256: {
          '@conductable/api-v1': apiTar.sha256,
          '@conductable/example-provider': providerTar.sha256,
          '@conductable/example-policy': policyTar.sha256,
          '@conductable/example-custom-client': clientTar.sha256,
        },
        zeroCoreChanges: true,
      },
      sideEffects: {
        realDshBoots: 2,
        isolatedExtensionInstallCleaned: true,
      },
      logs: [
        '[E06-host] boot1 verified zero-setup personal mode, team-two-level-conductor preview/apply/idempotency/user-edit/conflict',
        '[E06-host] boot2 verified restart persistence and packed third-party provider/policy/custom-client tarball load/reload/uninstall',
      ],
      trace: [...events1, ...events2].map(e => ({ ...e })),
      notes: 'Real pinned DSH host E06 scenario run covering personal zero-setup, team template lifecycle across restart, and packed third-party extension tarballs.',
      evidenceRoot,
      caseSlug: 'e06-host-scripted',
    })
    expect(ev.manifest.test).toBe('E06')
    expect(ev.manifest.status).toBe('PASS')
  }, 120_000)
})
