/**
 * Contract tests for the guided live channel session runner `tests/smoke/channel-session.mjs`
 * (owner D325, G2 DM-only sequential session extensible for G3 pairing & G1 commands).
 */
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  parseSessionArgs,
  runGuidedChannelSession,
  runGuidedChannelSessionCli,
} from '../smoke/channel-session.mjs'
import { encodePbbp2Frame, expandSecretForms } from '../smoke/channels.mjs'
import { scanEvidenceDir } from '../../tools/evidence-index/index.mjs'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function writeProfileCreds(dshHome: string, data: Record<string, unknown>): void {
  const dir = join(dshHome, 'data', 'profiles', 'web', 'conductable-channels')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const credPath = join(dir, 'credentials.json')
  writeFileSync(credPath, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 })
  chmodSync(credPath, 0o600)
}

function makeBufferStream() {
  let text = ''
  return {
    stream: {
      write(chunk: string) {
        text += String(chunk)
        return true
      },
    },
    read: () => text,
  }
}

function makeFakeFeishuWsCtor(challenge: string) {
  const frame = encodePbbp2Frame({
    seqId: 1n,
    logId: 2n,
    service: 42,
    method: 1,
    headers: [{ key: 'type', value: 'event' }],
    payload: new TextEncoder().encode(
      JSON.stringify({
        header: { event_type: 'im.message.receive_v1', app_id: 'cli_sessA' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_sesshuman_001' } },
          message: {
            message_id: 'om_p2p_reply',
            chat_id: 'oc_p2p_01',
            chat_type: 'p2p',
            parent_id: 'om_dm_prompt',
            content: JSON.stringify({ text: challenge }),
          },
        },
      }),
    ),
  })
  return class FakeWs extends EventTarget {
    readyState = 0
    binaryType = 'arraybuffer'
    private timers: ReturnType<typeof setTimeout>[] = []
    constructor() {
      super()
      this.timers.push(
        setTimeout(() => {
          this.readyState = 1
          this.dispatchEvent(new Event('open'))
          this.timers.push(
            setTimeout(() => {
              if (this.readyState === 1) this.dispatchEvent(new MessageEvent('message', { data: frame }))
            }, 5),
          )
        }, 1),
      )
    }
    send() {}
    close() {
      this.readyState = 3
      for (const t of this.timers) clearTimeout(t)
      this.timers = []
    }
  }
}

describe('tests/smoke/channel-session.mjs guided live channel session (D325)', () => {
  it('runs Telegram, Discord, and Feishu DM probes strictly in sequence, prints human guidance, supports G3/G1 extraSteps, writes ONE manifest, and leaks zero secrets', async () => {
    const dshHome = makeTempDir('conductable-sess-home-')
    const evidenceRoot = makeTempDir('conductable-sess-ev-')
    const tgToken = `TG_SESS_${randomBytes(8).toString('hex')}`
    const dcToken = `DC_SESS_${randomBytes(8).toString('hex')}`
    const fsSecret = `FS_SESS_${randomBytes(8).toString('hex')}`
    const fsTenant = `FS_STT_${randomBytes(8).toString('hex')}`
    const challenge = 'ack-sess1234'

    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', expectedHumanUserId: '10001' },
      discord: { botToken: dcToken, appId: '120000000000000001', expectedHumanUserId: '980000000000000002' },
      feishu: { domain: 'feishu', appId: 'cli_sessA', appSecret: fsSecret, expectedHumanOpenId: 'ou_sesshuman_001' },
    })

    const callOrder: string[] = []
    const out = makeBufferStream()
    const pairCodeCanary = `PAIR_SESS_${randomBytes(6).toString('hex')}`
    const res = await runGuidedChannelSession({
      dshHome,
      profile: 'web',
      evidenceRoot,
      runId: 'run-sess-ok',
      challenge,
      timeoutMs: 1_000,
      pollIntervalMs: 5,
      stdout: out.stream,
      wsImpl: makeFakeFeishuWsCtor(challenge) as unknown as typeof WebSocket,
      extraSecrets: [{ label: 'pairingCode', value: pairCodeCanary }],
      pairingHandler: async () => {
        callOrder.push('g3:pair')
        return { status: 'OBSERVED', senderBindingVerified: true, challengeMatched: true }
      },
      extraSteps: [
        {
          id: 'g1-command-placeholder',
          phase: 'G1',
          channel: null,
          title: 'Command check',
          instructions: () => 'Human: run /status.',
          run: async () => {
            callOrder.push('g1')
            return { status: 'OBSERVED', senderBindingVerified: true, challengeMatched: true }
          },
        },
      ],
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) {
          callOrder.push('telegram:send')
          return new Response(JSON.stringify({ ok: true, result: { message_id: 601 } }), { status: 200 })
        }
        if (url.includes('/getUpdates')) {
          callOrder.push('telegram:poll')
          return new Response(
            JSON.stringify({
              ok: true,
              result: [{ update_id: 1, message: { message_id: 602, chat: { id: 10001, type: 'private' }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 601 }, text: challenge } }],
            }),
            { status: 200 },
          )
        }
        if (url.endsWith('/users/@me/channels')) {
          callOrder.push('discord:dm')
          return new Response(JSON.stringify({ id: '770000000000000001', type: 1 }), { status: 200 })
        }
        if (url.includes('/channels/770000000000000001/messages?after=')) {
          callOrder.push('discord:poll')
          return new Response(JSON.stringify([{ id: '802', author: { id: '980000000000000002', bot: false }, message_reference: { message_id: '801' }, content: challenge }]), { status: 200 })
        }
        if (url.includes('/channels/770000000000000001/messages')) {
          callOrder.push('discord:send')
          return new Response(JSON.stringify({ id: '801' }), { status: 200 })
        }
        if (url.includes('/tenant_access_token/internal')) {
          callOrder.push('feishu:token')
          return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        }
        if (url.includes('/callback/ws/endpoint')) {
          return new Response(JSON.stringify({ code: 0, data: { URL: 'wss://feishu.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 })
        }
        if (url.includes('/im/v1/messages?receive_id_type=open_id')) {
          callOrder.push('feishu:send')
          return new Response(JSON.stringify({ code: 0, data: { message_id: 'om_dm_prompt', chat_id: 'oc_p2p_01' } }), { status: 200 })
        }
        return new Response('unexpected', { status: 500 })
      }) as unknown as typeof fetch,
    })

    expect(res.exitCode).toBe(0)
    expect(callOrder).toEqual(['telegram:send', 'telegram:poll', 'discord:dm', 'discord:send', 'discord:poll', 'feishu:token', 'feishu:send', 'g3:pair', 'g1'])
    expect(out.read()).toContain('[Step 1/5] Telegram live reply & sender binding (dm mode)')
    expect(out.read()).toContain('[Step 2/5] Discord live reply & sender binding (dm mode)')
    expect(out.read()).toContain('[Step 3/5] Feishu/Lark live reply & sender binding (dm mode)')
    expect(out.read()).toContain('[Step 4/5] Channel DM /pair <code> binding')
    expect(out.read()).toContain('[Step 5/5] Command check')
    expect(existsSync(res.manifestPath)).toBe(true)

    const manifest = JSON.parse(readFileSync(res.manifestPath, 'utf8')) as {
      status: string
      plannedPhases: Record<string, string>
      steps: Array<{ id: string; status: string }>
    }
    expect(manifest.status).toBe('NOT_VERIFIED')
    expect(manifest.plannedPhases).toEqual({ G2: 'active', G3: 'active', G1: 'active' })
    expect(manifest.steps.map((s) => `${s.id}:${s.status}`)).toEqual([
      'g2-telegram-connectivity:OBSERVED',
      'g2-discord-connectivity:OBSERVED',
      'g2-feishu-connectivity:OBSERVED',
      'g3-channel-pairing:OBSERVED',
      'g1-command-placeholder:OBSERVED',
    ])

    // Validate emitted manifest against tools/evidence-index scanEvidenceDir
    const indexed = scanEvidenceDir(evidenceRoot)
    expect(indexed.violations).toEqual([])
    expect(indexed.entries).toHaveLength(1)

    const allText = out.read() + readFileSync(res.manifestPath, 'utf8')
    for (const [label, value] of [
      ['tgToken', tgToken],
      ['dcToken', dcToken],
      ['fsSecret', fsSecret],
      ['fsTenant', fsTenant],
    ] as const) {
      for (const form of expandSecretForms(label, value)) {
        expect(allText).not.toContain(form.needle)
      }
    }
  })

  it('fails closed on missing credentials (exit 3, zero network), missing --dsh-home (exit 2), and never echoes rejected flags', async () => {
    expect(parseSessionArgs([], {}).ok).toBe(false)
    const emptyHome = makeTempDir('conductable-sess-empty-')
    const evidenceRoot = makeTempDir('conductable-sess-ev-empty-')
    let fetchCalls = 0
    const spyFetch = (async () => {
      fetchCalls++
      throw new Error('no network')
    }) as unknown as typeof fetch

    const code = await runGuidedChannelSessionCli(['--dsh-home', emptyHome], {
      evidenceRoot,
      runId: 'run-empty',
      stdout: makeBufferStream().stream,
      stderr: makeBufferStream().stream,
      fetchImpl: spyFetch,
    })
    expect(code).toBe(3)
    expect(fetchCalls).toBe(0)
    expect(existsSync(join(evidenceRoot, 'E04-channel-session', 'run-empty', 'manifest.json'))).toBe(true)
    const emptyIndexed = scanEvidenceDir(evidenceRoot)
    expect(emptyIndexed.violations).toEqual([])
    expect(emptyIndexed.entries).toHaveLength(1)

    const repoRoot = resolve(import.meta.dirname, '../..')
    const canary = `SESS_FLAG_${randomBytes(8).toString('hex')}`
    const child = spawnSync(
      process.execPath,
      [resolve(repoRoot, 'tests/smoke/channel-session.mjs'), `--secret=${canary}`, '--dsh-home', emptyHome],
      { encoding: 'utf8' },
    )
    expect(child.status).toBe(2)
    expect(child.stdout + child.stderr).not.toContain(canary)
  })

  it('suppresses secret leaks before stdout/disk write (both ctx.emit and returned reason) and catches thrown WebSocket/step errors into a valid FAIL manifest', async () => {
    const dshHome = makeTempDir('conductable-sess-guard-')
    const tgToken = `TG_GUARD_${randomBytes(8).toString('hex')}`
    const fsSecret = `FS_GUARD_${randomBytes(8).toString('hex')}`
    const fsTenant = `FS_GTT_${randomBytes(8).toString('hex')}`
    writeProfileCreds(dshHome, {
      telegram: { botToken: tgToken, botId: 'bot42', expectedHumanUserId: '10001' },
    })

    // Case 1: step calls ctx.emit(tgToken) AND returns { status: 'FAILED', reason: tgToken }
    const leakEvRoot = makeTempDir('conductable-sess-leak-ev-')
    const leakOut = makeBufferStream()
    const leakRes = await runGuidedChannelSession({
      dshHome,
      profile: 'web',
      evidenceRoot: leakEvRoot,
      runId: 'run-leak-guard',
      challenge: 'ack-leak1234',
      timeoutMs: 500,
      pollIntervalMs: 5,
      stdout: leakOut.stream,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/sendMessage')) return new Response(JSON.stringify({ ok: true, result: { message_id: 601 } }), { status: 200 })
        return new Response(
          JSON.stringify({
            ok: true,
            result: [{ update_id: 1, message: { message_id: 602, chat: { id: 10001, type: 'private' }, from: { id: 10001, is_bot: false }, reply_to_message: { message_id: 601 }, text: 'ack-leak1234' } }],
          }),
          { status: 200 },
        )
      }) as unknown as typeof fetch,
      extraSteps: [
        {
          id: 'g3-leaky-step',
          phase: 'G3',
          channel: null,
          title: 'Leaky step',
          instructions: () => 'Human: test.',
          run: async (ctx: { emit: (s: string) => void }) => {
            ctx.emit(`leaked line ${tgToken}\n`)
            return { status: 'FAILED', reason: `bad ${tgToken}`, senderBindingVerified: false, challengeMatched: false }
          },
        },
      ],
    })
    expect(leakRes.exitCode).toBe(1)
    expect(leakRes.manifest.status).toBe('FAIL')
    const leakIndexed = scanEvidenceDir(leakEvRoot)
    expect(leakIndexed.violations).toEqual([])
    expect(leakIndexed.entries).toHaveLength(1)
    const leakAll = leakOut.read() + readFileSync(leakRes.manifestPath, 'utf8')
    for (const form of expandSecretForms('tgToken', tgToken)) {
      expect(leakAll).not.toContain(form.needle)
    }

    // Case 2: throwing WebSocket constructor in Feishu probe is caught and produces a valid combined FAIL manifest
    const throwHome = makeTempDir('conductable-sess-throw-')
    const throwEvRoot = makeTempDir('conductable-sess-throw-ev-')
    writeProfileCreds(throwHome, {
      feishu: { domain: 'feishu', appId: 'cli_throwA', appSecret: fsSecret, expectedHumanOpenId: 'ou_sesshuman_001' },
    })
    const throwOut = makeBufferStream()
    const throwRes = await runGuidedChannelSession({
      dshHome: throwHome,
      profile: 'web',
      evidenceRoot: throwEvRoot,
      runId: 'run-ws-throw',
      challenge: 'ack-throw1234',
      timeoutMs: 500,
      stdout: throwOut.stream,
      wsImpl: function ThrowingWs() {
        throw new SyntaxError(`bad ws url ${fsSecret}`)
      } as unknown as typeof WebSocket,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input)
        if (url.includes('/tenant_access_token/internal')) return new Response(JSON.stringify({ code: 0, tenant_access_token: fsTenant, expire: 7200 }), { status: 200 })
        return new Response(JSON.stringify({ code: 0, data: { URL: 'https://not-a-ws.invalid/ws?service_id=42', ClientConfig: { PingInterval: 120 } } }), { status: 200 })
      }) as unknown as typeof fetch,
    })
    expect(throwRes.exitCode).toBe(1)
    expect(existsSync(throwRes.manifestPath)).toBe(true)
    expect(throwRes.manifest.status).toBe('FAIL')
    const throwIndexed = scanEvidenceDir(throwEvRoot)
    expect(throwIndexed.violations).toEqual([])
    expect(throwIndexed.entries).toHaveLength(1)
    const throwAll = throwOut.read() + readFileSync(throwRes.manifestPath, 'utf8')
    for (const form of expandSecretForms('fsSecret', fsSecret)) {
      expect(throwAll).not.toContain(form.needle)
    }
  })
})
