/**
 * Core isolation, verification, launch-spec, fresh-activity, plugin-ID, snapshot/rollback, and
 * diagnostic-sanitization helpers for ADR-0014 (`INSTALL-01`, R08) on packaged DSH Desktop.
 *
 * All host-binary invocations are injectable so decision logic is unit-tested deterministically.
 */
import { spawnSync as nodeSpawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Pinned DSH Desktop/CLI version (docs/upstream-matrix.md). */
export const PINNED_DSH_VERSION = '0.4.1-alpha.1'

/** Pinned DSH Desktop/CLI cross-host upgrade target version (D316, docs/upstream-matrix.md). */
export const PINNED_DSH_UPGRADE_VERSION = '0.4.1-alpha.2'

/** Pinned Apple Developer ID TeamIdentifier for official DeepSeek Harness Desktop builds. */
export const PINNED_DSH_TEAM_ID = 'NAN929V4UM'

/** Structured, allowlisted failure error so raw child stderr/paths never leak into evidence. */
export class InstallGateError extends Error {
  /**
   * @param {string} stage
   * @param {string} code
   * @param {string} summary
   */
  constructor(stage, code, summary) {
    super(`[${stage}] ${code}: ${summary}`)
    this.name = 'InstallGateError'
    this.stage = stage
    this.code = code
    this.summary = summary
  }
}

/**
 * Formats an error into a safe, allowlisted diagnostic string for evidence manifests.
 * Known `InstallGateError` values emit only their fixed stage, code, and safe summary;
 * unknown errors emit only stage + constant `UNEXPECTED_ERROR` without copying `err.name` or `err.message`.
 * @param {unknown} err
 * @param {string} [fallbackStage]
 */
export function formatFailureDiagnostic(err, fallbackStage = 'unknown') {
  if (err instanceof InstallGateError) {
    return `${err.stage}:${err.code} (${sanitizeDiagnostic(err.summary)})`
  }
  return `${fallbackStage}:UNEXPECTED_ERROR`
}

/**
 * Validates `filePath` and its parent directory against `workDir` before writing.
 * Rejects leaf or parent symlinks escaping `workDir` or targeting owner directories.
 * @param {string} filePath
 * @param {string} content
 * @param {string} workDir
 * @param {string} label
 * @param {{ homeDir?: string }} [deps]
 */
export function writeIsolatedFile(filePath, content, workDir, label, deps = {}) {
  assertPathContainedIn(dirname(filePath), workDir, `${label} parent`, deps)
  assertPathContainedIn(filePath, workDir, label, deps)
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

/**
 * Validates `filePath` against `workDir` before reading.
 * @param {string} filePath
 * @param {string} workDir
 * @param {string} label
 * @param {{ homeDir?: string }} [deps]
 */
export function readIsolatedFile(filePath, workDir, label, deps = {}) {
  assertPathContainedIn(filePath, workDir, label, deps)
  return readFileSync(filePath, 'utf8')
}

const DEVTOOLS_READY_RE = /^DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[\w-]+)$/
const SEED_DB_REL = join('data', 'conductable-install-seed.sqlite')
const SEED_CONFIG_REL = 'conductable.user.json'
const SNAPSHOT_MANIFEST = 'snapshot-manifest.json'

function resolveTarget(targetPath) {
  if (existsSync(targetPath)) return realpathSync(targetPath)
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing unresolved symlink for isolated Desktop path: ${targetPath}`)
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Refusing unresolved symlink')) throw err
  }
  const missing = []
  let cur = resolve(targetPath)
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return resolve(targetPath)
    missing.unshift(cur.slice(parent.length).replace(/^[/\\]+/, ''))
    cur = parent
  }
  return resolve(realpathSync(cur), ...missing)
}

function isInsideOrEqual(candidate, root) {
  return candidate === root || candidate.startsWith(root + sep)
}

function forbiddenRoots(homeDir) {
  const realHome = resolveTarget(homeDir)
  return [
    resolve(realHome, '.dsh'),
    resolve(realHome, '.codex'),
    resolve(realHome, '.claude'),
    resolve(realHome, 'Library', 'Application Support', 'DeepSeek Harness'),
    resolve(realHome, '.config', 'DeepSeek Harness'),
  ]
}

/**
 * Validates that a target path (including nested profile/mutation paths) resolves strictly inside
 * `workDir` and never enters owner home or default Electron `userData` directories.
 * @param {string} targetPath
 * @param {string} workDir
 * @param {string} label
 * @param {{ homeDir?: string }} [deps]
 */
export function assertPathContainedIn(targetPath, workDir, label, deps = {}) {
  const realWork = resolveTarget(workDir)
  const realTarget = resolveTarget(targetPath)
  for (const root of forbiddenRoots(deps.homeDir ?? homedir())) {
    if (isInsideOrEqual(realTarget, root)) {
      throw new Error(`Refusing owner/forbidden directory "${root}" for isolated ${label}`)
    }
  }
  if (!isInsideOrEqual(realTarget, realWork)) {
    throw new Error(`Isolated ${label} (${realTarget}) must be inside workDir (${realWork})`)
  }
}

/**
 * Verifies that `dshHome` and `userDataDir` are distinct paths strictly inside `workDir`
 * and never resolve into owner home or default Electron `userData` directories.
 * @param {{ workDir: string, dshHome: string, userDataDir: string }} paths
 * @param {{ homeDir?: string }} [deps]
 */
export function assertIsolatedDesktopPaths({ workDir, dshHome, userDataDir }, deps = {}) {
  assertPathContainedIn(dshHome, workDir, 'dshHome', deps)
  assertPathContainedIn(userDataDir, workDir, 'userDataDir', deps)
  const realDsh = resolveTarget(dshHome)
  const realUserData = resolveTarget(userDataDir)
  if (isInsideOrEqual(realDsh, realUserData) || isInsideOrEqual(realUserData, realDsh)) {
    throw new Error('Isolated dshHome and userDataDir must be distinct directories')
  }
}

/**
 * Fails closed before any destructive step if isolation cannot be confirmed on disk and in env.
 * Validates `profileDir` as well when provided so nested escaping symlinks are rejected.
 * @param {{ workDir: string, dshHome: string, userDataDir: string, profileDir?: string, env: Record<string, string | undefined> }} state
 * @param {{ homeDir?: string }} [deps]
 */
export function verifyEffectiveIsolation({ workDir, dshHome, userDataDir, profileDir, env }, deps = {}) {
  assertIsolatedDesktopPaths({ workDir, dshHome, userDataDir }, deps)
  if (profileDir) assertPathContainedIn(profileDir, workDir, 'profileDir', deps)
  if (!existsSync(dshHome)) throw new Error(`Isolated dshHome does not exist: ${dshHome}`)
  if (!existsSync(userDataDir)) throw new Error(`Isolated userDataDir does not exist: ${userDataDir}`)
  if (env.DSH_HOME !== dshHome) {
    throw new Error(`Effective DSH_HOME mismatch: expected "${dshHome}", got "${env.DSH_HOME ?? ''}"`)
  }
}

function defaultExec(cmd, args) {
  const res = nodeSpawnSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (res.error) throw res.error
  if (res.status !== 0) {
    throw new Error(`${cmd} exited with ${res.status}: ${(res.stderr || res.stdout || '').trim()}`)
  }
  return `${res.stdout ?? ''}${res.stderr ?? ''}`
}

/**
 * Verifies the unmodified packaged macOS `.app` bundle: version pin, executable/CLI presence,
 * deep Developer ID codesign, expected TeamIdentifier, and Gatekeeper (`spctl`) acceptance.
 * @param {string} appPath
 * @param {{ expectedVersion?: string, expectedTeamId?: string }} [options]
 * @param {{
 *   platform?: string,
 *   fileExists?: (path: string) => boolean,
 *   execFileSync?: (cmd: string, args: string[]) => string,
 * }} [deps]
 */
export function verifyPackagedDesktopApp(appPath, options = {}, deps = {}) {
  const platform = deps.platform ?? process.platform
  if (platform !== 'darwin') throw new Error(`Packaged Desktop verification requires macOS (got ${platform})`)
  const fileExists = deps.fileExists ?? existsSync
  const run = deps.execFileSync ?? defaultExec
  const expectedVersion = options.expectedVersion ?? PINNED_DSH_VERSION
  const expectedTeamId = options.expectedTeamId ?? PINNED_DSH_TEAM_ID

  const resolvedAppPath = resolve(appPath)
  const plistPath = join(resolvedAppPath, 'Contents', 'Info.plist')
  if (!fileExists(resolvedAppPath) || !fileExists(plistPath)) {
    throw new Error(`Packaged Desktop .app or Info.plist not found`)
  }
  const version = run('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', plistPath]).trim()
  if (version !== expectedVersion) {
    throw new Error(`Packaged Desktop version mismatch: expected ${expectedVersion}, got ${version}`)
  }
  const bundleExec = run('plutil', ['-extract', 'CFBundleExecutable', 'raw', plistPath]).trim()
  const executable = join(resolvedAppPath, 'Contents', 'MacOS', bundleExec)
  const dshCli = join(resolvedAppPath, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
  if (!fileExists(executable)) throw new Error('Packaged Desktop executable missing')
  if (!fileExists(dshCli)) throw new Error('Packaged DSH CLI missing')

  run('codesign', ['--verify', '--deep', '--strict', resolvedAppPath])
  const signInfo = run('codesign', ['-dv', resolvedAppPath])
  const teamMatch = /^TeamIdentifier=(.+)$/m.exec(signInfo)
  const teamId = teamMatch?.[1]?.trim() ?? ''
  if (teamId !== expectedTeamId) {
    throw new Error(`Packaged Desktop TeamIdentifier mismatch: expected ${expectedTeamId}, got "${teamId}"`)
  }
  try {
    run('spctl', ['--assess', '--type', 'execute', resolvedAppPath])
  } catch (err) {
    throw new Error(`Gatekeeper (spctl) rejected packaged Desktop: ${err instanceof Error ? err.message : String(err)}`)
  }
  return { appPath: resolvedAppPath, executable, dshCli, version, teamId }
}

/**
 * Resolves and verifies the second packaged DSH Desktop `.app` (`dmg2`, D316) for cross-host
 * upgrade (`0.4.1-alpha.1` -> `0.4.1-alpha.2`) and rollback.
 *
 * Returns `{ available: false, reason: 'missing-upgrade-app' }` when `upgradeAppPath` is unset or
 * absent on disk so the caller keeps aggregate `INSTALL-01` as `NOT_VERIFIED`. Throws if
 * `upgradeAppPath` points to the same `.app` as `baseAppPath` or fails version/codesign/spctl checks.
 * @param {string} baseAppPath
 * @param {string | undefined} upgradeAppPath
 * @param {{ expectedVersion?: string, expectedTeamId?: string }} [options]
 * @param {{
 *   platform?: string,
 *   fileExists?: (path: string) => boolean,
 *   execFileSync?: (cmd: string, args: string[]) => string,
 * }} [deps]
 */
export function resolveCrossHostUpgradeApp(baseAppPath, upgradeAppPath, options = {}, deps = {}) {
  const fileExists = deps.fileExists ?? existsSync
  const trimmed = typeof upgradeAppPath === 'string' ? upgradeAppPath.trim() : ''
  if (!trimmed || !fileExists(trimmed)) {
    return { available: false, reason: 'missing-upgrade-app' }
  }
  const realBase = resolveTarget(baseAppPath)
  const realUpgrade = resolveTarget(trimmed)
  if (realBase === realUpgrade) {
    throw new InstallGateError('cross-host-upgrade', 'CROSS_HOST_SAME_APP', 'upgrade app must be distinct from base app')
  }
  const app = verifyPackagedDesktopApp(
    trimmed,
    {
      expectedVersion: options.expectedVersion ?? PINNED_DSH_UPGRADE_VERSION,
      expectedTeamId: options.expectedTeamId ?? PINNED_DSH_TEAM_ID,
    },
    deps,
  )
  return { available: true, app }
}

/**
 * Writes a disposable Cordis activation probe module inside `workDir` and a home-level
 * `$DSH_HOME/cordis.patch.yml` overlay so a packaged Desktop boot reports live `dsh:local`
 * activation and bundled `@deepseek-ai/cordis` version for a unique per-boot `nonce`,
 * without modifying the profile's `package.json` or `cordis.patch.yml`.
 * @param {{ workDir: string, dshHome: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function writeCrossHostActivationProbeOverlay({ workDir, dshHome, extraPlugins = [] }, deps = {}) {
  const probeModulePath = join(workDir, 'cross-host-activation-probe.mjs')
  const homePatchPath = join(dshHome, 'cordis.patch.yml')
  const probeSource = [
    'import { writeFileSync } from "node:fs";',
    'import { createRequire } from "node:module";',
    'import { join } from "node:path";',
    'export const name = "conductable-cross-host-activation-probe";',
    'export const inject = ["conductableSessionV1", "agents", "sessions", "sessionPersistence"];',
    'function resolveHostCordisVersion() {',
    '  const candidates = [];',
    '  if (typeof process.resourcesPath === "string" && process.resourcesPath) {',
    '    candidates.push(join(process.resourcesPath, "app.asar", "package.json"));',
    '  }',
    '  if (typeof process.argv[1] === "string" && process.argv[1]) {',
    '    candidates.push(process.argv[1]);',
    '  }',
    '  for (const base of candidates) {',
    '    try {',
    '      const req = createRequire(base);',
    '      const pkg = req("@deepseek-ai/cordis/package.json");',
    '      if (typeof pkg?.version === "string") return pkg.version;',
    '    } catch { /* try next resolution base */ }',
    '  }',
    '  return null;',
    '}',
    'export function apply(ctx) {',
    '  const session = ctx.conductableSessionV1;',
    '  const outPath = process.env.CONDUCTABLE_CROSS_HOST_PROBE_OUT;',
    '  const nonce = process.env.CONDUCTABLE_CROSS_HOST_PROBE_NONCE ?? "";',
    '  if (!outPath || !nonce) return;',
    '  return (async () => {',
    '    const view = session.openView({',
    '      namespace: "install-cross-host-probe",',
    '      principalId: "owner:local",',
    '      check: () => ({ ok: true, value: undefined }),',
    '      authorize: async () => ({ ok: true, value: undefined }),',
    '      onInvalidated: () => () => {},',
    '    });',
    '    let dshProviderActive = false;',
    '    const deadline = Date.now() + 5_000;',
    '    while (Date.now() < deadline) {',
    '      const dshCaps = await view.query("capabilities", { providerInstanceId: "dsh:local" });',
    '      if (dshCaps.ok === true) { dshProviderActive = true; break; }',
    '      await new Promise((r) => setTimeout(r, 50));',
    '    }',
    '    const report = {',
    '      nonce,',
    '      activatedInHost: true,',
    '      dshProviderActive,',
    '      cordisVersion: resolveHostCordisVersion(),',
    '    };',
    '    writeFileSync(outPath, `${JSON.stringify(report)}\\n`, "utf8");',
    '  })();',
    '}',
    '',
  ].join('\n')
  writeIsolatedFile(probeModulePath, probeSource, workDir, 'cross-host-activation-probe.mjs', deps)
  const extraRows = extraPlugins
    .map((p) => `    - id: ${p.id}\n      name: ${JSON.stringify(p.name)}\n`)
    .join('')
  const patchYaml = `- insert:\n    - id: conductable-cross-host-activation-probe\n      name: ${JSON.stringify(probeModulePath)}\n${extraRows}`
  writeIsolatedFile(homePatchPath, patchYaml, workDir, 'dsh-home/cordis.patch.yml', deps)
  return { probeModulePath, homePatchPath }
}

/**
 * Reads and validates a fresh per-boot activation report produced by the cross-host probe overlay.
 * Rejects missing files, stale nonces, inactive `dsh:local` providers, and missing Cordis versions.
 * @param {{ reportPath: string, expectedNonce: string, workDir: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function readCrossHostActivationProbeReport({ reportPath, expectedNonce, workDir }, deps = {}) {
  assertPathContainedIn(reportPath, workDir, 'cross-host-probe-report', deps)
  if (!existsSync(reportPath)) {
    return { ok: false, reason: 'missing-report', activatedInHost: false, dshProviderActive: false, cordisVersion: null }
  }
  const raw = JSON.parse(readIsolatedFile(reportPath, workDir, 'cross-host-probe-report', deps))
  if (typeof raw?.nonce !== 'string' || raw.nonce !== expectedNonce) {
    return { ok: false, reason: 'stale-nonce', activatedInHost: false, dshProviderActive: false, cordisVersion: null }
  }
  const activatedInHost = raw?.activatedInHost === true
  const dshProviderActive = raw?.dshProviderActive === true
  const cordisVersion = typeof raw?.cordisVersion === 'string' && raw.cordisVersion.trim() !== ''
    ? raw.cordisVersion.trim()
    : null
  if (!activatedInHost || !dshProviderActive) {
    return { ok: false, reason: 'provider-inactive', activatedInHost, dshProviderActive, cordisVersion }
  }
  if (!cordisVersion) {
    return { ok: false, reason: 'missing-cordis-version', activatedInHost, dshProviderActive, cordisVersion: null }
  }
  return { ok: true, reason: 'ok', activatedInHost, dshProviderActive, cordisVersion }
}

/**
 * Writes a temporary home-level Cordis patch overlay that seeds (on base boot) or verifies (on
 * post-upgrade and post-rollback boots) real `@conductable/session`, `@conductable/organization`,
 * and `@conductable/messaging` SQLite records inside the running packaged Desktop host (ADR-0014 §3).
 * @param {{ workDir: string, dshHome: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function writeInstallStoreProbeOverlay({ workDir, dshHome }, deps = {}) {
  const probeModulePath = join(workDir, 'install-store-probe.mjs')
  const homePatchPath = join(dshHome, 'cordis.patch.yml')
  const probeSource = [
    'import { writeFileSync } from "node:fs";',
    'export const name = "conductable-install-store-probe";',
    'export const inject = ["conductableAccessV1", "conductableSessionV1", "conductableOrganizationV1", "conductableMessagingV1", "agents", "sessions", "sessionPersistence"];',
    'const INGRESS_ID = "install-01-store-probe:ingress";',
    'function unwrap(res, label) {',
    '  if (!res || res.ok !== true) throw new Error(`${label}:${res?.error?.code ?? "ERR"}`);',
    '  return res.value;',
    '}',
    'async function waitForDshProvider(sessionClient) {',
    '  const deadline = Date.now() + 8_000;',
    '  while (Date.now() < deadline) {',
    '    const caps = await sessionClient.query("capabilities", { providerInstanceId: "dsh:local" });',
    '    if (caps && caps.ok === true) return true;',
    '    await new Promise((r) => setTimeout(r, 50));',
    '  }',
    '  return false;',
    '}',
    'export function apply(ctx) {',
    '  const outPath = process.env.CONDUCTABLE_INSTALL_STORE_PROBE_OUT;',
    '  const nonce = process.env.CONDUCTABLE_INSTALL_STORE_PROBE_NONCE ?? "";',
    '  const mode = process.env.CONDUCTABLE_INSTALL_STORE_PROBE_MODE ?? "";',
    '  if (!outPath || !nonce || (mode !== "seed" && mode !== "verify")) return;',
    '  const access = ctx.conductableAccessV1;',
    '  return (async () => {',
    '    try {',
    '      const owner = unwrap(await access.authenticate({ kind: "localOwner", secret: access.getOwnerSecret() }), "auth-owner");',
    '      const dshReady = await waitForDshProvider(owner.session);',
    '      if (!dshReady) throw new Error("dsh-provider-not-ready");',
    '      if (mode === "seed") {',
    '        unwrap(await owner.organization.command("commit", {',
    '          requestId: "install-01-org-seed",',
    '          changes: [',
    '            { kind: "createParticipant", id: "p_install_lead", participantKind: "agent", name: "Install Lead" },',
    '            { kind: "createScope", id: "s_install_proj", name: "Install Project", parentUnitId: "personal" },',
    '            { kind: "addMember", memberId: "p_install_lead", scopeId: "s_install_proj" },',
    '            { kind: "grantCapability", principalId: "p_install_lead", capability: "messaging.send", scopeId: "s_install_proj" },',
    '          ],',
    '        }), "org-commit");',
    '        const binding = unwrap(await owner.organization.command("bindEndpoint", {',
    '          requestId: "install-01-bind-1",',
    '          participantId: "p_install_lead",',
    '          endpointRef: "dsh:install-sess-1",',
    '        }), "org-bind");',
    '        let messageId = null;',
    '        const disposeIngress = access.register("ingress", {',
    '          id: INGRESS_ID,',
    '          accepts: ["endpointBinding"],',
    '          async verify(cred) {',
    '            if (cred.kind === "endpointBinding" && cred.token === "tok-install-lead") {',
    '              return { endpointRef: "dsh:install-sess-1", epoch: binding.epoch };',
    '            }',
    '            return undefined;',
    '          },',
    '        });',
    '        try {',
    '          const lead = unwrap(await access.authenticate({ kind: "endpointBinding", ingressId: INGRESS_ID, token: "tok-install-lead" }), "auth-lead");',
    '          const sent = unwrap(await lead.messaging.command("send", {',
    '            requestId: "install-01-msg-1",',
    '            to: "owner",',
    '            scopeId: "s_install_proj",',
    '            kind: "direct",',
    '            content: [{ kind: "text", text: "install-01 durable across upgrade" }],',
    '            delivery: "inbox",',
    '          }), "msg-send");',
    '          messageId = sent.messageId;',
    '        } finally {',
    '          disposeIngress();',
    '        }',
    '        const created = unwrap(await owner.session.command("create", {',
    '          requestId: "install-01-sess-1",',
    '          providerInstanceId: "dsh:local",',
    '          title: "INSTALL-01 Seeded Session",',
    '        }), "session-create");',
    '        const sessionId = created?.created?.sessionRef?.id ?? null;',
    '        writeFileSync(outPath, `${JSON.stringify({ nonce, mode, ok: Boolean(binding.epoch && messageId && sessionId), bindingEpoch: binding.epoch, messageId, sessionId })}\\n`, "utf8");',
    '        return;',
    '      }',
    '      const expected = JSON.parse(process.env.CONDUCTABLE_INSTALL_STORE_PROBE_EXPECTED ?? "{}");',
    '      const participants = unwrap(await owner.organization.query("participants", {}), "query-participants");',
    '      const participantFound = participants.items.some((p) => p.id === "p_install_lead" && p.name === "Install Lead");',
    '      const scopes = unwrap(await owner.organization.query("scopes", {}), "query-scopes");',
    '      const scopeFound = scopes.items.some((s) => s.id === "s_install_proj" && s.name === "Install Project");',
    '      const grants = unwrap(await owner.organization.query("grants", { principalId: "p_install_lead", scopeId: "s_install_proj" }), "query-grants");',
    '      const grantFound = grants.items.some((g) => g.principalId === "p_install_lead" && g.capability === "messaging.send" && g.scopeId === "s_install_proj" && g.effect !== "deny");',
    '      const bindings = unwrap(await owner.organization.query("bindings", { participantId: "p_install_lead" }), "query-bindings");',
    '      const bindingRecordMatched = bindings.items.some((b) => b.participantId === "p_install_lead" && b.endpointRef === "dsh:install-sess-1" && b.epoch === expected.bindingEpoch);',
    '      let bindingAuthMatched = false;',
    '      const disposeIngress = access.register("ingress", {',
    '        id: INGRESS_ID,',
    '        accepts: ["endpointBinding"],',
    '        async verify(cred) {',
    '          if (cred.kind === "endpointBinding" && cred.token === "tok-install-lead") {',
    '            return { endpointRef: "dsh:install-sess-1", epoch: expected.bindingEpoch };',
    '          }',
    '          return undefined;',
    '        },',
    '      });',
    '      try {',
    '        const leadAuth = await access.authenticate({ kind: "endpointBinding", ingressId: INGRESS_ID, token: "tok-install-lead" });',
    '        bindingAuthMatched = Boolean(leadAuth && leadAuth.ok === true);',
    '      } finally {',
    '        disposeIngress();',
    '      }',
    '      const bindingEpochMatched = bindingRecordMatched && bindingAuthMatched;',
    '      const inbox = unwrap(await owner.messaging.query("inbox", { scopeId: "s_install_proj" }), "query-inbox");',
    '      const matchedMsg = inbox.items.find((item) => item.message?.id === expected.messageId && item.message?.from === "p_install_lead");',
    '      const messageFound = Boolean(matchedMsg);',
    '      const messageEpochMatched = Boolean(matchedMsg && matchedMsg.message?.fromBindingEpoch === expected.bindingEpoch);',
    '      const msgContent = matchedMsg?.message?.content;',
    '      const messageTextMatched = Boolean(Array.isArray(msgContent) && msgContent.length === 1 && msgContent[0]?.kind === "text" && msgContent[0]?.text === "install-01 durable across upgrade" && Object.keys(msgContent[0]).length === 2);',
    '      const matchedSession = unwrap(await owner.session.query("get", { sessionId: expected.sessionId }), "query-session-get");',
    '      const sessionFound = Boolean(matchedSession && matchedSession.ref?.id === expected.sessionId);',
    '      const sessionOwnershipManaged = Boolean(matchedSession && matchedSession.ownership === "managed");',
    '      const ok = participantFound && scopeFound && grantFound && bindingEpochMatched && messageFound && messageEpochMatched && messageTextMatched && sessionFound && sessionOwnershipManaged;',
    '      writeFileSync(outPath, `${JSON.stringify({ nonce, mode, ok, participantFound, scopeFound, grantFound, bindingEpochMatched, messageFound, messageEpochMatched, messageTextMatched, sessionFound, sessionOwnershipManaged })}\\n`, "utf8");',
    '    } catch (err) {',
    '      writeFileSync(outPath, `${JSON.stringify({ nonce, mode, ok: false, error: err instanceof Error ? err.message : String(err) })}\\n`, "utf8");',
    '    }',
    '  })();',
    '}',
    '',
  ].join('\n')
  writeIsolatedFile(probeModulePath, probeSource, workDir, 'install-store-probe.mjs', deps)
  const patchYaml = `- insert:\n    - id: conductable-install-store-probe\n      name: ${JSON.stringify(probeModulePath)}\n`
  writeIsolatedFile(homePatchPath, patchYaml, workDir, 'dsh-home/cordis.patch.yml', deps)
  return { probeModulePath, homePatchPath }
}

/**
 * Reads and validates a fresh per-boot ADR-0014 §3 store probe report (`seed` or `verify`).
 * @param {{ reportPath: string, expectedNonce: string, expectedMode: 'seed' | 'verify', workDir: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function readInstallStoreProbeReport({ reportPath, expectedNonce, expectedMode, workDir }, deps = {}) {
  assertPathContainedIn(reportPath, workDir, 'install-store-probe-report', deps)
  if (!existsSync(reportPath)) return { ok: false, reason: 'missing-report' }
  const raw = JSON.parse(readIsolatedFile(reportPath, workDir, 'install-store-probe-report', deps))
  if (typeof raw?.nonce !== 'string' || raw.nonce !== expectedNonce) {
    return { ok: false, reason: 'stale-nonce' }
  }
  if (raw?.mode !== expectedMode) {
    return { ok: false, reason: 'mode-mismatch' }
  }
  if (expectedMode === 'seed') {
    const bindingEpoch = typeof raw?.bindingEpoch === 'number' ? raw.bindingEpoch : null
    const messageId = typeof raw?.messageId === 'string' && raw.messageId.length > 0 ? raw.messageId : null
    const sessionId = typeof raw?.sessionId === 'string' && raw.sessionId.length > 0 ? raw.sessionId : null
    if (raw?.ok !== true || bindingEpoch === null || !messageId || !sessionId) {
      return { ok: false, reason: raw?.error ?? 'seed-incomplete', bindingEpoch, messageId, sessionId }
    }
    return { ok: true, reason: 'ok', bindingEpoch, messageId, sessionId }
  }
  const ok =
    raw?.ok === true &&
    raw?.participantFound === true &&
    raw?.scopeFound === true &&
    raw?.grantFound === true &&
    raw?.bindingEpochMatched === true &&
    raw?.messageFound === true &&
    raw?.messageEpochMatched === true &&
    raw?.messageTextMatched === true &&
    raw?.sessionFound === true &&
    raw?.sessionOwnershipManaged === true
  return {
    ok,
    reason: ok ? 'ok' : (raw?.error ?? 'verify-mismatch'),
    participantFound: raw?.participantFound === true,
    scopeFound: raw?.scopeFound === true,
    grantFound: raw?.grantFound === true,
    bindingEpochMatched: raw?.bindingEpochMatched === true,
    messageFound: raw?.messageFound === true,
    messageEpochMatched: raw?.messageEpochMatched === true,
    messageTextMatched: raw?.messageTextMatched === true,
    sessionFound: raw?.sessionFound === true,
    sessionOwnershipManaged: raw?.sessionOwnershipManaged === true,
  }
}

/**
 * Builds the isolated launch command, args, and env for the packaged Desktop executable.
 * @param {{ executable: string, userDataDir: string, dshHome: string, env: Record<string, string | undefined> }} params
 */
export function buildDesktopLaunchSpec({ executable, userDataDir, dshHome, env }) {
  return {
    command: executable,
    args: ['--remote-debugging-port=0', `--user-data-dir=${userDataDir}`, '--lang=en-US'],
    env: { ...env, DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1' },
  }
}

/**
 * Parses Electron's DevTools readiness banner from a stderr line.
 * @param {string} line
 * @returns {string | null}
 */
export function parseDevToolsReadyLine(line) {
  const match = DEVTOOLS_READY_RE.exec(line.trim())
  return match?.[1] ?? null
}

/**
 * Captures a map of relative file paths to `size:mtimeMs` signatures under `rootDir` so a
 * subsequent launch can prove fresh writes happened during that boot (not stale prior files).
 * @param {string} rootDir
 * @returns {Map<string, string>}
 */
export function captureDirFreshness(rootDir) {
  const out = new Map()
  if (!existsSync(rootDir)) return out
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        try {
          const st = statSync(full)
          out.set(relative(rootDir, full), `${st.size}:${Math.trunc(st.mtimeMs)}`)
        } catch { /* transient lock/temp file disappeared */ }
      }
    }
  }
  walk(rootDir)
  return out
}

/**
 * Returns true iff at least one file in `rootDir` was added or modified since `before`.
 * @param {string} rootDir
 * @param {Map<string, string>} before
 */
export function hasFreshActivity(rootDir, before) {
  const after = captureDirFreshness(rootDir)
  for (const [rel, sig] of after.entries()) {
    if (before.get(rel) !== sig) return true
  }
  return false
}

/**
 * Verifies that every expected plugin ID is declared in the installed `cordis.patch.yml` manifests
 * of the profile's top-level `@conductable/*` dependencies (and that bundle-referenced packages
 * exist in `node_modules`).
 * @param {string} profileDir
 * @param {string[]} expectedIds
 */
export function verifyInstalledPluginIds(profileDir, expectedIds) {
  const pkgPath = join(profileDir, 'package.json')
  if (!existsSync(pkgPath)) return { ok: false, missing: [...expectedIds] }
  const deps = Object.keys(JSON.parse(readFileSync(pkgPath, 'utf8')).dependencies ?? {})
  const foundIds = new Set()
  for (const dep of deps) {
    if (!dep.startsWith('@conductable/')) continue
    const patchPath = join(profileDir, 'node_modules', ...dep.split('/'), 'cordis.patch.yml')
    if (!existsSync(patchPath)) continue
    const yaml = readFileSync(patchPath, 'utf8')
    for (const match of yaml.matchAll(/^\s*-?\s*id:\s*([A-Za-z0-9._-]+)\s*$/gm)) {
      if (match[1]) foundIds.add(match[1])
    }
  }
  const missing = expectedIds.filter((id) => !foundIds.has(id))
  return { ok: missing.length === 0, missing }
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function collectDurableFiles(profileDir) {
  const files = []
  for (const name of ['package.json', 'cordis.patch.yml', SEED_CONFIG_REL]) {
    const full = join(profileDir, name)
    if (existsSync(full)) files.push(name)
  }
  const dataDir = join(profileDir, 'data')
  if (existsSync(dataDir)) {
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile() && !entry.name.endsWith('-wal') && !entry.name.endsWith('-shm')) {
          files.push(relative(profileDir, full))
        }
      }
    }
    walk(dataDir)
  }
  return files.toSorted()
}

/**
 * Seeds a profile-local SQLite record and user config file to verify upgrade and rollback survival.
 * Validates `profileDir` containment inside `workDir` when `workDir` is supplied.
 * @param {{ profileDir: string, workDir?: string, markerKey: string, markerValue: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function seedUserProfileData({ profileDir, workDir, markerKey, markerValue }, deps = {}) {
  if (workDir) assertPathContainedIn(profileDir, workDir, 'profileDir', deps)
  const dbPath = join(profileDir, SEED_DB_REL)
  mkdirSync(dirname(dbPath), { recursive: true })
  if (workDir) assertPathContainedIn(dbPath, workDir, 'seedDb', deps)
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('CREATE TABLE IF NOT EXISTS install_seed (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    db.prepare('INSERT OR REPLACE INTO install_seed (key, value) VALUES (?, ?)').run(markerKey, markerValue)
  } finally {
    db.close()
  }
  const cfgPath = join(profileDir, SEED_CONFIG_REL)
  if (workDir) assertPathContainedIn(cfgPath, workDir, 'seedConfig', deps)
  writeFileSync(cfgPath, `${JSON.stringify({ markerKey, markerValue }, null, 2)}\n`, 'utf8')
}

/**
 * Verifies that seeded SQLite state and user config survived an upgrade or rollback intact.
 * @param {{ profileDir: string, markerKey: string, markerValue: string }} params
 */
export function verifyUserProfileData({ profileDir, markerKey, markerValue }) {
  const dbPath = join(profileDir, SEED_DB_REL)
  const cfgPath = join(profileDir, SEED_CONFIG_REL)
  if (!existsSync(dbPath)) throw new Error('Seeded SQLite database missing')
  if (!existsSync(cfgPath)) throw new Error('Seeded user config missing')
  const db = new DatabaseSync(dbPath, { readOnly: true })
  let sqliteValue = null
  try {
    const row = db.prepare('SELECT value FROM install_seed WHERE key = ?').get(markerKey)
    sqliteValue = typeof row?.value === 'string' ? row.value : null
  } finally {
    db.close()
  }
  const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'))
  const configPreserved = cfg.markerKey === markerKey && cfg.markerValue === markerValue
  return { ok: sqliteValue === markerValue && configPreserved, sqliteValue, configPreserved }
}

function checkpointSqliteBeforeCopy(filePath) {
  if (!/\.(?:sqlite|db)$/i.test(filePath)) return
  const db = new DatabaseSync(filePath)
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    if (row && typeof row.busy === 'number' && row.busy !== 0) {
      throw new Error(`SQLite WAL checkpoint blocked (busy=${row.busy}) for ${basename(filePath)}`)
    }
  } finally {
    db.close()
  }
}

function collectSqliteTreeFiles(rootDir) {
  const files = []
  if (!rootDir || !existsSync(rootDir)) return files
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && !entry.name.endsWith('-wal') && !entry.name.endsWith('-shm')) {
        files.push(relative(rootDir, full))
      }
    }
  }
  walk(rootDir)
  return files.toSorted()
}

/**
 * Snapshots durable profile files (SQLite DBs, `cordis.patch.yml`, user config) and optional
 * host-scoped profile data directory (`$DSH_HOME/data/profiles/<profile>`) with SHA-256 digests.
 * @param {{ profileDir: string, dataDir?: string, snapshotDir: string, workDir?: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function snapshotProfileState({ profileDir, dataDir, snapshotDir, workDir }, deps = {}) {
  if (workDir) {
    assertPathContainedIn(profileDir, workDir, 'profileDir', deps)
    if (dataDir) assertPathContainedIn(dataDir, workDir, 'dataDir', deps)
    assertPathContainedIn(snapshotDir, workDir, 'snapshotDir', deps)
  }
  mkdirSync(snapshotDir, { recursive: true })
  const relFiles = collectDurableFiles(profileDir)
  const entries = relFiles.map((relPath) => {
    const src = join(profileDir, relPath)
    const dst = join(snapshotDir, 'files', relPath)
    if (workDir) {
      assertPathContainedIn(src, workDir, `snapshot source ${relPath}`, deps)
      assertPathContainedIn(dirname(dst), workDir, `snapshot dest parent ${relPath}`, deps)
      assertPathContainedIn(dst, workDir, `snapshot dest ${relPath}`, deps)
    }
    mkdirSync(dirname(dst), { recursive: true })
    checkpointSqliteBeforeCopy(src)
    cpSync(src, dst)
    return { path: relPath, sha256: sha256File(dst) }
  })
  const dataRelFiles = dataDir ? collectSqliteTreeFiles(dataDir) : []
  const dataEntries = dataRelFiles.map((relPath) => {
    const src = join(dataDir, relPath)
    const dst = join(snapshotDir, 'data-files', relPath)
    if (workDir) {
      assertPathContainedIn(src, workDir, `snapshot data source ${relPath}`, deps)
      assertPathContainedIn(dirname(dst), workDir, `snapshot data dest parent ${relPath}`, deps)
      assertPathContainedIn(dst, workDir, `snapshot data dest ${relPath}`, deps)
    }
    mkdirSync(dirname(dst), { recursive: true })
    checkpointSqliteBeforeCopy(src)
    cpSync(src, dst)
    return { path: relPath, sha256: sha256File(dst) }
  })
  const manifest = { createdAt: new Date().toISOString(), files: entries, dataFiles: dataEntries }
  const manifestPath = join(snapshotDir, SNAPSHOT_MANIFEST)
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`
  if (workDir) writeIsolatedFile(manifestPath, manifestJson, workDir, SNAPSHOT_MANIFEST, deps)
  else writeFileSync(manifestPath, manifestJson, 'utf8')
  return manifest
}

/**
 * Restores a pre-upgrade profile snapshot (including optional `dataDir` SQLite stores), validating
 * manifest/source containment and source SHA-256 digests BEFORE deleting SQLite `-wal`/`-shm`
 * sidecars or overwriting any destination.
 * @param {{ profileDir: string, dataDir?: string, snapshotDir: string, workDir?: string }} params
 * @param {{ homeDir?: string }} [deps]
 */
export function restoreProfileSnapshot({ profileDir, dataDir, snapshotDir, workDir }, deps = {}) {
  if (workDir) {
    assertPathContainedIn(profileDir, workDir, 'profileDir', deps)
    if (dataDir) assertPathContainedIn(dataDir, workDir, 'dataDir', deps)
    assertPathContainedIn(snapshotDir, workDir, 'snapshotDir', deps)
  }
  const manifestPath = join(snapshotDir, SNAPSHOT_MANIFEST)
  const manifestRaw = workDir
    ? readIsolatedFile(manifestPath, workDir, SNAPSHOT_MANIFEST, deps)
    : readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(manifestRaw)

  // Phase 1: validate every restore source, destination, and source SHA-256 before any mutation
  const planned = manifest.files.map((entry) => {
    const src = join(snapshotDir, 'files', entry.path)
    const dst = join(profileDir, entry.path)
    if (workDir) {
      assertPathContainedIn(src, workDir, `restore source ${entry.path}`, deps)
      assertPathContainedIn(dirname(dst), workDir, `restore target parent ${entry.path}`, deps)
      assertPathContainedIn(dst, workDir, `restore target ${entry.path}`, deps)
    }
    if (sha256File(src) !== entry.sha256) {
      throw new Error(`Snapshot source SHA-256 mismatch for ${entry.path}`)
    }
    return { entry, src, dst }
  })
  const plannedData =
    dataDir && Array.isArray(manifest.dataFiles)
      ? manifest.dataFiles.map((entry) => {
          const src = join(snapshotDir, 'data-files', entry.path)
          const dst = join(dataDir, entry.path)
          if (workDir) {
            assertPathContainedIn(src, workDir, `restore data source ${entry.path}`, deps)
            assertPathContainedIn(dirname(dst), workDir, `restore data target parent ${entry.path}`, deps)
            assertPathContainedIn(dst, workDir, `restore data target ${entry.path}`, deps)
          }
          if (sha256File(src) !== entry.sha256) {
            throw new Error(`Snapshot data source SHA-256 mismatch for ${entry.path}`)
          }
          return { entry, src, dst }
        })
      : []

  // Phase 2: apply the validated restores and verify each destination
  for (const { entry, src, dst } of [...planned, ...plannedData]) {
    if (/\.(?:sqlite|db)$/i.test(dst)) {
      rmSync(`${dst}-wal`, { force: true })
      rmSync(`${dst}-shm`, { force: true })
    }
    mkdirSync(dirname(dst), { recursive: true })
    cpSync(src, dst, { force: true })
    if (sha256File(dst) !== entry.sha256) {
      throw new Error(`Snapshot restore SHA-256 mismatch for ${entry.path}`)
    }
  }
  return manifest
}

/**
 * Strips absolute local paths, sensitive path strings, and token/header secrets from diagnostics
 * before writing evidence manifests.
 * @param {string} text
 * @param {readonly string[]} [sensitivePaths]
 */
export function sanitizeDiagnostic(text, sensitivePaths = []) {
  let out = String(text ?? '')
  for (const p of sensitivePaths) {
    if (p) out = out.split(p).join('<redacted-path>')
  }
  out = out.replace(/Authorization\s*:\s*(?:Bearer|Basic)\s+[^\s"'`<>|;:,)]+/gi, 'Authorization: <redacted-token>')
  out = out.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '<redacted-token>')
  out = out.replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{8,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\b/g, '<redacted-token>')
  out = out.replace(/(?:\/(?:Users|Volumes|tmp|var|private|home|Applications)\/[^\n\r"'`<>|;:,)]+|[A-Za-z]:\\[^\n\r"'`<>|;:,)]+)/g, '<redacted-path>')
  return out
}
