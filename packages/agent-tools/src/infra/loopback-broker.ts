/**
 * Loopback-only (`127.0.0.1`) HTTP ingress broker for `@conductable/agent-tools` (ADR-0006 §5).
 *
 * Authenticates every `/rpc` request strictly via `Authorization: Bearer <token>` through
 * `AccessServiceV1.authenticate({ kind: 'endpointBinding', ... })`, then executes the
 * requested collaboration tool on the resulting bound `MessagingClientV1`.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AccessServiceV1, IngressId } from '@conductable/api-v1/access'
import { conductableError, fail, toConductableError, type ResultV1 } from '@conductable/api-v1/common'
import { executeAgentTool } from '../domain/tool-schemas.js'

/** Default maximum allowed JSON RPC request body size (256 KiB). */
export const DEFAULT_MAX_BROKER_BODY_BYTES = 256 * 1024

/** Running loopback broker handle. */
export interface LoopbackBroker {
  readonly url: string
  close(): Promise<void>
}

/** Typed error raised when a loopback broker request body exceeds `maxBodyBytes`. */
class PayloadTooLargeError extends Error {
  readonly conductableError = conductableError('INVALID', 'request body exceeds maximum allowed size')
  constructor() {
    super('request body exceeds maximum allowed size')
    this.name = 'PayloadTooLargeError'
  }
}

function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let totalBytes = 0
    let rejected = false
    req.on('data', chunk => {
      if (rejected) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      totalBytes += buf.length
      if (totalBytes > maxBytes) {
        rejected = true
        req.resume()
        reject(new PayloadTooLargeError())
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (rejected) return
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw.length > 0 ? JSON.parse(raw) : {})
      } catch {
        reject(conductableError('INVALID', 'request body must be valid JSON'))
      }
    })
    req.on('error', () => {
      if (!rejected) {
        rejected = true
        reject(conductableError('UNAVAILABLE', 'failed reading request stream'))
      }
    })
  })
}

function writeJson(res: ServerResponse, statusCode: number, body: ResultV1<unknown>): void {
  const payload = JSON.stringify(body)
  res.writeHead(statusCode, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
  res.end(payload)
}

function extractBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return undefined
  const token = header.slice('Bearer '.length).trim()
  return token.length > 0 ? token : undefined
}

/** Start a loopback-only (`127.0.0.1`, ephemeral port) HTTP broker bound to `access` and `ingressId`. */
export async function startLoopbackBroker(
  getAccess: () => AccessServiceV1 | undefined,
  ingressId: IngressId,
  maxBodyBytes = DEFAULT_MAX_BROKER_BODY_BYTES,
): Promise<LoopbackBroker> {
  const server: Server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/rpc') {
      writeJson(res, 404, fail(conductableError('NOT_FOUND', 'unknown broker endpoint')))
      return
    }
    const token = extractBearerToken(req)
    if (!token) {
      writeJson(res, 401, fail(conductableError('FORBIDDEN', 'missing bearer binding token')))
      return
    }
    const access = getAccess()
    if (!access) {
      writeJson(res, 503, fail(conductableError('UNAVAILABLE', 'access service unavailable')))
      return
    }
    try {
      const auth = await access.authenticate({ kind: 'endpointBinding', ingressId, token })
      if (!auth.ok) {
        const status = auth.error.code === 'UNAVAILABLE' ? 503 : 403
        writeJson(res, status, auth)
        return
      }
      const body = (await readJsonBody(req, maxBodyBytes)) as { tool?: unknown; args?: unknown }
      if (typeof body?.tool !== 'string') {
        writeJson(res, 400, fail(conductableError('INVALID', 'rpc body requires string tool name')))
        return
      }
      const result = await executeAgentTool(auth.value.messaging, body.tool, body.args ?? {})
      writeJson(res, result.ok ? 200 : 400, result)
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        writeJson(res, 413, fail(err.conductableError))
        return
      }
      const mapped = toConductableError(err)
      writeJson(res, 400, fail(mapped))
    }
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') {
    server.close()
    throw conductableError('UNAVAILABLE', 'failed to bind loopback broker address')
  }
  const url = `http://127.0.0.1:${addr.port}/rpc`

  return {
    url,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(err => (err ? reject(err) : resolve()))
      }),
  }
}
