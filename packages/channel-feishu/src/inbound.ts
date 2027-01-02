/**
 * Native outbound-only Feishu/Lark WebSocket long-connection inbound source (ADR-0013 §A.2, D326 PI-01).
 *
 * Acquires the gateway URL via `POST /callback/ws/endpoint`, maintains the `pbbp2.Frame` protobuf
 * WebSocket connection with heartbeats and bounded reconnect, ACKs delivered frames, and forwards
 * `im.message.receive_v1` and `card.action.trigger` events to `FeishuInboundHandlers.onEvent`.
 */
import type { Disposer } from '@conductable/api-v1/common'
import { resolveFeishuBaseUrl, type FeishuDomain } from './client.js'
import { redactFeishuSecrets } from './redact.js'
import type { FeishuInboundEvent, FeishuInboundHandlers, FeishuInboundSource } from './runtime.js'
import { parseCardActionValue } from './webhook.js'

/** Options for the native Feishu/Lark long-connection WebSocket inbound source. */
export interface FeishuWebSocketInboundOptions {
  readonly appId: string
  readonly appSecret: string
  readonly domain?: FeishuDomain
  /** Programmatic-only base URL override for tests (never from user config). */
  readonly apiBaseUrl?: string
  readonly retryDelayMs?: number
  readonly fetchImpl?: typeof fetch
  readonly wsImpl?: typeof WebSocket
  readonly onError?: (message: string) => void
}

interface Pbbp2Header {
  readonly key: string
  readonly value: string
}

interface Pbbp2Frame {
  seqId: bigint
  logId: bigint
  service: number
  method: number
  headers: Pbbp2Header[]
  payload: Uint8Array
}

function encodeVarint(value: number | bigint): Uint8Array {
  let v = BigInt(value)
  const out: number[] = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return Uint8Array.from(out)
}

function decodeVarint(buf: Uint8Array, offset: number): { value: bigint; offset: number } {
  let value = 0n
  let shift = 0n
  let i = offset
  while (i < buf.length) {
    const b = buf[i++]!
    value |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return { value, offset: i }
    shift += 7n
    if (shift > 63n) throw new Error('varint overflow')
  }
  throw new Error('truncated varint')
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let pos = 0
  for (const p of parts) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

function encodeLD(fieldNum: number, bytes: Uint8Array): Uint8Array {
  return concatBytes([encodeVarint((fieldNum << 3) | 2), encodeVarint(bytes.length), bytes])
}

/** Encode a Feishu `pbbp2.Frame` binary protobuf message. */
export function encodeFeishuPbbp2Frame(frame: Partial<Pbbp2Frame>): Uint8Array {
  const enc = new TextEncoder()
  const parts: Uint8Array[] = []
  if (frame.seqId !== undefined) parts.push(encodeVarint(8), encodeVarint(frame.seqId))
  if (frame.logId !== undefined) parts.push(encodeVarint(16), encodeVarint(frame.logId))
  if (frame.service !== undefined) parts.push(encodeVarint(24), encodeVarint(frame.service))
  if (frame.method !== undefined) parts.push(encodeVarint(32), encodeVarint(frame.method))
  for (const h of frame.headers ?? []) {
    parts.push(encodeLD(5, concatBytes([encodeLD(1, enc.encode(h.key)), encodeLD(2, enc.encode(h.value))])))
  }
  if (frame.payload && frame.payload.length > 0) parts.push(encodeLD(8, frame.payload))
  return concatBytes(parts)
}

/** Decode a Feishu `pbbp2.Frame` binary protobuf message. */
export function decodeFeishuPbbp2Frame(raw: Uint8Array): Pbbp2Frame {
  const dec = new TextDecoder()
  const frame: Pbbp2Frame = { seqId: 0n, logId: 0n, service: 0, method: 0, headers: [], payload: new Uint8Array(0) }
  let i = 0
  while (i < raw.length) {
    const tag = decodeVarint(raw, i)
    i = tag.offset
    const fn = Number(tag.value >> 3n)
    const wt = Number(tag.value & 7n)
    if (wt === 0) {
      const v = decodeVarint(raw, i)
      i = v.offset
      if (fn === 1) frame.seqId = v.value
      else if (fn === 2) frame.logId = v.value
      else if (fn === 3) frame.service = Number(v.value)
      else if (fn === 4) frame.method = Number(v.value)
    } else if (wt === 2) {
      const len = decodeVarint(raw, i)
      i = len.offset
      const slice = raw.subarray(i, i + Number(len.value))
      i += Number(len.value)
      if (fn === 5) {
        let hi = 0
        let key = ''
        let value = ''
        while (hi < slice.length) {
          const ht = decodeVarint(slice, hi)
          hi = ht.offset
          const hfn = Number(ht.value >> 3n)
          const hwt = Number(ht.value & 7n)
          if (hwt === 2) {
            const hl = decodeVarint(slice, hi)
            hi = hl.offset
            const hs = slice.subarray(hi, hi + Number(hl.value))
            hi += Number(hl.value)
            if (hfn === 1) key = dec.decode(hs)
            else if (hfn === 2) value = dec.decode(hs)
          } else if (hwt === 0) hi = decodeVarint(slice, hi).offset
          else if (hwt === 1) hi += 8
          else if (hwt === 5) hi += 4
          else break
        }
        frame.headers.push({ key, value })
      } else if (fn === 8) frame.payload = slice
    } else if (wt === 1) i += 8
    else if (wt === 5) i += 4
    else break
  }
  return frame
}

function parseWsEventPayload(appId: string, rawJson: unknown, seq: number): FeishuInboundEvent | undefined {
  if (!rawJson || typeof rawJson !== 'object' || Array.isArray(rawJson)) return undefined
  const rec = rawJson as Record<string, unknown>
  const header = (rec['header'] ?? {}) as Record<string, unknown>
  const eventType = header['event_type']
  const eventId = typeof header['event_id'] === 'string' ? header['event_id'] : ''
  if (!eventId) return undefined
  if (typeof header['app_id'] === 'string' && header['app_id'] !== appId) return undefined
  const ev = (rec['event'] ?? {}) as Record<string, unknown>

  if (eventType === 'im.message.receive_v1') {
    const msg = (ev['message'] ?? {}) as Record<string, unknown>
    const sender = (ev['sender'] ?? {}) as Record<string, unknown>
    const senderId = (sender['sender_id'] ?? {}) as Record<string, unknown>
    const openId = typeof senderId['open_id'] === 'string' ? senderId['open_id'] : undefined
    const senderType = typeof sender['sender_type'] === 'string' ? sender['sender_type'] : undefined
    return {
      kind: 'im.message.receive_v1',
      eventId,
      sequence: seq,
      ...(typeof msg['chat_id'] === 'string' ? { chatId: msg['chat_id'] } : {}),
      ...(typeof msg['chat_type'] === 'string' ? { chatType: msg['chat_type'] } : {}),
      ...(typeof msg['message_type'] === 'string' ? { messageType: msg['message_type'] } : {}),
      sender: { ...(openId !== undefined ? { openId } : {}), ...(senderType !== undefined ? { senderType } : {}) },
      content: typeof msg['content'] === 'string' ? msg['content'] : '',
    }
  }

  if (eventType === 'card.action.trigger') {
    const operator = (ev['operator'] ?? {}) as Record<string, unknown>
    const action = (ev['action'] ?? {}) as Record<string, unknown>
    const parsedAction = parseCardActionValue(action['value'])
    if (!parsedAction) return undefined
    const ctx = (ev['context'] ?? {}) as Record<string, unknown>
    return {
      kind: 'card.action.trigger',
      eventId,
      sequence: seq,
      ...(typeof ctx['open_chat_id'] === 'string' ? { chatId: ctx['open_chat_id'] } : {}),
      ...(typeof operator['open_id'] === 'string' ? { operatorOpenId: operator['open_id'] } : {}),
      actionValue: parsedAction,
    }
  }
  return undefined
}

/** Create a native outbound-only Feishu/Lark long-connection WebSocket inbound source. */
export function createFeishuWebSocketInboundSource(
  options: FeishuWebSocketInboundOptions,
): FeishuInboundSource {
  const baseUrl = (options.apiBaseUrl ?? resolveFeishuBaseUrl(options.domain ?? 'feishu')).replace(/\/+$/, '')
  const retryDelayMs = options.retryDelayMs ?? 1_000
  const fetchFn = options.fetchImpl ?? globalThis.fetch
  const WsCtor = options.wsImpl ?? globalThis.WebSocket

  return {
    start(handlers: FeishuInboundHandlers): Disposer {
      let stopped = false
      let ws: WebSocket | undefined
      let controller: AbortController | undefined
      let pingTimer: ReturnType<typeof setInterval> | undefined
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      let seq = 0
      const chunkCache = new Map<string, Array<Uint8Array | null>>()
      const secrets = [options.appSecret]

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          retryTimer = setTimeout(resolve, ms)
        })

      const connectLoop = async () => {
        while (!stopped) {
          if (typeof WsCtor !== 'function') {
            options.onError?.('feishu WebSocket implementation unavailable')
            return
          }
          controller = new AbortController()
          try {
            const epRes = await fetchFn(`${baseUrl}/callback/ws/endpoint`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', locale: 'zh' },
              body: JSON.stringify({ AppID: options.appId, AppSecret: options.appSecret }),
              signal: controller.signal,
            })
            if (stopped) break
            if (!epRes.ok) {
              options.onError?.(`feishu ws endpoint HTTP ${epRes.status}`)
              await sleep(retryDelayMs)
              continue
            }
            const epJson = (await epRes.json()) as {
              code?: number
              data?: { URL?: string; ClientConfig?: { PingInterval?: number } }
            }
            const wsUrl = epJson.data?.URL
            if (epJson.code !== 0 || typeof wsUrl !== 'string' || wsUrl.length === 0) {
              options.onError?.('feishu ws endpoint returned invalid payload')
              await sleep(retryDelayMs)
              continue
            }
            const parsedUrl = new URL(wsUrl)
            const serviceId = Number(parsedUrl.searchParams.get('service_id') ?? 0) || 0
            const ticket = parsedUrl.searchParams.get('ticket')
            if (ticket && !secrets.includes(ticket)) secrets.push(ticket)

            await new Promise<void>((resolveClosed) => {
              const sock = new WsCtor(wsUrl)
              ws = sock
              sock.binaryType = 'arraybuffer'
              const pingSec = Number(epJson.data?.ClientConfig?.PingInterval ?? 120)
              sock.addEventListener('open', () => {
                if (Number.isFinite(pingSec) && pingSec > 0) {
                  pingTimer = setInterval(() => {
                    if (sock.readyState === 1) {
                      sock.send(encodeFeishuPbbp2Frame({ seqId: 0n, logId: 0n, service: serviceId, method: 0, headers: [{ key: 'type', value: 'ping' }] }))
                    }
                  }, Math.max(5_000, pingSec * 1_000))
                }
              })
              sock.addEventListener('message', async (evt) => {
                try {
                  let bytes: Uint8Array
                  if (evt.data instanceof Uint8Array) bytes = evt.data
                  else if (evt.data instanceof ArrayBuffer) bytes = new Uint8Array(evt.data)
                  else if (typeof (evt.data as Blob)?.arrayBuffer === 'function') {
                    bytes = new Uint8Array(await (evt.data as Blob).arrayBuffer())
                  } else return
                  const frame = decodeFeishuPbbp2Frame(bytes)
                  if (frame.method !== 1) return
                  const hmap = new Map(frame.headers.map((h) => [h.key, h.value]))
                  let payload = frame.payload
                  const sum = Number(hmap.get('sum') ?? 1)
                  const partSeq = Number(hmap.get('seq') ?? 0)
                  const mid = hmap.get('message_id') ?? ''
                  if (sum > 1 && mid) {
                    if (!Number.isInteger(sum) || sum > 64 || !Number.isInteger(partSeq) || partSeq < 0 || partSeq >= sum) return
                    const slots = chunkCache.get(mid) ?? Array.from({ length: sum }, () => null)
                    slots[partSeq] = payload
                    chunkCache.set(mid, slots)
                    if (slots.some((s) => s === null)) return
                    chunkCache.delete(mid)
                    payload = concatBytes(slots as Uint8Array[])
                  }
                  seq += 1
                  const evObj = JSON.parse(new TextDecoder().decode(payload)) as unknown
                  const parsed = parseWsEventPayload(options.appId, evObj, seq)
                  let shouldAck = true
                  if (parsed) {
                    try {
                      const outcome = await handlers.onEvent(parsed)
                      if (
                        outcome.kind === 'rejected' &&
                        (outcome.code === 'UNAVAILABLE' || outcome.code === 'IN_DOUBT')
                      ) {
                        // Do NOT ACK transient failures so Feishu redelivers after service reload.
                        shouldAck = false
                      }
                    } catch (err) {
                      shouldAck = false
                      const msg = redactFeishuSecrets(
                        err instanceof Error ? err.message : 'feishu event handler error',
                        secrets,
                      )
                      options.onError?.(msg)
                    }
                  }
                  if (shouldAck && sock.readyState === 1) {
                    sock.send(
                      encodeFeishuPbbp2Frame({
                        seqId: frame.seqId,
                        logId: frame.logId,
                        service: frame.service,
                        method: 1,
                        headers: [...frame.headers, { key: 'biz_rt', value: '0' }],
                        payload: new TextEncoder().encode(JSON.stringify({ code: 200 })),
                      }),
                    )
                  }
                } catch {
                  /* ignore malformed ws frame */
                }
              })
              const done = () => {
                if (pingTimer) { clearInterval(pingTimer); pingTimer = undefined }
                resolveClosed()
              }
              sock.addEventListener('close', done, { once: true })
              sock.addEventListener('error', done, { once: true })
            })
            if (!stopped) await sleep(retryDelayMs)
          } catch (err) {
            if (stopped) break
            const msg = redactFeishuSecrets(err instanceof Error ? err.message : 'feishu ws error', secrets)
            options.onError?.(msg)
            await sleep(retryDelayMs)
          }
        }
      }

      void connectLoop()
      return () => {
        stopped = true
        if (pingTimer) clearInterval(pingTimer)
        if (retryTimer) clearTimeout(retryTimer)
        controller?.abort()
        try { ws?.close() } catch { /* ignore */ }
      }
    },
  }
}
