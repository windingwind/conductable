/**
 * Loopback HTTP broker for the P0-A Codex active-communication probe.
 *
 * Binds sender identity strictly at HTTP ingress from host-issued bearer tokens,
 * maintains per-participant inboxes, and enforces immediate binding revocation.
 */
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

/** Active or revoked host-issued participant binding token record. */
export interface BindingRecord {
  /** Raw opaque bearer token injected into the participant's scoped MCP env. */
  readonly token: string
  /** Truncated SHA-256 digest used in audit logs so raw tokens are never logged. */
  readonly tokenDigest: string
  /** Bound participant identifier resolved at ingress. */
  readonly participantId: string
  /** Binding epoch number associated with this token. */
  readonly epoch: number
  /** Whether the binding is currently active (`false` once revoked). */
  active: boolean
}

/** Message delivered through the probe broker with host-bound sender identity. */
export interface ConductableProbeMessage {
  /** Monotonic message identifier issued by the broker. */
  readonly id: string
  /** Host-bound sender participant ID (never taken from tool arguments). */
  readonly from: string
  /** Sender binding epoch active at send time. */
  readonly fromEpoch: number
  /** Target participant ID. */
  readonly to: string
  /** Message body text. */
  readonly body: string
  /** Optional message ID being replied to. */
  readonly replyTo?: string
  /** ISO-8601 timestamp when accepted. */
  readonly ts: string
}

/** Redaction-safe audit log row recorded for every broker RPC attempt. */
export interface AuditEntry {
  /** ISO-8601 timestamp of the RPC attempt. */
  readonly ts: string
  /** Truncated SHA-256 digest of the presented bearer token (or `"missing"`). */
  readonly tokenDigest: string
  /** Resolved participant ID, or `null` when the token was unknown. */
  readonly participantId: string | null
  /** Resolved binding epoch, or `null` when the token was unknown. */
  readonly epoch: number | null
  /** Invoked tool name. */
  readonly tool: string
  /** Authorization/validation outcome. */
  readonly status: 'ACCEPTED' | 'FORBIDDEN' | 'INVALID'
  /** Machine-readable rejection reason when not accepted. */
  readonly reason?: string
  /** Issued message ID when `conductable_send_message` succeeded. */
  readonly messageId?: string
}

interface RpcPayload {
  readonly tool: string
  readonly args: Record<string, unknown>
}

function digestToken(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12)
}

async function readRpcPayload(req: IncomingMessage): Promise<RpcPayload | null> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      tool?: unknown
      args?: Record<string, unknown>
    }
    return { tool: typeof parsed.tool === 'string' ? parsed.tool : 'unknown', args: parsed.args ?? {} }
  } catch {
    // Caller converts null to HTTP 400 INVALID.
    return null
  }
}

function writeJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(statusCode, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/** Typed broker error raised when the probe HTTP server cannot bind. */
export class ProbeBrokerError extends Error {
  /** Machine-readable broker error code. */
  readonly code: string

  /** Creates a typed probe broker error. */
  constructor(code: string, message: string) {
    super(message)
    this.name = 'ProbeBrokerError'
    this.code = code
  }
}

/** In-process loopback broker used by P0-A to test host-bound active tool communication. */
export class P0AProbeBroker {
  private readonly server: Server
  private readonly bindings = new Map<string, BindingRecord>()
  private readonly inboxes = new Map<string, ConductableProbeMessage[]>()
  /** Ordered audit trail of every tool call handled by this broker. */
  readonly audit: AuditEntry[] = []
  private nextMsgId = 1
  private url = ''

  /** Creates the loopback HTTP server; call `start()` before issuing requests. */
  constructor() {
    this.server = createServer((req, res) => {
      void this.handleHttp(req, res)
    })
  }

  /** Binds to an ephemeral `127.0.0.1` port and returns the broker base URL. */
  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(0, '127.0.0.1', () => {
        const addr = this.server.address()
        if (!addr || typeof addr === 'string') {
          reject(new ProbeBrokerError('BIND_FAILED', 'Failed to bind ephemeral loopback port'))
          return
        }
        this.url = `http://127.0.0.1:${addr.port}`
        resolve()
      })
    })
    return this.url
  }

  /** Base URL of the running loopback broker (empty before `start()`). */
  get baseUrl(): string {
    return this.url
  }

  /** Mints a new active binding token for `participantId` at the given epoch. */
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
    if (!this.inboxes.has(participantId)) this.inboxes.set(participantId, [])
    return record
  }

  /** Immediately revokes a previously issued binding token. */
  revokeBinding(token: string): void {
    const record = this.bindings.get(token)
    if (record) record.active = false
  }

  /** Returns all messages currently delivered to `participantId`'s inbox. */
  getInbox(participantId: string): readonly ConductableProbeMessage[] {
    return this.inboxes.get(participantId) ?? []
  }

  /** Stops the loopback HTTP server. */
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
    const payload = await readRpcPayload(req)
    if (!payload) {
      writeJson(res, 400, { error: { code: 'INVALID', message: 'Invalid JSON body' } })
      return
    }
    const binding = this.authenticate(req, res, payload.tool)
    if (!binding) return

    if (payload.tool === 'conductable_send_message') {
      this.handleSendMessage(binding, payload.args, res)
      return
    }
    if (payload.tool === 'conductable_read_inbox') {
      this.handleReadInbox(binding, res)
      return
    }
    this.recordAudit(binding, payload.tool, 'INVALID', { reason: 'unknown_tool' })
    writeJson(res, 400, { error: { code: 'INVALID', message: `Unknown tool: ${payload.tool}` } })
  }

  private authenticate(req: IncomingMessage, res: ServerResponse, tool: string): BindingRecord | null {
    const auth = req.headers.authorization ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : ''
    const binding = token ? this.bindings.get(token) : undefined
    if (binding?.active) return binding

    const reason = !binding ? 'unknown_binding' : 'binding_revoked'
    this.audit.push({
      ts: new Date().toISOString(),
      tokenDigest: token ? digestToken(token) : 'missing',
      participantId: binding?.participantId ?? null,
      epoch: binding?.epoch ?? null,
      tool,
      status: 'FORBIDDEN',
      reason,
    })
    writeJson(res, 403, { error: { code: 'FORBIDDEN', message: `Sender binding rejected (${reason})` } })
    return null
  }

  private handleSendMessage(
    binding: BindingRecord,
    args: Record<string, unknown>,
    res: ServerResponse,
  ): void {
    const to = typeof args['to'] === 'string' ? args['to'] : ''
    const body = typeof args['body'] === 'string' ? args['body'] : ''
    const replyTo = typeof args['replyTo'] === 'string' ? args['replyTo'] : undefined
    if (!to || !body) {
      this.recordAudit(binding, 'conductable_send_message', 'INVALID', { reason: 'missing_to_or_body' })
      writeJson(res, 400, { error: { code: 'INVALID', message: 'Fields "to" and "body" are required' } })
      return
    }
    const msg: ConductableProbeMessage = {
      id: `msg-${this.nextMsgId++}`,
      from: binding.participantId,
      fromEpoch: binding.epoch,
      to,
      body,
      ...(replyTo ? { replyTo } : {}),
      ts: new Date().toISOString(),
    }
    const targetInbox = this.inboxes.get(to) ?? []
    targetInbox.push(msg)
    this.inboxes.set(to, targetInbox)

    this.recordAudit(binding, 'conductable_send_message', 'ACCEPTED', { messageId: msg.id })
    writeJson(res, 200, {
      ok: true,
      status: 'accepted',
      messageId: msg.id,
      boundSender: binding.participantId,
      epoch: binding.epoch,
    })
  }

  private handleReadInbox(binding: BindingRecord, res: ServerResponse): void {
    const messages = this.inboxes.get(binding.participantId) ?? []
    this.recordAudit(binding, 'conductable_read_inbox', 'ACCEPTED')
    writeJson(res, 200, {
      ok: true,
      participantId: binding.participantId,
      epoch: binding.epoch,
      messages,
    })
  }

  private recordAudit(
    binding: BindingRecord,
    tool: string,
    status: AuditEntry['status'],
    extra: { readonly reason?: string; readonly messageId?: string } = {},
  ): void {
    this.audit.push({
      ts: new Date().toISOString(),
      tokenDigest: binding.tokenDigest,
      participantId: binding.participantId,
      epoch: binding.epoch,
      tool,
      status,
      ...extra,
    })
  }
}
