/**
 * PI-04 UI extension seam probe (owner review D326, lane L4).
 *
 * Boots a real isolated DSH `web` host under `artifacts/tmp/` (never `~/.dsh`) with a minimal
 * disposable Cordis plugin (`@conductable/ui-seam-probe`) that exercises BOTH UI seams offered by
 * pinned DSH (`0.4.1-alpha.1` and `0.4.1-alpha.2`):
 *
 * 1. Native DSH Client UI plugin seam (`dsh.client` + `ctx.clientModules` + `ctx.slots` + `ctx.layout`):
 *    - Declares `"dsh": { "client": { "platform": "web", "inject": [...] } }` and `"exports": { "./client": "./lib/client.js" }`.
 *    - Verified in `ctx.clientModules.graph()`, injected into `window.__DSH_BOOT__` on `GET /`,
 *      served as a revisioned `/plugins/??...` bundle, and registering `sidebar.panellist` + `main`
 *      slots using `require('react')` from `PLATFORM_MODULES`.
 * 2. Authenticated `ctx.webServer` HTTP route/page seam (+ `ctx.remoteAccess` / `ctx.connection`):
 *    - Registers `/conductable-probe/api/status` and `/conductable-probe/page` with `auth: 'required'`.
 *    - Verified 401 when unauthenticated, 200 with admitted `peer.principal` after launch-token
 *      Cookie exchange.
 *
 * Run via:
 *   corepack pnpm@11.28.5 run test:probes tests/probes/dsh/ui-seam.probe.test.ts
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createIsolatedDshHost,
  getDshVersion,
  resolveDshCli,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import { waitForProbeTrace } from '../../host/dsh/probe-plugin.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROBE_PKG_NAME = '@conductable/ui-seam-probe'
const PROBE_PANEL_ID = 'conductable-probe'

function makeTempDir(prefix: string): string {
  const base = join(REPO_ROOT, 'artifacts', 'tmp')
  mkdirSync(base, { recursive: true })
  return mkdtempSync(join(base, `${prefix}-`))
}

interface ParsedBootGraph {
  readonly entries?: ReadonlyArray<{ readonly id?: string; readonly url?: string }>
}

/**
 * Extracts and parses the injected `globalThis["__DSH_BOOT__"]` / `window.__DSH_BOOT__` script
 * assignment from DSH's index HTML so assertions verify structured boot-graph membership rather
 * than independent substring presence.
 */
function extractDshBootGraph(html: string): ParsedBootGraph | null {
  const scriptRe = /<script[^>]*>([\s\S]*?)<\/script>/gi
  let match: RegExpExecArray | null
  while ((match = scriptRe.exec(html)) !== null) {
    const body = match[1] ?? ''
    if (!body.includes('__DSH_BOOT__')) continue
    const sandbox: Record<string, unknown> = {}
    sandbox['globalThis'] = sandbox
    sandbox['window'] = sandbox
    try {
      runInNewContext(body, sandbox)
    } catch {
      continue
    }
    const boot = sandbox['__DSH_BOOT__']
    if (boot && typeof boot === 'object' && !Array.isArray(boot)) {
      return boot as ParsedBootGraph
    }
  }
  return null
}

function hasBootGraphEntry(html: string, id: string, url: string): boolean {
  const boot = extractDshBootGraph(html)
  if (!boot?.entries) return false
  return boot.entries.some((entry) => entry.id === id && entry.url === url)
}

function writeDisposableUiSeamPlugin(pkgDir: string): string {
  const libDir = join(pkgDir, 'lib')
  mkdirSync(libDir, { recursive: true })

  writeFileSync(
    join(pkgDir, 'package.json'),
    `${JSON.stringify(
      {
        name: PROBE_PKG_NAME,
        version: '0.0.1',
        type: 'module',
        main: 'lib/index.js',
        exports: {
          '.': './lib/index.js',
          './client': './lib/client.js',
        },
        dsh: {
          client: {
            platform: 'web',
            inject: [
              '@deepseek-ai/dsh-client-ui-layout',
              '@deepseek-ai/dsh-client-ui-sidebar',
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  )

  const hostEntryPath = join(libDir, 'index.js')
  writeFileSync(
    hostEntryPath,
    [
      "import { appendFileSync } from 'node:fs'",
      '',
      "export const name = 'conductable-ui-seam-probe'",
      "export const inject = ['webServer', 'clientModules', 'remoteAccess', 'connection']",
      '',
      'function record(tracePath, event, data = {}) {',
      "  appendFileSync(tracePath, JSON.stringify({ ts: new Date().toISOString(), event, ...data }) + '\\n')",
      '}',
      '',
      'export function apply(ctx) {',
      '  const tracePath = process.env.CONDUCTABLE_PROBE_TRACE',
      '  if (!tracePath) return',
      '',
      '  const disposeApi = ctx.webServer.register({',
      "    kind: 'exact',",
      "    path: '/conductable-probe/api/status',",
      "    auth: 'required',",
      '    handler(_req, res, peer) {',
      '      const payload = JSON.stringify({',
      '        ok: true,',
      "        seam: 'webServer',",
      "        principalKind: peer?.principal?.kind ?? 'unknown',",
      '      })',
      "      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })",
      '      res.end(payload)',
      '    },',
      '  })',
      '',
      '  const disposePage = ctx.webServer.register({',
      "    kind: 'exact',",
      "    path: '/conductable-probe/page',",
      "    auth: 'required',",
      '    handler(_req, res, peer) {',
      '      const kind = String(peer?.principal?.kind ?? "unknown")',
      "      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })",
      '      res.end(`<!doctype html><html><body><div id="conductable-probe-page" data-principal="${kind}">Conductable UI Seam Probe Page</div></body></html>`)',
      '    },',
      '  })',
      '',
      '  ctx.effect(() => () => {',
      '    disposeApi()',
      '    disposePage()',
      '  })',
      '',
      '  const emitGraph = () => {',
      '    const graph = ctx.clientModules.graph()',
      `    const entry = graph.entries.find((e) => e.id === ${JSON.stringify(PROBE_PKG_NAME)})`,
      '    if (entry) {',
      "      record(tracePath, 'ui-seam/registered', {",
      '        entryId: entry.id,',
      '        entryUrl: entry.url,',
      '        entryRev: entry.rev,',
      '        entryInject: entry.inject ?? [],',
      '        totalClientEntries: graph.entries.length,',
      '        hasWebServer: typeof ctx.webServer?.register === "function",',
      '        hasClientModules: typeof ctx.clientModules?.graph === "function",',
      '        hasRemoteAccess: typeof ctx.remoteAccess?.registerPolicy === "function",',
      '        hasConnection: typeof ctx.connection?.createPeer === "function",',
      '      })',
      "      record(tracePath, 'probe/done', { ok: true })",
      '      return true',
      '    }',
      '    return false',
      '  }',
      '',
      '  if (!emitGraph()) {',
      '    const unsub = ctx.clientModules.onGraphChanged(() => {',
      '      if (emitGraph()) unsub()',
      '    })',
      '    ctx.effect(() => unsub)',
      '  }',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )

  const clientEntryPath = join(libDir, 'client.js')
  writeFileSync(
    clientEntryPath,
    [
      `window.__ModuleLoader__.load({ id: ${JSON.stringify(PROBE_PKG_NAME)}, factory: (require) => {`,
      '  var module = { exports: {} }; var exports = module.exports;',
      "  const React = require('react');",
      `  const PANEL_ID = ${JSON.stringify(PROBE_PANEL_ID)};`,
      '  function ConductableProbeIcon() {',
      "    return React.createElement('span', { 'data-testid': 'conductable-probe-icon' }, 'C');",
      '  }',
      '  function ConductableProbePanel() {',
      "    return React.createElement('div', { 'data-testid': 'conductable-probe-panel' }, 'Conductable Native Panel');",
      '  }',
      `  exports.name = 'conductable-ui-seam-probe-client';`,
      `  exports.inject = ['slots', 'layout'];`,
      '  exports.apply = function apply(ctx) {',
      "    ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL_ID }, ConductableProbePanel));",
      "    ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 90, label: 'Conductable Probe' }, ConductableProbeIcon));",
      '  };',
      '  return module.exports;',
      '} });',
      '',
    ].join('\n'),
    'utf8',
  )

  return hostEntryPath
}

describe('PI-04 DSH UI extension seam probe (D326, isolated DSH_HOME)', () => {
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
  })

  it('control: hasBootGraphEntry rejects an unrelated package-name occurrence outside __DSH_BOOT__', () => {
    const fakeHtml = [
      '<!doctype html><html><head>',
      '<script>globalThis["__DSH_BOOT__"]={"rev":"r1","entries":[{"id":"@deepseek-ai/other","url":"plugins/??other.js&rev=1"}],"batches":[]};</script>',
      `</head><body><!-- ${PROBE_PKG_NAME} plugins/??fake.js --></body></html>`,
    ].join('')
    expect(hasBootGraphEntry(fakeHtml, PROBE_PKG_NAME, 'plugins/??fake.js')).toBe(false)
    expect(hasBootGraphEntry(fakeHtml, '@deepseek-ai/other', 'plugins/??other.js&rev=1')).toBe(true)
  })

  it('verifies native dsh.client + ctx.slots bundle serving and authenticated ctx.webServer routes on the real DSH host', async () => {
    const cliPath = process.env['DSH_CLI']?.trim() || resolveDshCli()
    const dshVersion = getDshVersion(cliPath)
    expect(dshVersion).toMatch(/^0\.4\.1-alpha\./)

    const workDir = makeTempDir('dsh-ui-seam-pkg')
    tempDirs.push(workDir)
    const pkgDir = join(workDir, 'ui-seam-probe')
    const hostEntryPath = writeDisposableUiSeamPlugin(pkgDir)

    const host = await createIsolatedDshHost({
      prefix: 'dsh-ui-seam',
      profile: 'web',
      cliPath,
    })
    hosts.push(host)

    const patchPath = join(host.homeDir, 'ui-seam-probe.patch.yml')
    writeFileSync(
      patchPath,
      [
        '- insert:',
        '    - id: conductable-ui-seam-probe',
        `      name: ${JSON.stringify(pathToFileURL(hostEntryPath).href)}`,
        '',
      ].join('\n'),
      'utf8',
    )
    const tracePath = join(host.homeDir, 'ui-seam-probe.jsonl')

    const proc = await host.boot({
      patches: [patchPath],
      timeoutMs: 45_000,
      extraEnv: {
        CONDUCTABLE_PROBE_TRACE: tracePath,
      },
    })

    try {
      const events = await waitForProbeTrace(tracePath, 20_000)
      const regEv = events.find((e) => e.event === 'ui-seam/registered')
      expect(regEv).toBeDefined()
      expect(regEv?.['entryId']).toBe(PROBE_PKG_NAME)
      expect(String(regEv?.['entryUrl'])).toMatch(/^plugins\/\?\?/)
      expect(regEv?.['entryInject']).toEqual([
        '@deepseek-ai/dsh-client-ui-layout',
        '@deepseek-ai/dsh-client-ui-sidebar',
      ])
      expect(regEv?.['hasWebServer']).toBe(true)
      expect(regEv?.['hasClientModules']).toBe(true)
      expect(regEv?.['hasRemoteAccess']).toBe(true)
      expect(regEv?.['hasConnection']).toBe(true)

      expect(proc.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
      expect(proc.token).toBeTruthy()
      const origin = proc.baseUrl!
      const token = proc.token!

      // 1. Unauthenticated requests to plugin webServer routes MUST be rejected with 401
      const unauthApi = await fetch(`${origin}/conductable-probe/api/status`)
      expect(unauthApi.status).toBe(401)
      const unauthPage = await fetch(`${origin}/conductable-probe/page`)
      expect(unauthPage.status).toBe(401)

      // 2. Invalid launch token is rejected (401); valid launch token exchanges for authenticated session Cookie
      const badTokenRes = await fetch(`${origin}/?token=invalid-ui-seam-token`, {
        redirect: 'manual',
      })
      expect(badTokenRes.status).toBe(401)
      const authRes = await fetch(`${origin}/?token=${encodeURIComponent(token)}`, {
        redirect: 'manual',
      })
      expect(authRes.status).toBe(303)
      const setCookie = authRes.headers.get('set-cookie')
      expect(setCookie).toBeTruthy()
      const cookieHeader = setCookie!.split(';')[0]!

      // 3. Authenticated GET / injects @conductable/ui-seam-probe with matching URL into __DSH_BOOT__
      const entryUrl = String(regEv!['entryUrl'])
      const indexRes = await fetch(`${origin}/`, { headers: { cookie: cookieHeader } })
      expect(indexRes.status).toBe(200)
      const indexHtml = await indexRes.text()
      expect(hasBootGraphEntry(indexHtml, PROBE_PKG_NAME, entryUrl)).toBe(true)

      // 4. Authenticated GET /<entryUrl> serves the plugin's browser bundle
      const bundleRes = await fetch(`${origin}/${entryUrl}`, { headers: { cookie: cookieHeader } })
      expect(bundleRes.status).toBe(200)
      const bundleJs = await bundleRes.text()
      expect(bundleJs).toContain('__ModuleLoader__.load')
      expect(bundleJs).toContain(PROBE_PKG_NAME)

      // 5. Execute the served bundle factory against a minimal __ModuleLoader__ + slots harness
      //    to verify it registers both `main` and `sidebar.panellist` and renders valid React output.
      let loadedSpec: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> } | null = null
      runInNewContext(bundleJs, {
        window: {
          __ModuleLoader__: {
            load(spec: { id: string; factory: (req: (id: string) => unknown) => Record<string, unknown> }) {
              loadedSpec = spec
            },
          },
        },
      })
      expect(loadedSpec).not.toBeNull()
      expect(loadedSpec!.id).toBe(PROBE_PKG_NAME)

      const fakeReact = {
        createElement: (type: string, props: Record<string, unknown>, ...children: unknown[]) => ({
          type,
          props,
          children,
        }),
      }
      const mod = loadedSpec!.factory((id: string) => {
        if (id === 'react') return fakeReact
        throw new Error(`Unexpected require(${id})`)
      })
      expect(mod['inject']).toEqual(['slots', 'layout'])
      const registered: Array<{ opts: Record<string, unknown>; component: () => unknown }> = []
      const applyFn = mod['apply'] as (ctx: unknown) => void
      applyFn({
        slots: {
          inject(_slotName: string, cb: () => void) {
            cb()
          },
          register(opts: Record<string, unknown>, component: () => unknown) {
            registered.push({ opts, component })
          },
        },
      })
      const mainReg = registered.find((r) => r.opts['name'] === 'main' && r.opts['key'] === PROBE_PANEL_ID)
      const sidebarReg = registered.find(
        (r) => r.opts['name'] === 'sidebar.panellist' && r.opts['id'] === PROBE_PANEL_ID,
      )
      expect(mainReg).toBeDefined()
      expect(sidebarReg).toBeDefined()
      expect(mainReg!.component()).toEqual({
        type: 'div',
        props: { 'data-testid': 'conductable-probe-panel' },
        children: ['Conductable Native Panel'],
      })

      // 6. Authenticated plugin webServer API + standalone HTML page routes succeed with owner principal
      const authApi = await fetch(`${origin}/conductable-probe/api/status`, {
        headers: { cookie: cookieHeader },
      })
      expect(authApi.status).toBe(200)
      const apiBody = (await authApi.json()) as { ok: boolean; seam: string; principalKind: string }
      expect(apiBody).toEqual({ ok: true, seam: 'webServer', principalKind: 'owner' })

      const authPage = await fetch(`${origin}/conductable-probe/page`, {
        headers: { cookie: cookieHeader },
      })
      expect(authPage.status).toBe(200)
      const pageHtml = await authPage.text()
      expect(pageHtml).toContain('id="conductable-probe-page"')
      expect(pageHtml).toContain('data-principal="owner"')
    } finally {
      await proc.shutdown()
    }

    const homeDir = host.homeDir
    await host.cleanup()
    hosts.pop()
    expect(existsSync(homeDir)).toBe(false)
  }, 90_000)
})
