# Upstream note: macOS `dsh --profile web` shutdown blocks main thread in `uv__fsevents_close`

- **Target version:** DeepSeek Harness (DSH) `0.4.1-alpha.1` (packaged macOS Desktop CLI `/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh`, `ELECTRON_RUN_AS_NODE=1`)
- **Platform:** macOS arm64
- **Affected gates:** `pnpm test:host` (`tests/host/dsh/host-harness.test.ts` and all parallel `tests/host/dsh/*.test.ts` shutdowns)
- **Status:** Upstream observation recorded for owner coordination per `AGENTS.md` (mitigated in conductable via `fileParallelism: false` for `host`/`probes` in `vitest.config.ts`, `A-15`).

## Symptom

When multiple `dsh --profile web --no-open --port 0` processes (each with its own isolated `DSH_HOME`) shut down concurrently on `SIGTERM`, they do not exit within DSH's own 5-second `PROCESS_SHUTDOWN_TIMEOUT_MS` budget (`createProcessShutdown`) and do not respond to a second `SIGTERM` force-exit signal. Under 7 parallel host test files, every `dsh` process remains alive past 20 seconds and is terminated by `SIGKILL` unless waited on for 26–36 seconds.

## Root cause (macOS `sample` evidence)

Sampling a live `dsh --profile web` process (`com.deepseek.dsh`) 2.5 seconds after `SIGTERM` shows the main thread synchronously blocked in libuv's macOS FSEvents teardown semaphore inside the `SIGTERM` microtask:

```text
uv_run
  uv__io_poll
    uv__signal_event
      node::AsyncWrap::MakeCallback
        v8::Function::Call
          v8::MicrotasksScope::~MicrotasksScope()
            node::HandleWrap::Close
              uv_close
                uv_fs_event_stop
                  uv__fsevents_close
                    uv_sem_wait
                      semaphore_wait_trap (in libsystem_kernel.dylib)
```

Because `uv__fsevents_close` synchronously blocks the main thread on `uv_sem_wait` while macOS `fseventsd` tears down Cordis `fs.watch` handles:

1. DSH's 5-second `setTimeout(() => forceExitOnce(code), PROCESS_SHUTDOWN_TIMEOUT_MS)` timer cannot fire while the main thread is blocked.
2. A second `SIGTERM` cannot be dispatched by `uv__signal_event` while the main thread is stuck inside the first signal callback's microtask.
3. When multiple `dsh` processes tear down `FSEvents` streams concurrently, `fseventsd` serializes teardown across processes, scaling the main-thread stall linearly with concurrency.

## Measurements (DSH `0.4.1-alpha.1`, macOS arm64)

Each run booted `dsh --profile web --no-open --port 0` in a fresh `DSH_HOME`, sent `SIGTERM` immediately after readiness (`dsh web: http://...`), and recorded exit status and wall-clock shutdown latency:

| Concurrency | Boot time | Shutdown time to `exitCode=0` | Result |
| --- | --- | --- | --- |
| 1 process (serial) | ~2.5s | `3848ms` | `code=0, sig=null` |
| 7 processes (parallel) | `3937ms`–`4068ms` | `25919ms`, `26116ms`, `29390ms`, `31992ms`, `34608ms`, `35170ms`, `36104ms` | All 7 exited `code=0, sig=null` once `uv__fsevents_close` unblocked |

## Suggested upstream follow-up

- Avoid opening unnecessary `fs.watch` handles (or consolidate/debounce watchers) in headless/CLI web profile runs where hot-reload watching is not needed, or provide a CLI flag/config option to disable file watching during non-interactive runs.
- Note that `PROCESS_SHUTDOWN_TIMEOUT_MS` (5s) cannot bound shutdown on macOS when `fiber.dispose()` synchronously closes many `fs.watch` handles via `uv__fsevents_close`.
