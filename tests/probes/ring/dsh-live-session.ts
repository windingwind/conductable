/**
 * Isolated real-DSH live session driver for `MSG-03` (R03).
 *
 * Boots an unmodified pinned DSH CLI in a disposable `DSH_HOME` under `artifacts/tmp/` using only
 * the validated isolated `CONDUCTABLE_TEST_DSH_HOME/.credentials.yaml` (never `~/.dsh`), registers
 * the four `conductable_*` native tools forwarding caller-bound `agent.id` over a bearer-protected
 * loopback bridge to `@conductable/agent-tools`, and executes real DeepSeek model prompts.
 */
import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createIsolatedDshHost,
  getDshVersion,
  resolveDshCli,
  type BootedDshProcess,
  type IsolatedDshHost,
} from '../../integration/support/index.js'
import type { RingEnvironment } from './ring-orchestrator.js'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const PROVIDER_DSH_ENTRY_URL = pathToFileURL(
  join(REPO_ROOT, 'packages', 'provider-dsh', 'lib', 'index.js'),
).href

interface DshReadyPayload {
  readonly ok: boolean
  readonly port?: number
  readonly nativeId?: string
  readonly modelId?: string
  readonly error?: string
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** Execution context supplied by DSH `ctx.tools.register` (`ToolExecution.agent`). */
export interface DshToolExecutionContext {
  readonly agent?: { readonly id?: string } | null
}

/**
 * Builds the `execute(args, exec)` handler for a registered DSH native tool.
 * Requires `exec.agent.id` from the DSH execution context (ADR-0006), refuses missing or
 * mismatched callers before forwarding, and never reads caller identity from tool `args`.
 */
export function createDshNativeToolExecute(params: {
  readonly expectedAgentId: string
  readonly toolName: string
  readonly forward: (callerAgentId: string, toolName: string, args: Record<string, unknown>) => Promise<unknown>
}): (args: Record<string, unknown> | undefined, exec?: DshToolExecutionContext) => Promise<unknown> {
  return async (args, exec) => {
    const callerId = exec?.agent?.id?.trim()
    if (!callerId) {
      throw new Error('MISSING_AGENT_CALLER: identity-sensitive tool call requires ToolExecution.agent.id')
    }
    if (callerId !== params.expectedAgentId) {
      throw new Error(`CALLER_MISMATCH: unexpected ToolExecution.agent.id "${callerId}"`)
    }
    return await params.forward(callerId, params.toolName, args ?? {})
  }
}

function buildDshRingDriverPlugin(dshVersion: string): string {
  return `
import { createServer } from 'node:http'
import { writeFileSync } from 'node:fs'
import { createCordisDshHostPort, createDshRuntimeProvider } from ${JSON.stringify(PROVIDER_DSH_ENTRY_URL)}

export const name = 'conductable-ring-dsh-live'
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'tools', 'approval']

async function selectModel(ctx) {
  let models = []
  for (let i = 0; i < 40; i += 1) {
    models = await ctx.llm.listModels('deepseek-account')
    if (models.length > 0) break
    await new Promise((r) => setTimeout(r, 250))
  }
  return models.find((m) => m.id === 'deepseek-flash') ?? models[0] ?? null
}

async function waitForSettled(events, requestId, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = events.find((e) => e.kind === 'command.settled' && e.requestId === requestId)
    if (match) return match
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error('Timed out waiting for DSH command.settled: ' + requestId)
}

async function callBridgeTool(bridgeUrl, bridgeToken, callerAgentId, toolName, args) {
  const resp = await fetch(bridgeUrl + '/dsh-tool', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + bridgeToken,
    },
    body: JSON.stringify({ callerAgentId, toolName, args }),
  })
  return await resp.json()
}

export function apply(ctx) {
  const readyFile = process.env.CONDUCTABLE_RING_DSH_READY
  const bridgeUrl = process.env.CONDUCTABLE_RING_BRIDGE_URL
  const bridgeToken = process.env.CONDUCTABLE_RING_BRIDGE_TOKEN
  const controlToken = process.env.CONDUCTABLE_RING_CONTROL_TOKEN
  if (!readyFile || !bridgeUrl || !bridgeToken || !controlToken) return

  let server = null
  const disposers = []

  const start = async () => {
    try {
      const chosen = await selectModel(ctx)
      if (!chosen) {
        writeFileSync(readyFile, JSON.stringify({ ok: false, error: 'No deepseek-account models available' }), 'utf8')
        return
      }
      const provider = createDshRuntimeProvider(createCordisDshHostPort(ctx), {
        providerInstanceId: 'dsh:ring-live',
        runtimeVersion: ${JSON.stringify(dshVersion)},
        defaultLlmProvider: 'deepseek-account',
        defaultLlmModel: chosen.id,
      })
      const events = []
      disposers.push(provider.subscribe((ev) => events.push(ev)))

      const created = await provider.create({ requestId: 'ring-dsh-create', title: 'MSG-03 live ring' })
      const ref = created.data?.sessionRef
      if (!ref) {
        writeFileSync(readyFile, JSON.stringify({ ok: false, error: 'DSH session create failed' }), 'utf8')
        return
      }

      const registerTool = (toolName, description, parameters) => {
        disposers.push(
          ctx.tools.register({
            name: toolName,
            description,
            parameters,
            output: {
              schema: { type: 'object', additionalProperties: true },
              render(_a, v) { return [{ type: 'text', text: JSON.stringify(v) }] },
            },
            async execute(args, exec) {
              const callerId = typeof exec?.agent?.id === 'string' ? exec.agent.id.trim() : ''
              if (!callerId) {
                throw new Error('MISSING_AGENT_CALLER: identity-sensitive tool call requires ToolExecution.agent.id')
              }
              if (callerId !== ref.nativeId) {
                throw new Error('CALLER_MISMATCH: unexpected ToolExecution.agent.id')
              }
              return await callBridgeTool(bridgeUrl, bridgeToken, callerId, toolName, args ?? {})
            },
          }),
        )
      }

      registerTool('conductable_send', 'Send a message to a participant via conductable.', {
        type: 'object',
        properties: {
          requestId: { type: 'string' },
          to: { type: 'string' },
          scopeId: { type: 'string' },
          kind: { type: 'string' },
          delivery: { type: 'string' },
          content: { type: 'array', items: { type: 'object' } },
        },
        required: ['to', 'scopeId', 'kind', 'content'],
      })
      registerTool('conductable_reply', 'Reply to a conductable message.', {
        type: 'object',
        properties: {
          requestId: { type: 'string' },
          replyTo: { type: 'string' },
          delivery: { type: 'string' },
          content: { type: 'array', items: { type: 'object' } },
        },
        required: ['replyTo', 'content'],
      })
      registerTool('conductable_inbox', 'List conductable inbox messages.', {
        type: 'object',
        properties: { scopeId: { type: 'string' } },
      })
      registerTool('conductable_ack', 'Acknowledge a delivered conductable message.', {
        type: 'object',
        properties: { requestId: { type: 'string' }, deliveryId: { type: 'string' } },
        required: ['deliveryId'],
      })

      server = createServer(async (req, res) => {
        if (req.headers.authorization !== 'Bearer ' + controlToken || req.method !== 'POST' || req.url !== '/prompt') {
          res.writeHead(401)
          res.end()
          return
        }
        try {
          const chunks = []
          for await (const chunk of req) chunks.push(chunk)
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const receipt = await provider.execute(ref, {
            kind: 'send',
            requestId: body.requestId,
            content: body.prompt,
          })
          if (receipt.status !== 'accepted') {
            res.writeHead(500, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: receipt.error?.code ?? 'REJECTED' }))
            return
          }
          const settled = await waitForSettled(events, body.requestId, 90_000)
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: settled.outcome === 'completed', outcome: settled.outcome }))
        } catch (err) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
        }
      })

      await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
      const addr = server.address()
      writeFileSync(
        readyFile,
        JSON.stringify({ ok: true, port: addr.port, nativeId: ref.nativeId, modelId: chosen.id }),
        'utf8',
      )
    } catch (err) {
      writeFileSync(
        readyFile,
        JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        'utf8',
      )
    }
  }

  ctx.on('ready', () => { void start() })
  ctx.effect(() => () => {
    for (const d of disposers) d()
    if (server) server.close()
  })
}
`
}

async function waitForReadyFile(path: string, timeoutMs = 60_000): Promise<DshReadyPayload> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      return JSON.parse(readFileSync(path, 'utf8')) as DshReadyPayload
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  return { ok: false, error: `Timed out after ${timeoutMs}ms waiting for DSH ring driver` }
}

/**
 * Boots an isolated DSH host with credentials copied from `homeDir` (validated isolated
 * `CONDUCTABLE_TEST_DSH_HOME`, never `~/.dsh`) and returns a live DSH session handle.
 */
export async function createRealDshLiveSession(params: {
  readonly homeDir: string
  readonly env: RingEnvironment
}): Promise<{
  readonly harness: 'dsh'
  readonly nativeId: string
  readonly modelId: string
  runPrompt(prompt: string, requestId: string): Promise<void>
  dispose(): Promise<void>
}> {
  const cliPath = resolveDshCli()
  const dshVersion = getDshVersion(cliPath) ?? '0.4.1-alpha.1'
  const bridgeToken = randomBytes(24).toString('hex')
  const controlToken = randomBytes(24).toString('hex')
  params.env.addSecretToRedact(bridgeToken, 'DSH_RING_BRIDGE_TOKEN')
  params.env.addSecretToRedact(controlToken, 'DSH_RING_CONTROL_TOKEN')

  const bridgeServer: Server = createServer(async (req, res) => {
    if (
      req.headers.authorization !== `Bearer ${bridgeToken}` ||
      req.method !== 'POST' ||
      req.url !== '/dsh-tool'
    ) {
      sendJson(res, 401, { ok: false, error: 'UNAUTHORIZED' })
      return
    }
    try {
      const body = await readJsonBody(req)
      const callerAgentId = String(body['callerAgentId'] ?? '')
      const toolName = String(body['toolName'] ?? '')
      const args = (body['args'] ?? {}) as Record<string, unknown>
      const result = await params.env.agentTools.invokeDshNativeTool(
        { agent: { id: callerAgentId } },
        toolName,
        args,
      )
      sendJson(res, 200, result)
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })

  await new Promise<void>((resolveListen) => bridgeServer.listen(0, '127.0.0.1', resolveListen))
  const bridgeAddr = bridgeServer.address() as AddressInfo
  const bridgeUrl = `http://127.0.0.1:${bridgeAddr.port}`

  let host: IsolatedDshHost | null = null
  let proc: BootedDshProcess | null = null
  try {
    host = await createIsolatedDshHost({ prefix: 'ring-dsh-live-' })
    const destCreds = join(host.homeDir, '.credentials.yaml')
    copyFileSync(join(params.homeDir, '.credentials.yaml'), destCreds)
    chmodSync(destCreds, 0o600)

    const pluginDir = join(host.homeDir, 'ring-driver-plugin')
    mkdirSync(pluginDir, { recursive: true })
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify(
        {
          name: 'conductable-ring-dsh-live',
          version: '0.0.0',
          type: 'module',
          main: 'index.js',
          dsh: { bundle: { patch: './cordis.patch.yml' } },
        },
        null,
        2,
      ),
      'utf8',
    )
    writeFileSync(
      join(pluginDir, 'cordis.patch.yml'),
      '- insert:\n    - id: conductable-ring-dsh-live\n      name: conductable-ring-dsh-live\n',
      'utf8',
    )
    writeFileSync(join(pluginDir, 'index.js'), buildDshRingDriverPlugin(dshVersion), 'utf8')

    await host.pluginAdd(pluginDir)
    const readyFile = join(host.homeDir, 'ring-dsh-ready.json')
    proc = await host.boot({
      extraEnv: {
        CONDUCTABLE_RING_DSH_READY: readyFile,
        CONDUCTABLE_RING_BRIDGE_URL: bridgeUrl,
        CONDUCTABLE_RING_BRIDGE_TOKEN: bridgeToken,
        CONDUCTABLE_RING_CONTROL_TOKEN: controlToken,
      },
    })

    const ready = await waitForReadyFile(readyFile, 60_000)
    if (!ready.ok || !ready.port || !ready.nativeId || !ready.modelId) {
      throw new Error(`DSH live session failed to initialize: ${ready.error ?? 'unknown'}`)
    }

    await params.env.bindDshNativeId(ready.nativeId)
    const controlUrl = `http://127.0.0.1:${ready.port}/prompt`
    const liveHost = host
    const liveProc = proc

    return {
      harness: 'dsh',
      nativeId: ready.nativeId,
      modelId: ready.modelId,
      async runPrompt(prompt: string, requestId: string): Promise<void> {
        const resp = await fetch(controlUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${controlToken}`,
          },
          body: JSON.stringify({ prompt, requestId }),
        })
        const payload = (await resp.json()) as { ok?: boolean; error?: string; outcome?: string }
        if (!resp.ok || !payload.ok) {
          throw new Error(
            `DSH live prompt failed (${requestId}): ${payload.error ?? payload.outcome ?? resp.status}`,
          )
        }
      },
      async dispose(): Promise<void> {
        await liveProc.shutdown()
        await liveHost.cleanup()
        await new Promise<void>((resolveClose) => bridgeServer.close(() => resolveClose()))
      },
    }
  } catch (err) {
    if (proc) await proc.shutdown()
    if (host) await host.cleanup()
    await new Promise<void>((resolveClose) => bridgeServer.close(() => resolveClose()))
    throw err
  }
}
