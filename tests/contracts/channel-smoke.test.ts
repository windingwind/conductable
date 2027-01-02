/**
 * Contract tests for the live channel connectivity smoke runner `tests/smoke/channels.mjs`
 * (`E04-channels`, `E04-feishu`, ADR-0013, D315/D316).
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  loadProfileChannelCredentials,
  requirement,
  runChannelsLiveSmoke,
  test as smokeTestId,
} from '../smoke/channels.mjs'

function makeFeishuEventFrame(eventObj: Record<string, unknown>, seqId = 1n): Uint8Array {
  return encodePbbp2Frame({
    seqId,
    logId: 10n,
    service: 42,
    method: 1,
    headers: [{ key: 'type', value: 'event' }],
    payload: new TextEncoder().encode(JSON.stringify(eventObj)),
  })
}

function makeFakeFeishuWsCtor(framesToEmit: Uint8Array[], delayMs = 5, ackLog?: Uint8Array[]) {
  return class FakeFeishuWs extends EventTarget {
    readyState = 0
    binaryType = 'arraybuffer'
    readonly url: string
    private timers: ReturnType<typeof setTimeout>[] = []
    constructor(url: string) {
      super()
      this.url = url
      const t1 = setTimeout(() => {
        this.readyState = 1
        this.dispatchEvent(new Event('open'))
        for (let i = 0; i < framesToEmit.length; i++) {
          const frame = framesToEmit[i]!
          const t2 = setTimeout(() => {
            if (this.readyState === 1) {
              this.dispatchEvent(new MessageEvent('message', { data: frame }))
            }
          }, delayMs * (i + 1))
          this.timers.push(t2)
        }
      }, 1)
      this.timers.push(t1)
    }
    send(data: Uint8Array) {
      if (ackLog) ackLog.push(data)
    }
    close() {
      this.readyState = 3
      for (const t of this.timers) clearTimeout(t)
      this.timers = []
    }
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeProfileCreds(dshHome: string, data: Record<string, unknown>, mode = 0o600): string {
  const dir = join(dshHome, 'data', 'profiles', 'web', 'conductable-channels')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const credPath = join(dir, 'credentials.json')
  writeFileSync(credPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode })
  chmodSync(credPath, mode)
  return credPath
}

describe('tests/smoke/channels.mjs live channel smoke runner contract (E04-channels & E04-feishu)', () => {
  it('exports scripts/smoke.mjs contract identifiers', () => {
    expect(requirement).toBe('R06')
    expect(smokeTestId).toBe('E04-channels')
  })

  it('fails closed with NOT_VERIFIED, credentialsPresent=false, and ZERO network calls for missing, blank, wrong-type, or non-0600 credentials', async () => {
    const emptyHome = makeTempDir('conductable-smoke-empty-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-')
    let fetchCalls = 0
    const spyFetch = (async () => {
      fetchCalls++
      throw new Error('network must not be called')
    }) as unknown as typeof fetch

    const res = await runChannelsLiveSmoke({ dshHome: emptyHome, evidenceRoot, runId: 'run-missing', fetchImpl: spyFetch })
    expect(fetchCalls).toBe(0)
    expect(res.channels.status).toBe('NOT_VERIFIED')
    expect(res.channels.environment.credentialsPresent).toBe(false)
    expect(res.feishu.status).toBe('NOT_VERIFIED')
    expect(res.feishu.environment.credentialsPresent).toBe(false)
    expect(existsSync(join(evidenceRoot, 'E04-channels', 'run-missing', 'manifest.json'))).toBe(true)
    expect(existsSync(join(evidenceRoot, 'E04-feishu', 'run-missing', 'manifest.json'))).toBe(true)

    // Whitespace-only & wrong-type fields fail closed with 0 network calls
    const blankHome = makeTempDir('conductable-smoke-blank-')
    writeProfileCreds(blankHome, {
      telegram: { botToken: '   ', botId: 'bot1', groupChatId: '-1001', expectedHumanUserId: '1001' },
      discord: { botToken: 12345, appId: '120000000000000001', channelId: '990000000000000077', expectedHumanUserId: '980000000000000002' },
    })
    const blankRes = await runChannelsLiveSmoke({ dshHome: blankHome, evidenceRoot, runId: 'run-blank', fetchImpl: spyFetch })
    expect(fetchCalls).toBe(0)
    expect(blankRes.channels.status).toBe('NOT_VERIFIED')
    expect(blankRes.channels.environment.credentialsPresent).toBe(false)

    // Non-0600 permissions fail closed
    const permHome = makeTempDir('conductable-smoke-perm-')
    writeProfileCreds(
      permHome,
      { telegram: { botToken: `perm-${randomBytes(6).toString('hex')}`, botId: 'bot1', groupChatId: '-1001', expectedHumanUserId: '1001' } },
      0o644,
    )
    const loaded = loadProfileChannelCredentials({ dshHome: permHome })
    expect(loaded.ok).toBe(false)
    expect(loaded.reason).toContain('0600')
  })

  it('requires reply reference + per-run challenge (rejects stale/unrelated messages), records honest NOT_VERIFIED connectivity facts, and leaks zero secrets', async () => {
    const dshHome = makeTempDir('conductable-smoke-live-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-live-')
    const tgToken = `TG_SMOKE_${randomBytes(10).toString('hex')}`
    const dcToken = `DC_SMOKE_${randomBytes(10).toString('hex')}`
    const fsSecret = `FS_AS_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(10).toString('hex')}`
    const challenge = 'ack-test1234'

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
      discord: { botToken: dcToken, appId: '120000000000000001', channelId: '990000000000000077', expectedHumanUserId: '980000000000000002' },
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })

    // First verify stale/unrelated/spoofed messages from the CORRECT user do NOT count as replies,
    // and Feishu uses long-connection WS (NEVER GET /im/v1/messages?container_id_type=chat history)
    let feishuHistoryCalls = 0
    const staleWs = makeFakeFeishuWsCtor([
      makeFeishuEventFrame({
        header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
          message: { message_id: 'om_stale_1', chat_id: 'oc_smoke_group_01', content: '{"text":"unrelated"}' },
        },
      }),
      // Challenge placed only in an unrelated JSON field (not text) MUST NOT match
      makeFeishuEventFrame({
        header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
          message: {
            message_id: 'om_extra_1',
            chat_id: 'oc_smoke_group_01',
            parent_id: 'om_prompt_1',
            mentions: [{ key: '@_user_1' }],
            content: JSON.stringify({ text: '@_user_1 not the challenge', extra: challenge }),
          },
        },
      }, 2n),
      // Missing @mention evidence MUST NOT match
      makeFeishuEventFrame({
        header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
          message: {
            message_id: 'om_nomention_1',
            chat_id: 'oc_smoke_group_01',
            parent_id: 'om_prompt_1',
            content: JSON.stringify({ text: challenge }),
          },
        },
      }, 3n),
      // Missing header.app_id MUST NOT match
      makeFeishuEventFrame({
        header: { event_type: 'im.message.receive_v1' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
          message: {
            message_id: 'om_noapp_1',
            chat_id: 'oc_smoke_group_01',
            parent_id: 'om_prompt_1',
            mentions: [{ key: '@_user_1' }],
            content: JSON.stringify({ text: `@_user_1 ${challenge}` }),
          },
        },
      }, 4n),
      // Blank message_id MUST NOT match
      makeFeishuEventFrame({
        header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
          message: {
            message_id: '   ',
            chat_id: 'oc_smoke_group_01',
            parent_id: 'om_prompt_1',
            mentions: [{ key: '@_user_1' }],
            content: JSON.stringify({ text: `@_user_1 ${challenge}` }),
          },
        },
      }, 5n),
    ])
    const staleRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-stale',
      challenge,
      timeoutMs: 40,
      pollIntervalMs: 10,
      wsImpl: staleWs as unknown as typeof WebSocket,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('container_id_type=chat')) feishuHistoryCalls++
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        if (url.includes('/getUpdates')) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [{ update_id: 1, message: { message_id: 400, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 399 }, text: 'unrelated' } }],
            }),
            { status: 200 },
          )
        }
        if (url.includes('/channels/990000000000000077/messages?after=')) {
          return new Response(JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, content: 'unrelated' }]), { status: 200 })
        }
        if (url.includes('/channels/990000000000000077/messages')) return new Response(JSON.stringify({ id: '701' }), { status: 200 })
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/callback/ws/endpoint')) return new Response(JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_prompt_1' } }), { status: 200 })
        return new Response('unexpected', { status: 500 })
      }) as unknown as typeof fetch,
    })
    expect(feishuHistoryCalls).toBe(0)
    expect(staleRes.channels.status).toBe('FAIL')
    expect(staleRes.feishu.status).toBe('FAIL')

    // Now supply valid reply-referenced + challenge-bearing replies from registered humans
    // (Feishu arrives via long-connection im.message.receive_v1 with @mention, and client ACKs it)
    const ackFrames: Uint8Array[] = []
    const okWs = makeFakeFeishuWsCtor(
      [
        makeFeishuEventFrame({
          header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
            message: {
              message_id: 'om_reply_1',
              chat_id: 'oc_smoke_group_01',
              parent_id: 'om_prompt_1',
              mentions: [{ key: '@_user_1' }],
              content: JSON.stringify({ text: `@_user_1 ${challenge}` }),
            },
          },
        }, 7n),
      ],
      5,
      ackFrames,
    )
    const okRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-live-ok',
      challenge,
      timeoutMs: 1_000,
      pollIntervalMs: 10,
      wsImpl: okWs as unknown as typeof WebSocket,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('container_id_type=chat')) feishuHistoryCalls++
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        if (url.includes('/getUpdates')) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: challenge } }],
            }),
            { status: 200 },
          )
        }
        if (url.includes('/channels/990000000000000077/messages?after=')) {
          return new Response(
            JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '701' }, content: challenge }]),
            { status: 200 },
          )
        }
        if (url.includes('/channels/990000000000000077/messages')) return new Response(JSON.stringify({ id: '701' }), { status: 200 })
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/callback/ws/endpoint')) return new Response(JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_prompt_1' } }), { status: 200 })
        return new Response('unexpected', { status: 500 })
      }) as unknown as typeof fetch,
    })
    expect(feishuHistoryCalls).toBe(0)
    expect(ackFrames.length).toBeGreaterThanOrEqual(1)
    expect(decodePbbp2Frame(ackFrames[0]!).seqId).toBe(7n)

    // Honest evidence: raw connectivity probes observe connectivity and keep aggregate E04 NOT_VERIFIED
    expect(okRes.channels.status).toBe('NOT_VERIFIED')
    expect((okRes.channels.actual.liveConnectivity as { telegram: { status: string }; discord: { status: string } }).telegram.status).toBe('OBSERVED')
    expect((okRes.channels.actual.liveConnectivity as { telegram: { status: string }; discord: { status: string } }).discord.status).toBe('OBSERVED')
    expect(okRes.feishu.status).toBe('NOT_VERIFIED')
    expect((okRes.feishu.actual.liveConnectivity as { feishu: { status: string } }).feishu.status).toBe('OBSERVED')
    // Unexercised E04-feishu sub-criteria MUST remain false (never fabricated!)
    expect(okRes.feishu.actual.distinctHumanRoutingVerified).toBe(false)
    expect(okRes.feishu.actual.cardCallbackVerified).toBe(false)
    expect(okRes.feishu.actual.groupImpersonationRefused).toBe(false)
    expect(okRes.feishu.actual.fourSecretIsolationVerified).toBe(false)

    for (const dir of okRes.dirs) {
      for (const file of ['manifest.json', 'redacted.log', 'trace.jsonl']) {
        const raw = readFileSync(join(dir, file), 'utf8')
        for (const s of [tgToken, dcToken, fsSecret, fsTenant]) expect(raw).not.toContain(s)
      }
    }
  })

  it('rejects a late valid reply after timeoutMs and propagates E04-feishu FAIL to cliResult on mixed outcomes', async () => {
    const dshHome = makeTempDir('conductable-smoke-late-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-late-')
    const tgToken = `TG_LATE_${randomBytes(8).toString('hex')}`
    const dcToken = `DC_LATE_${randomBytes(8).toString('hex')}`
    const fsSecret = `FS_MIX_${randomBytes(8).toString('hex')}`
    const challenge = 'ack-late1234'

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
    })
    const lateRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-late',
      challenge,
      timeoutMs: 15,
      pollIntervalMs: 5,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        await new Promise((r) => setTimeout(r, 60))
        return new Response(
          JSON.stringify({
            ok: true,
            result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: challenge } }],
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
    })
    expect(lateRes.channels.status).toBe('FAIL')

    // Mixed result: Telegram & Discord observed, Feishu token code 999 fails -> cliResult propagates FAIL
    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
      discord: { botToken: dcToken, appId: '120000000000000001', channelId: '990000000000000077', expectedHumanUserId: '980000000000000002' },
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })
    const mixedRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-mixed',
      challenge,
      timeoutMs: 500,
      pollIntervalMs: 10,
      writeChannelsManifest: false,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 })
        if (url.includes('/getUpdates')) {
          return new Response(JSON.stringify({ ok: true, result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: challenge } }] }), { status: 200 })
        }
        if (url.includes('/channels/990000000000000077/messages?after=')) {
          return new Response(JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '701' }, content: challenge }]), { status: 200 })
        }
        if (url.includes('/channels/990000000000000077/messages')) return new Response(JSON.stringify({ id: '701' }), { status: 200 })
        return new Response(JSON.stringify({ code: 999, msg: 'invalid app_secret' }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(mixedRes.channels.status).toBe('NOT_VERIFIED')
    expect(mixedRes.feishu.status).toBe('FAIL')
    expect(mixedRes.cliResult.status).toBe('NOT_VERIFIED')
    expect(mixedRes.cliResult.exitStatus).toBe('FAIL')
    // Single writer: when writeChannelsManifest=false, E04-channels manifest.json is left to scripts/smoke.mjs
    expect(existsSync(join(evidenceRoot, 'E04-channels', 'run-mixed', 'manifest.json'))).toBe(false)
    expect(existsSync(join(evidenceRoot, 'E04-feishu', 'run-mixed', 'manifest.json'))).toBe(true)
  })

  it('dispatcher subprocess writes one complete scanned directory per row, keeps row statuses independent, and exits 1 on Feishu failure', () => {
    const repoRoot = resolve(import.meta.dirname, '../..')
    const dshHome = makeTempDir('conductable-smoke-cli-home-')
    const workDir = makeTempDir('conductable-smoke-cli-cwd-')
    const tgToken = `TG_CLI_${randomBytes(8).toString('hex')}`
    const dcToken = `DC_CLI_${randomBytes(8).toString('hex')}`
    const fsSecret = `FS_CLI_${randomBytes(8).toString('hex')}`

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
      discord: { botToken: dcToken, appId: '120000000000000001', channelId: '990000000000000077', expectedHumanUserId: '980000000000000002' },
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })

    // Preload module stubbing globalThis.fetch in the child process so zero external network calls occur
    const preloadPath = join(workDir, 'stub-fetch.mjs')
    writeFileSync(
      preloadPath,
      `let lastChallenge = '';
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const body = typeof init?.body === 'string' ? init.body : '';
  const m = body.match(/ack-[A-Za-z0-9]+/);
  if (m) lastChallenge = m[0];
  if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 });
  if (url.includes('/getUpdates')) return new Response(JSON.stringify({ ok: true, result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: lastChallenge } }] }), { status: 200 });
  if (url.includes('/channels/990000000000000077/messages?after=')) return new Response(JSON.stringify([{ id: '702', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '701' }, content: lastChallenge }]), { status: 200 });
  if (url.includes('/channels/990000000000000077/messages')) return new Response(JSON.stringify({ id: '701' }), { status: 200 });
  return new Response(JSON.stringify({ code: 999, msg: 'feishu auth failed' }), { status: 200 });
};
`,
      'utf8',
    )

    // Run real scripts/smoke.mjs channels in an isolated evidence cwd (symlinking tests/ + scripts/ + packages/)
    const child = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preloadPath).href, resolve(repoRoot, 'scripts/smoke.mjs'), 'channels'],
      {
        cwd: repoRoot,
        env: { ...process.env, CONDUCTABLE_TEST_DSH_HOME: dshHome },
        encoding: 'utf8',
      },
    )

    expect(child.status).toBe(1)
    const match = child.stderr.match(/Evidence:\s*(\S+)/)
    expect(match).not.toBeNull()
    const chDir = resolve(repoRoot, match![1]!)
    const runId = chDir.split('/').pop()!
    const fsDir = resolve(repoRoot, 'artifacts/evidence/E04-feishu', runId)
    try {
      // Single complete directory per row (shared runId) containing manifest.json, redacted.log, trace.jsonl
      expect(readdirSync(chDir).toSorted()).toEqual(['manifest.json', 'redacted.log', 'trace.jsonl'])
      expect(readdirSync(fsDir).toSorted()).toEqual(['manifest.json', 'redacted.log', 'trace.jsonl'])
      const chManifest = JSON.parse(readFileSync(join(chDir, 'manifest.json'), 'utf8'))
      const fsManifest = JSON.parse(readFileSync(join(fsDir, 'manifest.json'), 'utf8'))
      expect(chManifest.status).toBe('NOT_VERIFIED')
      expect(fsManifest.status).toBe('FAIL')
      for (const s of [tgToken, dcToken, fsSecret]) {
        expect(JSON.stringify(chManifest)).not.toContain(s)
        expect(JSON.stringify(fsManifest)).not.toContain(s)
      }
    } finally {
      rmSync(chDir, { recursive: true, force: true })
      rmSync(fsDir, { recursive: true, force: true })
    }
  })

  it('catches secret leaks via post-run canary scan and fails closed without echoing the secret', async () => {
    const dshHome = makeTempDir('conductable-smoke-canary-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-canary-')
    const fsSecret = `FS_LEAK_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(10).toString('hex')}`
    const challenge = 'ack-canary01'

    writeProfileCreds(dshHome, {
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })

    const res = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-canary-hit',
      challenge,
      timeoutMs: 300,
      pollIntervalMs: 10,
      injectTraceHook: () => [{ leaked: Buffer.from(fsSecret, 'utf8').toString('base64') }],
      wsImpl: makeFakeFeishuWsCtor([
        makeFeishuEventFrame({
          header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
            message: { message_id: 'om_reply_1', chat_id: 'oc_smoke_group_01', parent_id: 'om_prompt_1', mentions: [{ key: '@_user_1' }], content: JSON.stringify({ text: `@_user_1 ${challenge}` }) },
          },
        }),
      ]) as unknown as typeof WebSocket,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/callback/ws/endpoint')) return new Response(JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=chat_id')) return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_prompt_1' } }), { status: 200 })
        return new Response('unexpected', { status: 500 })
      }) as unknown as typeof fetch,
    })

    expect(res.feishu.status).toBe('FAIL')
    expect((res.feishu.actual as { canaryScanClean?: boolean }).canaryScanClean).toBe(false)
    expect(res.cliResult.status).toBe('FAIL')
    expect(JSON.stringify(res)).not.toContain(fsSecret)
    for (const dir of res.dirs) {
      for (const file of ['manifest.json', 'redacted.log', 'trace.jsonl']) {
        const raw = readFileSync(join(dir, file), 'utf8')
        expect(raw).not.toContain(fsSecret)
        expect(raw).not.toContain(Buffer.from(fsSecret, 'utf8').toString('base64'))
      }
    }
  })

  it('dispatcher subprocess replaces tainted manifest/log/trace on canary hit in reply message_id and exits 1 with zero secret bytes on disk', () => {
    const repoRoot = resolve(import.meta.dirname, '../..')
    const dshHome = makeTempDir('conductable-smoke-taint-home-')
    const workDir = makeTempDir('conductable-smoke-taint-cwd-')
    const tgToken = `TG_ECHO_${randomBytes(8).toString('hex')}`

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
    })

    const preloadPath = join(workDir, 'stub-taint-fetch.mjs')
    writeFileSync(
      preloadPath,
      `let lastChallenge = '';
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const body = typeof init?.body === 'string' ? init.body : '';
  const m = body.match(/ack-[A-Za-z0-9]+/);
  if (m) lastChallenge = m[0];
  if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 });
  return new Response(JSON.stringify({ ok: true, result: [{ update_id: 2, message: { message_id: ${JSON.stringify(`echo_${tgToken}`)}, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: lastChallenge } }] }), { status: 200 });
};
`,
      'utf8',
    )

    const child = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preloadPath).href, resolve(repoRoot, 'scripts/smoke.mjs'), 'channels'],
      { cwd: repoRoot, env: { ...process.env, CONDUCTABLE_TEST_DSH_HOME: dshHome }, encoding: 'utf8' },
    )
    expect(child.status).toBe(1)
    const match = child.stderr.match(/Evidence:\s*(\S+)/)
    expect(match).not.toBeNull()
    const chDir = resolve(repoRoot, match![1]!)
    const runId = chDir.split('/').pop()!
    const fsDir = resolve(repoRoot, 'artifacts/evidence/E04-feishu', runId)
    try {
      const chManifest = JSON.parse(readFileSync(join(chDir, 'manifest.json'), 'utf8'))
      expect(chManifest.status).toBe('FAIL')
      expect(chManifest.actual.canaryScanClean).toBe(false)
      for (const dir of [chDir, fsDir]) {
        for (const file of ['manifest.json', 'redacted.log', 'trace.jsonl']) {
          const raw = readFileSync(join(dir, file), 'utf8')
          expect(raw).not.toContain(tgToken)
        }
      }
    } finally {
      rmSync(chDir, { recursive: true, force: true })
      rmSync(fsDir, { recursive: true, force: true })
    }
  })

  it('dispatcher subprocess scrubs tainted files on persistent E04-channels or E04-feishu canary hits, keeps minimal secret-free FAIL manifests, and preserves sibling runs', () => {
    const repoRoot = resolve(import.meta.dirname, '../..')

    // Case A: Every-write persistent hit in E04-channels (leaked-extra.txt planted on EVERY manifest write)
    const dshHomeA = makeTempDir('conductable-smoke-persist-ch-home-')
    const workDirA = makeTempDir('conductable-smoke-persist-ch-cwd-')
    const tgToken = `TG_PERSIST_${randomBytes(8).toString('hex')}`
    writeProfileCreds(dshHomeA, {
      telegram: { botToken: tgToken, botId: 'bot42', groupChatId: '-100999', expectedHumanUserId: '10001' },
    })
    const preloadA = join(workDirA, 'stub-persist-ch.mjs')
    writeFileSync(
      preloadA,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const origWrite = fs.writeFileSync;
fs.writeFileSync = function (file, data, opts) {
  const res = origWrite.call(this, file, data, opts);
  if (typeof file === 'string' && file.endsWith('E04-channels' + path.sep + path.basename(path.dirname(file)) + path.sep + 'manifest.json')) {
    origWrite.call(this, path.join(path.dirname(file), 'leaked-extra.txt'), ${JSON.stringify(tgToken)}, 'utf8');
  }
  return res;
};
syncBuiltinESMExports();
let lastChallenge = '';
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const body = typeof init?.body === 'string' ? init.body : '';
  const m = body.match(/ack-[A-Za-z0-9]+/);
  if (m) lastChallenge = m[0];
  if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), { status: 200 });
  return new Response(JSON.stringify({ ok: true, result: [{ update_id: 2, message: { message_id: 503, chat: { id: -100999 }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 501 }, text: lastChallenge } }] }), { status: 200 });
};
`,
      'utf8',
    )
    symlinkSync(resolve(repoRoot, 'tests'), join(workDirA, 'tests'))
    const siblingA = join(workDirA, 'artifacts/evidence/E04-feishu/concurrent-sibling')
    mkdirSync(siblingA, { recursive: true })
    writeFileSync(join(siblingA, 'manifest.json'), '{"status":"NOT_VERIFIED"}\n', 'utf8')

    const childA = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preloadA).href, resolve(repoRoot, 'scripts/smoke.mjs'), 'channels'],
      { cwd: workDirA, env: { ...process.env, CONDUCTABLE_TEST_DSH_HOME: dshHomeA }, encoding: 'utf8' },
    )
    expect(childA.status).toBe(1)
    expect(childA.stderr).toContain('secret leak detected')
    expect(childA.stderr).not.toContain(tgToken)

    // Minimal secret-free FAIL manifest survives for IC assembly (listSameCommitFailedRuns), tainted extra file deleted
    const chRunsA = readdirSync(join(workDirA, 'artifacts/evidence/E04-channels'))
    expect(chRunsA).toHaveLength(1)
    const chDirA = join(workDirA, 'artifacts/evidence/E04-channels', chRunsA[0]!)
    expect(readdirSync(chDirA)).toEqual(['manifest.json'])
    const chManifestA = JSON.parse(readFileSync(join(chDirA, 'manifest.json'), 'utf8'))
    expect(chManifestA.status).toBe('FAIL')
    expect(chManifestA.command).toBe('pnpm test:smoke:channels')
    expect(chManifestA.notes).toBe('secret leak detected')
    expect(readFileSync(join(chDirA, 'manifest.json'), 'utf8')).not.toContain(tgToken)
    expect(readFileSync(join(siblingA, 'manifest.json'), 'utf8')).toBe('{"status":"NOT_VERIFIED"}\n')

    // Case B: Every-write persistent hit in E04-feishu (extra.txt planted on EVERY E04-feishu manifest write)
    const dshHomeB = makeTempDir('conductable-smoke-persist-fs-home-')
    const workDirB = makeTempDir('conductable-smoke-persist-fs-cwd-')
    const fsSecret = `FS_PERSIST_${randomBytes(8).toString('hex')}`
    const fsTenant = `FS_TT_${randomBytes(8).toString('hex')}`
    writeProfileCreds(dshHomeB, {
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, groupChatId: 'oc_smoke_group_01', expectedHumanOpenId: 'ou_smokehuman_001' },
    })
    const preloadB = join(workDirB, 'stub-persist-fs.mjs')
    writeFileSync(
      preloadB,
      `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
const origWrite = fs.writeFileSync;
fs.writeFileSync = function (file, data, opts) {
  const res = origWrite.call(this, file, data, opts);
  if (typeof file === 'string' && file.endsWith('E04-feishu' + path.sep + path.basename(path.dirname(file)) + path.sep + 'manifest.json')) {
    origWrite.call(this, path.join(path.dirname(file), 'extra.txt'), ${JSON.stringify(fsSecret)}, 'utf8');
  }
  return res;
};
syncBuiltinESMExports();
let lastChallenge = '';
let activeWs = null;
function encVarint(v) {
  let n = BigInt(v); const out = [];
  do { let b = Number(n & 0x7fn); n >>= 7n; if (n > 0n) b |= 0x80; out.push(b); } while (n > 0n);
  return Uint8Array.from(out);
}
function encLD(f, bytes) {
  const a = encVarint((f << 3) | 2), b = encVarint(bytes.length), out = new Uint8Array(a.length + b.length + bytes.length);
  out.set(a, 0); out.set(b, a.length); out.set(bytes, a.length + b.length); return out;
}
function makeFrame(obj) {
  const enc = new TextEncoder();
  const parts = [encVarint(8), encVarint(1), encVarint(32), encVarint(1), encLD(8, enc.encode(JSON.stringify(obj)))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let pos = 0; for (const p of parts) { out.set(p, pos); pos += p.length; } return out;
}
globalThis.WebSocket = class FakeWs extends EventTarget {
  readyState = 0; binaryType = 'arraybuffer';
  constructor() { super(); activeWs = this; setTimeout(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); }, 1); }
  send() {}
  close() { this.readyState = 3; }
};
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const body = typeof init?.body === 'string' ? init.body : '';
  const m = body.match(/ack-[A-Za-z0-9]+/);
  if (m) lastChallenge = m[0];
  if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: ${JSON.stringify(fsTenant)}, expire: 7200 }), { status: 200 });
  if (url.includes('/callback/ws/endpoint')) return new Response(JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 });
  if (url.includes('/im/v1/messages?receive_id_type=chat_id')) {
    setTimeout(() => {
      if (activeWs?.readyState === 1) {
        activeWs.dispatchEvent(new MessageEvent('message', { data: makeFrame({
          header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
          event: { sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } }, message: { message_id: 'om_reply_1', chat_id: 'oc_smoke_group_01', parent_id: 'om_prompt_1', mentions: [{ key: '@_user_1' }], content: JSON.stringify({ text: '@_user_1 ' + lastChallenge }) } },
        }) }));
      }
    }, 5);
    return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_prompt_1' } }), { status: 200 });
  }
  return new Response('unexpected', { status: 500 });
};
`,
      'utf8',
    )
    symlinkSync(resolve(repoRoot, 'tests'), join(workDirB, 'tests'))
    const siblingB = join(workDirB, 'artifacts/evidence/E04-feishu/concurrent-sibling')
    mkdirSync(siblingB, { recursive: true })
    writeFileSync(join(siblingB, 'manifest.json'), '{"status":"NOT_VERIFIED"}\n', 'utf8')

    const childB = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preloadB).href, resolve(repoRoot, 'scripts/smoke.mjs'), 'channels'],
      { cwd: workDirB, env: { ...process.env, CONDUCTABLE_TEST_DSH_HOME: dshHomeB }, encoding: 'utf8' },
    )
    expect(childB.status).toBe(1)
    expect(childB.stderr).not.toContain(fsSecret)
    const fsRunsB = readdirSync(join(workDirB, 'artifacts/evidence/E04-feishu')).filter((d) => d !== 'concurrent-sibling')
    expect(fsRunsB).toHaveLength(1)
    const fsDirB = join(workDirB, 'artifacts/evidence/E04-feishu', fsRunsB[0]!)
    expect(readdirSync(fsDirB)).toEqual(['manifest.json'])
    const fsManifestB = JSON.parse(readFileSync(join(fsDirB, 'manifest.json'), 'utf8'))
    expect(fsManifestB.status).toBe('FAIL')
    expect(fsManifestB.notes).toBe('secret leak detected')
    expect(readFileSync(join(fsDirB, 'manifest.json'), 'utf8')).not.toContain(fsSecret)
    expect(readFileSync(join(siblingB, 'manifest.json'), 'utf8')).toBe('{"status":"NOT_VERIFIED"}\n')
  })

  it('supports DM-only mode for Telegram, Discord, and Feishu and rejects group replies in DM mode', async () => {
    const dshHome = makeTempDir('conductable-smoke-dm-')
    const evidenceRoot = makeTempDir('conductable-smoke-ev-dm-')
    const tgToken = `TG_DM_${randomBytes(10).toString('hex')}`
    const dcToken = `DC_DM_${randomBytes(10).toString('hex')}`
    const fsSecret = `FS_DM_${randomBytes(10).toString('hex')}`
    const fsTenant = `FS_DMTT_${randomBytes(10).toString('hex')}`
    const challenge = 'ack-dm001234'

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', expectedHumanUserId: '10001' },
      discord: { botToken: dcToken, appId: '120000000000000001', expectedHumanUserId: '980000000000000002' },
      feishu: { domain: 'feishu', appId: 'cli_smokeA', appSecret: fsSecret, expectedHumanOpenId: 'ou_smokehuman_001' },
    })

    // Negative control 1: group/wrong-chat replies MUST NEVER count in DM mode (assert EVERY platform independently)
    const groupRejectedRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-dm-reject-group',
      challenge,
      timeoutMs: 40,
      pollIntervalMs: 10,
      wsImpl: makeFakeFeishuWsCtor([
        // Feishu (a): wrong chat_type ('group') with expected p2p chat_id
        makeFeishuEventFrame({
          header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
            message: {
              message_id: 'om_group_reply',
              chat_id: 'oc_p2p_01',
              chat_type: 'group',
              parent_id: 'om_dm_prompt',
              content: JSON.stringify({ text: challenge }),
            },
          },
        }),
        // Feishu (b): valid chat_type ('p2p') with wrong chat_id
        makeFeishuEventFrame({
          header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
            message: {
              message_id: 'om_wrong_p2p',
              chat_id: 'oc_other_p2p',
              chat_type: 'p2p',
              parent_id: 'om_dm_prompt',
              content: JSON.stringify({ text: challenge }),
            },
          },
        }, 2n),
      ]) as unknown as typeof WebSocket,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 601 } }), { status: 200 })
        if (url.includes('/getUpdates')) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [
                // Telegram (a): non-private chat with expected chat.id
                { update_id: 1, message: { message_id: 602, chat: { id: 10001, type: 'supergroup' }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 601 }, text: challenge } },
                // Telegram (b): private chat with wrong chat.id
                { update_id: 2, message: { message_id: 603, chat: { id: 99999, type: 'private' }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 601 }, text: challenge } },
              ],
            }),
            { status: 200 },
          )
        }
        if (url.endsWith('/users/@me/channels')) return new Response(JSON.stringify({ id: '770000000000000001', type: 1 }), { status: 200 })
        if (url.includes('/channels/770000000000000001/messages?after=')) {
          return new Response(JSON.stringify([{ id: '802', guild_id: '550000000000000001', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '801' }, content: challenge }]), { status: 200 })
        }
        if (url.includes('/channels/770000000000000001/messages')) return new Response(JSON.stringify({ id: '801' }), { status: 200 })
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/callback/ws/endpoint')) return new Response(JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=open_id')) return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_dm_prompt', chat_id: 'oc_p2p_01' } }), { status: 200 })
        return new Response('unexpected', { status: 500 })
      }) as unknown as typeof fetch,
    })
    expect(groupRejectedRes.channels.status).toBe('FAIL')
    expect(groupRejectedRes.feishu.status).toBe('FAIL')
    const rejCh = groupRejectedRes.channels.actual.liveConnectivity as {
      telegram: { status: string; mode: string }
      discord: { status: string; mode: string }
    }
    const rejFs = groupRejectedRes.feishu.actual.liveConnectivity as { feishu: { status: string; mode: string; reason?: string } }
    expect(rejCh.telegram.status).toBe('FAILED')
    expect(rejCh.telegram.mode).toBe('dm')
    expect(rejCh.discord.status).toBe('FAILED')
    expect(rejCh.discord.mode).toBe('dm')
    expect(rejFs.feishu.status).toBe('FAILED')
    expect(rejFs.feishu.mode).toBe('dm')
    expect(rejFs.feishu.reason).toContain('DM reply')

    // Negative control 2: Discord POST /users/@me/channels with missing type OR non-DM type (0) MUST fail with ZERO message calls
    for (const [label, payload] of [
      ['missing-type', { id: '770000000000000001' }],
      ['guild-type', { id: '770000000000000001', type: 0 }],
    ] as const) {
      let dcMessageCalls = 0
      const dcOnlyHome = makeTempDir(`conductable-smoke-dc-${label}-`)
      writeProfileCreds(dcOnlyHome, {
        discord: { botToken: dcToken, appId: '120000000000000001', expectedHumanUserId: '980000000000000002' },
      })
      const dcBad = await runChannelsLiveSmoke({
        dshHome: dcOnlyHome,
        evidenceRoot,
        runId: `run-dc-${label}`,
        challenge,
        timeoutMs: 100,
        pollIntervalMs: 10,
        fetchImpl: (async (input: string | URL) => {
          const url = String(input)
          if (url.endsWith('/users/@me/channels')) return new Response(JSON.stringify(payload), { status: 200 })
          if (url.includes('/channels/')) dcMessageCalls++
          return new Response('should not be called', { status: 500 })
        }) as unknown as typeof fetch,
      })
      expect(dcMessageCalls).toBe(0)
      expect(dcBad.channels.status).toBe('FAIL')
      expect((dcBad.channels.actual.liveConnectivity as { discord: { status: string; mode: string } }).discord.status).toBe('FAILED')
    }

    // Positive DM-only control across all three platforms
    let sentTgChatId = ''
    let createdDcRecipient = ''
    let feishuReceiveType = ''
    let feishuHistoryCalls = 0
    const dmOkRes = await runChannelsLiveSmoke({
      dshHome,
      evidenceRoot,
      runId: 'run-dm-ok',
      challenge,
      timeoutMs: 1_000,
      pollIntervalMs: 10,
      wsImpl: makeFakeFeishuWsCtor([
        makeFeishuEventFrame({
          header: { event_type: 'im.message.receive_v1', app_id: 'cli_smokeA' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_smokehuman_001' } },
            message: {
              message_id: 'om_p2p_reply',
              chat_id: 'oc_p2p_01',
              chat_type: 'p2p',
              parent_id: 'om_dm_prompt',
              content: JSON.stringify({ text: challenge }),
            },
          },
        }),
      ]) as unknown as typeof WebSocket,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
        if (url.includes('container_id_type=chat')) feishuHistoryCalls++
        if (url.includes('/sendMessage')) {
          sentTgChatId = String(body.chat_id ?? '')
          return new Response(JSON.stringify({ ok: true, result: { message_id: 601 } }), { status: 200 })
        }
        if (url.includes('/getUpdates')) {
          return new Response(
            JSON.stringify({
              ok: true,
              result: [{ update_id: 2, message: { message_id: 603, chat: { id: 10001, type: 'private' }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 601 }, text: challenge } }],
            }),
            { status: 200 },
          )
        }
        if (url.endsWith('/users/@me/channels')) {
          createdDcRecipient = String(body.recipient_id ?? '')
          return new Response(JSON.stringify({ id: '770000000000000001', type: 1 }), { status: 200 })
        }
        if (url.includes('/channels/770000000000000001/messages?after=')) {
          return new Response(JSON.stringify([{ id: '803', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '801' }, content: challenge }]), { status: 200 })
        }
        if (url.includes('/channels/770000000000000001/messages')) return new Response(JSON.stringify({ id: '801' }), { status: 200 })
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        if (url.includes('/callback/ws/endpoint')) return new Response(JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 })
        if (url.includes('/im/v1/messages?receive_id_type=')) {
          feishuReceiveType = new URL(url).searchParams.get('receive_id_type') ?? ''
          return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_dm_prompt', chat_id: 'oc_p2p_01' } }), { status: 200 })
        }
        return new Response('unexpected', { status: 500 })
      }) as unknown as typeof fetch,
    })

    expect(sentTgChatId).toBe('10001')
    expect(createdDcRecipient).toBe('980000000000000002')
    expect(feishuReceiveType).toBe('open_id')
    expect(feishuHistoryCalls).toBe(0)
    expect(dmOkRes.channels.status).toBe('NOT_VERIFIED')
    expect(dmOkRes.feishu.status).toBe('NOT_VERIFIED')
    const chConn = dmOkRes.channels.actual.liveConnectivity as { telegram: { status: string; mode: string }; discord: { status: string; mode: string } }
    const fsConn = dmOkRes.feishu.actual.liveConnectivity as { feishu: { status: string; mode: string } }
    expect(chConn.telegram.status).toBe('OBSERVED')
    expect(chConn.telegram.mode).toBe('dm')
    expect(chConn.discord.status).toBe('OBSERVED')
    expect(chConn.discord.mode).toBe('dm')
    expect(fsConn.feishu.status).toBe('OBSERVED')
    expect(fsConn.feishu.mode).toBe('dm')
    for (const dir of dmOkRes.dirs) {
      for (const file of ['manifest.json', 'redacted.log', 'trace.jsonl']) {
        const raw = readFileSync(join(dir, file), 'utf8')
        for (const s of [tgToken, dcToken, fsSecret, fsTenant]) expect(raw).not.toContain(s)
      }
    }
  })
})
