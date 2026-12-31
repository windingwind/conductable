import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

export interface BindingRecord {
  readonly token: string
  readonly tokenDigest: string
  readonly participantId: string
  readonly epoch: number
  active: boolean
}

export interface FleetProbeMessage {
  readonly id: string
  readonly from: string
  readonly fromEpoch: number
  readonly to: string
  readonly body: string
  readonly replyTo?: string
  readonly ts: string
}

export interface AuditEntry {
  readonly ts: string
  readonly tokenDigest: string
  readonly participantId: string | null
  readonly epoch: number | null
  readonly tool: string
  readonly status: 'ACCEPTED' | 'FORBIDDEN' | 'INVALID'
  readonly reason?: string
  readonly messageId?: string
}

function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12)
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

export class P0AProbeBroker {
  private readonly server: Server
  private readonly bindings = new Map<string, BindingRecord>()
  private readonly inboxes = new Map<string, FleetProbeMessage[]>()
  readonly audit: AuditEntry[] = []
  private nextMsgId = 1
  private url = ''

  constructor() {
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind ephemeral loopback port'))
          return
        }
        this.url = `http://127.0.0.1:${addr.port}`
        resolve()
      })
    })
    return this.url
  }

  get baseUrl(): string {
    return this.url
  }

  issueBinding(participantId: string, epoch = 1): BindingRecord {
    const token = randomBytes(32).toString('hex')
    const record: BindingRecord = {
      token,
      tokenDigest: digestToken(token),
      participantId,
      epoch,
      active: true,
    }
    this.bindings.set(token, record)
    if (!this.inboxes.has(participantId)) {
      this.inboxes.set(participantId, [])
    }
    return record
  }

  revokeBinding(token: string): void {
    const record = this.bindings.get(token)
    if (record) record.active = false
  }

  getInbox(participantId: string): readonly FleetProbeMessage[] {
    return this.inboxes.get(participantId) ?? []
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/rpc') {
      writeJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Unknown route' } })
      return
    }

    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : ''
    const binding = token ? this.bindings.get(token) : undefined

    let body: { tool?: unknown; args?: Record<string, unknown> }
    try {
      body = (await readJsonBody(req)) as { tool?: unknown; args?: Record<string, unknown> }
    } catch {
      writeJson(res, 400, { error: { code: 'INVALID', message: 'Invalid JSON body' } })
      return
    }

    const tool = typeof body.tool === 'string' ? body.tool : 'unknown'
    const tokenDigest = token ? digestToken(token) : 'missing'

    if (!binding || !binding.active) {
      const reason = !binding ? 'unknown_binding' : 'binding_revoked'
      this.audit.push({
        ts: new Date().toISOString(),
        tokenDigest,
        participantId: binding?.participantId ?? null,
        epoch: binding?.epoch ?? null,
        tool,
        status: 'FORBIDDEN',
        reason,
      })
      writeJson(res, 403, {
        error: {
          code: 'FORBIDDEN',
          message: `Sender binding rejected (${reason})`,
        },
      })
      return
    }

    const args = body.args ?? {}

    if (tool === 'fleet_send_message') {
      const to = typeof args['to'] === 'string' ? args['to'] : ''
      const msgBody = typeof args['body'] === 'string' ? args['body'] : ''
      const replyTo = typeof args['replyTo'] === 'string' ? args['replyTo'] : undefined

      if (!to || !msgBody) {
        this.audit.push({
          ts: new Date().toISOString(),
          tokenDigest,
          participantId: binding.participantId,
          epoch: binding.epoch,
          tool,
          status: 'INVALID',
          reason: 'missing_to_or_body',
        })
        writeJson(res, 400, {
          error: { code: 'INVALID', message: 'Fields "to" and "body" are required' },
        })
        return
      }

      const msg: FleetProbeMessage = {
        id: `msg-${this.nextMsgId++}`,
        from: binding.participantId,
        fromEpoch: binding.epoch,
        to,
        body: msgBody,
        ...(replyTo ? { replyTo } : {}),
        ts: new Date().toISOString(),
      }
      const targetInbox = this.inboxes.get(to) ?? []
      targetInbox.push(msg)
      this.inboxes.set(to, targetInbox)

      this.audit.push({
        ts: new Date().toISOString(),
        tokenDigest,
        participantId: binding.participantId,
        epoch: binding.epoch,
        tool,
        status: 'ACCEPTED',
        messageId: msg.id,
      })
      writeJson(res, 200, {
        ok: true,
        status: 'accepted',
        messageId: msg.id,
        boundSender: binding.participantId,
        epoch: binding.epoch,
      })
      return
    }

    if (tool === 'fleet_read_inbox') {
      const messages = this.inboxes.get(binding.participantId) ?? []
      this.audit.push({
        ts: new Date().toISOString(),
        tokenDigest,
        participantId: binding.participantId,
        epoch: binding.epoch,
        tool,
        status: 'ACCEPTED',
      })
      writeJson(res, 200, {
        ok: true,
        participantId: binding.participantId,
        epoch: binding.epoch,
        messages,
      })
      return
    }

    this.audit.push({
      ts: new Date().toISOString(),
      tokenDigest,
      participantId: binding.participantId,
      epoch: binding.epoch,
      tool,
      status: 'INVALID',
      reason: 'unknown_tool',
    })
    writeJson(res, 400, { error: { code: 'INVALID', message: `Unknown tool: ${tool}` } })
  }
}
