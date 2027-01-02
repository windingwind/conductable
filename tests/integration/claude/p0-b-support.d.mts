/** Type declarations for `p0-b-support.mjs` so strict Vitest TypeScript tests typecheck without `any`. */
export declare const TMP_ROOT: string
export declare const CLAUDE_AUTH_FILES: readonly string[]
export declare function hasClaudeConfigAuth(configDir: string): boolean
export declare function assertNotDesignatedClaudeTestHome(
  configDir: string,
  baseEnv?: Readonly<Record<string, string | undefined>>,
): void
export declare function cloneClaudeAuthToDisposableConfigDir(
  sourceConfigDir: string,
  parentDir?: string,
  baseEnv?: Readonly<Record<string, string | undefined>>,
): { readonly configDir: string; dispose(): void }
export declare function createEphemeralClaudeConfigDir(parentDir?: string): string
export declare function stripAmbientAnthropicEnv<T extends Record<string, string | undefined>>(targetEnv: T): T
export declare function applyIsolatedClaudeProcessEnv(
  configDir: string,
  baseEnv?: Readonly<Record<string, string | undefined>>,
): () => void
export declare function resolveClaudeLiveCredentials(
  baseEnv?: Readonly<Record<string, string | undefined>>,
): {
  readonly hasCredentials: boolean
  readonly configDir: string | null
  readonly authMode: 'config-dir' | 'none'
  readonly reason: string | null
}
export declare function prepareDisposableProbeEnv(
  baseEnv?: Readonly<Record<string, string | undefined>>,
): {
  readonly env: Record<string, string | undefined>
  readonly configDir: string
  dispose(): void
}
export declare function prepareProbeEnv(
  baseEnv?: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined>
export declare function withIsolatedP0bEnv<T>(
  fn: (env: Record<string, string | undefined>) => Promise<T> | T,
): Promise<T>
export declare function loadPinnedSdk(): Promise<{
  readonly sdk: {
    readonly getSessionMessages: (
      sessionId: string,
      options?: { readonly dir?: string },
    ) => Promise<ReadonlyArray<{ readonly uuid: string; readonly type: string; readonly message: unknown }>>
  }
}>
export declare function redactValue<T>(value: T, extraPaths?: readonly string[]): T
export declare function summarizeMessage(msg: Readonly<Record<string, unknown>>): Record<string, unknown>
