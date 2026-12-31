# Code style (conductable)

The minimum bar is the core code of windingwind/web-falcor at `f01001d2` (`packages/falcor/src`, `packages/render-passes/src`). Where this guide and conductable's architecture rules disagree, conductable's rules win. Those rules (docs/architecture.md) are: no base-class frameworks or generic dispatchers; between conductable workspace packages, compile-time imports go only to `@conductable/api-v1` (api-v1 itself has no runtime dependencies; `bundle` is manifest-only composition); documented host peers (`@deepseek-ai/*`) and private third-party dependencies are allowed; ESM NodeNext, strict TS with `noUncheckedIndexedAccess` + `exactOptionalPropertyTypes`, vitest colocated `*.test.ts`, and oxlint.

## Scope

Rules 2–6, 9, 14 and 18 are editorial rules for handwritten source. Generated files (e.g. provider
protocol types) are exempt from them but must carry a header naming the generator command and pinned
upstream version, be reproducible from that command, stay inside the owning package's `src/infra/`,
and pass build and boundary checks; adapter code around them meets the full bar.

## Rules

1. **One public entry per package.** Export the public surface only from `src/index.ts` (api-v1 additionally exposes the subpaths declared in its `package.json` `exports`; nothing else is public). Consumers import the package root, never deep paths (all 86 render-passes imports use the bare `@web-falcor/falcor`). In conductable, imports between workspace packages go only to `@conductable/api-v1`; host peers and private dependencies are unaffected.
   `falcor/src/index.ts:1-7` — `export * from "./Core/Error.js";` …; `render-passes/src/FXAA/FXAA.ts:13-26` — `} from "@web-falcor/falcor";`

2. **One concept per file, named after its main export.** A file holds one class or one cohesive set of functions. Target 300 lines or fewer and split anything over 500 (web-falcor core: file median ~150 lines, p90 ~440). Use conductable's lowercase/kebab directory and file naming, not web-falcor's PascalCase, which only mirrors upstream C++.
   `falcor/src/Utils/Algorithm/UnionFind.ts` (41 lines), `falcor/src/Core/API/Fence.ts` (48 lines)

3. **Small functions.** Keep functions short: aim for 15 lines or fewer, and split or justify anything over 40 (web-falcor core, named functions/methods/constructors/getters excluding inline callbacks: median ~6, p75 ~14, p90 ~32 lines). Validate and return early, and keep a single level of intent per function.
   `falcor/src/Core/Enum.ts:16-20` — `const item = info.find(([v]) => v === value);` / `if (!item) throw new RuntimeError(...)` / `return item[1];`

4. **Every file starts with a doc header that says why it exists.** State the module's purpose and any deliberate divergence from the obvious design, in 1–8 lines.
   `falcor/src/Core/API/Resource.ts:1-5` — `Barrier/state tracking methods are intentionally absent: WebGPU tracks resource states internally`

5. **Doc comments on exports; inline comments explain why, not what.** Give each exported function, field or option one sentence on its contract (units, "throws if", "undefined when"). Inline comments record constraints and reasons.
   `falcor/src/Core/API/Buffer.ts:17-20` — `/** Size in bytes. */` / `/** Struct stride in bytes for structured buffers, 0 otherwise. */`; `falcor/src/Utils/Algorithm/UnionFind.ts:31` — `// The smaller set is parented under the larger one.`

6. **Identifier naming.** Use `PascalCase` for types, classes and enums, `camelCase` for functions and members, and `UPPER_SNAKE_CASE` for module-level constants (conductable divergence: web-falcor uses `kPascalCase`; ours follows the existing draft api-v1 exports, e.g. `ERROR_CODES`, `SESSION_SERVICE_KEY`). Name booleans as predicates (`valid`, `hasClass`, `enumHasValue`). Do not copy web-falcor's C++ `mField` member prefix or its snake_case Python aliases.
   `falcor/src/Core/API/Fence.ts:10` — `export const kAutoSignalValue = 0xffffffffffffffffn;`

7. **Model variants as discriminated unions.** Give each variant a literal `kind` field and narrow on it, rather than using optional-field bags or class hierarchies.
   `falcor/src/Core/Program/ParameterBlock.ts:25-42` — `interface CBufferSlot { kind: "cbuffer"; … }` / `interface ResourceSlot { kind: "resource"; … }` / `type Slot = CBufferSlot | ResourceSlot;`

8. **Desc/DTO in, resolved internal state out.** Public inputs are plain `*Desc`/options interfaces with documented optional fields. Resolve all defaults once in the constructor or factory into `readonly` fields, so internal code never sees `undefined`. Under `exactOptionalPropertyTypes`, write `?: T` and never `?: T | undefined` unless the distinction matters.
   `falcor/src/Core/API/Buffer.ts:44-47` — `this.structSize = desc.structSize ?? 0;` / `this.memoryType = desc.memoryType ?? MemoryType.DeviceLocal;`

9. **No `any`, no suppression.** Core has 3 explicit `any` across about 65k lines, all in one proxy (`ParameterBlock.ts`), plus zero `@ts-ignore` and zero TODO/FIXME. Use `unknown` and narrow it, with `asserts` helpers where needed. In conductable, replace a non-null `!` on indexed access with a guard. Web-falcor's roughly 4k `!` are below the bar.
   `falcor/src/Core/Error.ts:23-25` — `export function assert(condition: unknown, message = "Assertion failed"): asserts condition {`

10. **Typed errors with context, thrown at the boundary.** Throw errors from a small named hierarchy (`ArgumentError` for bad input, `RuntimeError` for bad state). Validate inputs at the constructor or entry point and give safe context: field path, violated constraint, stable code. Include a value only when it is known to be safe (numbers, enum literals, ids); never echo credentials, prompts, message bodies or native request payloads — redact before logging or serializing, and test rejections with a sentinel secret. Do not use a bare `throw new Error` (web-falcor still has 109 of them against 417 typed). Errors crossing a package boundary are `ConductableErrorV1` values with a stable v1 code; typed error classes stay package-private.
    `falcor/src/Core/API/Buffer.ts:50-53` — `throw new ArgumentError(\`Buffer size (${this.size}) must be a multiple of structSize (${this.structSize})\`);`

11. **Swallow errors only as a documented fallback.** A `catch {}` is allowed only when the function's documented contract is "returns null/false on failure". Otherwise rethrow or log. A degraded mode must log once at warning level.
    `falcor/src/Core/AssetResolver.ts:109-118` — `async function probeUrl(...)` … `} catch { return false; }`; `falcor/src/Utils/Threading/WorkerPool.ts:56`

12. **Release resources and restore state in `finally`.** Anything acquired (handles, temporary global state, native memory) is released in `try/finally` in the same function. Owned children are disposed by the owner's `destroy()`/`dispose()`.
    `falcor/src/Core/AssetResolver.ts:265-273` — `const saved = …clone();` / `try { return await fn(); } finally { AssetResolver.setDefaultResolver(saved); }`

13. **Inject side effects so code is testable without mocks.** Pass I/O (fetch, fs, clock) in as constructor parameters with production defaults. Tests then supply plain fakes.
    `falcor/src/Core/AssetResolver.ts:129-132` — `constructor(private readonly exists: ExistsProbe = urlExists, private readonly list: DirectoryLister = listDirectory)`

14. **Imports: named, type-only where possible, explicit `.js` extension.** Use `import type` / inline `type` for types (304 uses, enforced by `verbatimModuleSyntax`). Use named exports only, and no default exports in core. Relative specifiers end in `.js`, as NodeNext requires.
    `falcor/src/Core/API/Buffer.ts:13-14` — `import { ArgumentError, RuntimeError } from "../Error.js";` / `import type { Device } from "./Device.js";`

15. **Configuration: typed defaults in one place, read once.** Declare each option's default next to its type, read options with `get(name, default)` at construction, and make the object round-trip to the same properties. In conductable, a plugin's configuration schema is package-private and declared once beside its `apply`; only cross-package contracts belong in `api-v1`.
    `render-passes/src/FXAA/FXAA.ts:32-38,47-49` — `private mParameters: { edgeThresholdMin: number; … } = { edgeThresholdMin: 0.0312, … };` / `getProperties(): Properties { return new Properties({ ...this.mParameters }); }`

16. **Log through one leveled logger, never `console.*`.** Messages are prefixed with the component, and say what happened and what the fallback is. In conductable, plugin code uses the host-provided Cordis logger (`ctx.logger`); standalone tooling under `scripts/` may write to stdout/stderr. Web-falcor's 15 core files that call `console.*` directly are below the bar.
    `falcor/src/Utils/Logger.ts:23-25` — `static warning(msg: string): void { if (Logger.level >= LogLevel.Warning) console.warn(...) }`

17. **Tests: behaviour-named, fakes over mocks, one `describe` per unit.** `it` names state the expected behaviour. Fixtures are small local helper functions. Web-falcor keeps tests in `packages/*/tests/*.test.ts`; conductable colocates unit tests as `foo.test.ts` next to `foo.ts`; contract, integration, e2e, security and compat tests live under `tests/`.
    `falcor/tests/asset-resolver.test.ts:7-15,18` — `function makeResolver(files: string[])` … `it("isAbsoluteUrl accepts root-relative and scheme-qualified paths", …)`

18. **No dead code or speculative hooks.** Ship no TODOs, commented-out code, or unused exports. A parameter kept only for interface conformance is `_`-prefixed and documented.
    `falcor/src/Utils/Sampling/AliasTable.ts:21-22` — `/** \`rng\` is accepted for API parity; … never draws. */ constructor(device, weightsIn, _rng?: unknown)`

**Excluded from web-falcor (do not copy):** abstract base classes with no-op hooks (`RenderPass`), global singletons and the side-effect plugin registry (`PluginManager.instance()`, `registerRenderPass`), which conductable bans as a base-class framework or generic dispatcher. Also excluded: `m`-prefixed members, Python snake_case alias accessors, lines over 160 chars (708 in core, so let the formatter wrap), and the god files `Scene.ts` (3449 lines), `SceneBuilder.ts` (2275) and the importers (up to 1100 lines, functions up to 554 lines).

## Review checklist

- [ ] Public symbols are exported only via `src/index.ts` (or declared api-v1 subpaths). Imports between workspace packages go only to `@conductable/api-v1`; host peers are documented peers.
- [ ] No new file is over 500 lines, and no function is over 40 lines without a stated reason.
- [ ] New files have a "why" header, and every export has a one-line doc comment.
- [ ] There is no `any`, `@ts-ignore`, unjustified `!`, TODO or commented-out code.
- [ ] Variants use `kind` unions. Optional DTO fields are defaulted once into `readonly` internal state.
- [ ] Errors are typed, carry safe context (path, constraint, code; no secrets or payloads), and are thrown at entry. Every `catch {}` has a documented fallback contract.
- [ ] Acquired resources and temporary state are released in `finally` or by the owner's dispose.
- [ ] I/O is injected. Unit tests are colocated (shared suites under `tests/`), behaviour-named and use fakes, not module mocks.
- [ ] Plugin logging goes through `ctx.logger` (no `console.*`; scripts excepted). Config defaults are declared once, typed, and package-private.
- [ ] No base class, global registry or generic dispatcher was introduced.
