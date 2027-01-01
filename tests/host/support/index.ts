/**
 * Barrel exports for shared real-DSH-host restart helpers (`tests/host/support/`).
 */
export {
  HOST_RESTART_PLUGINS,
  inspectProfileSessionStorage,
  killHostWithSigkill,
  waitForHostRestartEvent,
  writeHostRestartPatch,
  type HostPatchPluginEntry,
  type HostRestartTraceEvent,
} from './restart-helpers.js'
