/**
 * Shared RuntimeProviderV1 contract suite executed against `@conductable/provider-claude`.
 *
 * Uses an injected in-memory fake transport (no module mocks) to exercise all 11 R01 contract
 * requirements including observed-session ownership and digest/generation-bound approval requests.
 */
import { asRequestId } from '../../packages/api-v1/src/common/index.js'
import type { PendingRequest, SessionRef } from '../../packages/api-v1/src/session/index.js'
import {
  createClaudeProvider,
  type ClaudeRuntimeTransport,
  type ClaudeStreamEvent,
  type ClaudeTurnHandle,
  type ClaudeTurnParams,
} from '../../packages/provider-claude/src/index.js'
import { runProviderContractSuite } from './provider/index.js'

function makeContractTransport(): {
  readonly transport: ClaudeRuntimeTransport
  triggerPermission(ref: SessionRef): Promise<void>
} {
  let latestParams: ClaudeTurnParams | null = null
  const transport: ClaudeRuntimeTransport = {
    startTurn(params: ClaudeTurnParams): ClaudeTurnHandle {
      latestParams = params
      const sid = params.sessionId ?? params.resumeNativeId ?? 'contract-sdk-sess'
      const events: AsyncIterable<ClaudeStreamEvent> = {
        async *[Symbol.asyncIterator]() {
          yield { kind: 'init', nativeSessionId: sid }
          yield { kind: 'assistant_text', text: `ack:${params.prompt}` }
          yield { kind: 'result', isError: false, stopReason: 'end_turn', terminalReason: 'completed' }
        },
      }
      return {
        events,
        interrupt: async () => undefined,
        close: () => undefined,
      }
    },
    listHistory: async () => [],
    persistPendingSession: async () => undefined,
    clearPendingSession: async () => undefined,
  }

  return {
    transport,
    async triggerPermission() {
      if (!latestParams) return
      const ac = new AbortController()
      void latestParams.onPermissionRequest({
        requestId: 'contract-native-req-1',
        toolUseId: 'toolu-contract-1',
        toolName: 'Write',
        input: { file_path: '/tmp/contract-ws/file.txt', content: 'ok' },
        signal: ac.signal,
      })
    },
  }
}

runProviderContractSuite(
  () => {
    const fake = makeContractTransport()
    const provider = createClaudeProvider(
      { defaultWorkspace: { rootPath: '/tmp/contract-ws' } },
      fake.transport,
    )

    return {
      provider,
      workspace: { rootPath: '/tmp/contract-ws' },
      dispose: () => provider.dispose(),
      seedObservedSession: () =>
        provider.seedObservedSession('observed-claude-1', { rootPath: '/tmp/contract-ws' }, 'Observed'),
      triggerPendingRequest: async (ref: SessionRef): Promise<PendingRequest> => {
        await provider.execute(ref, {
          kind: 'send',
          requestId: asRequestId('seed-turn-for-req'),
          content: 'trigger permission',
        })
        await fake.triggerPermission(ref)
        const pending = (await provider.snapshot(ref)).pendingRequests[0]
        if (!pending) throw new Error('Expected pending request to be opened')
        return pending
      },
      waitForIdle: async (ref: SessionRef) => {
        for (let i = 0; i < 40; i += 1) {
          if ((await provider.snapshot(ref)).activity === 'idle') return
          await new Promise((r) => setTimeout(r, 5))
        }
      },
    }
  },
  { suiteName: '@conductable/provider-claude RuntimeProviderV1 contract suite' },
)
