/**
 * Public entry point for the shared isolated DSH host integration test harness.
 *
 * All lanes import from this barrel rather than internal support modules or forking spawners.
 */
export {
  assertHasPlugin,
  assertNoPlugin,
  parseDumpConfigYaml,
  parseInactiveWarnings,
  type DshConfigEntry,
  type DumpConfigResult,
  type InactiveEntry,
  type PluginMatcher,
} from './dsh-config.js'
export {
  assertNoReservedEnvOverrides,
  assertNotOwnerDshHome,
  buildIsolatedEnv,
  buildSanitizedBaseEnv,
  collectStartupLogsSync,
  getDshVersion,
  listStartupLogNamesSync,
  mergeIsolatedChildEnv,
  resolveDshCli,
  resolveRealPath,
  type BuildIsolatedEnvOptions,
  type ResolveDshCliOptions,
  type StartupLogFile,
} from './dsh-env.js'
export {
  createIsolatedDshHost,
  IsolatedDshHost,
  type CreateIsolatedDshHostOptions,
  type ExecResult,
} from './dsh-host.js'
export {
  bootDshProcess,
  type ActivationReport,
  type BootedDshProcess,
  type BootOptions,
  type BootProcessDeps,
  type ShutdownOptions,
  type ShutdownPhase,
  type ShutdownResult,
} from './dsh-process.js'
export {
  DshActivationError,
  DshArgumentError,
  DshHostError,
  redactTokens,
  type ActivationErrorSummary,
} from './errors.js'
