import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'

// Executable browser-consumer check (audit m8, ADR-0007 §10): a fresh Node process blocks every
// built-in module through a resolve hook, removes Node-only globals, then loads each public entry
// point of the built package and exercises UTF-8 session ids and Web Crypto digests. Requires
// `pnpm build` first, as in CI; a missing build fails instead of skipping.
const PKG = join(dirname(fileURLToPath(import.meta.url)), '..')

const BLOCK_BUILTINS_HOOK = `
import { isBuiltin } from 'node:module'
export async function resolve(specifier, context, next) {
  if (isBuiltin(specifier)) throw new Error('browser consumer imported built-in ' + specifier)
  return next(specifier, context)
}`

const CONSUMER = `
import { register } from 'node:module'
register('data:text/javascript,' + encodeURIComponent(${JSON.stringify(BLOCK_BUILTINS_HOOK)}))
const entries = JSON.parse(process.argv[1])
const out = process.stdout
const hidden = ['Buffer', 'process', 'global', 'setImmediate', 'clearImmediate']
const saved = Object.fromEntries(hidden.map(k => [k, globalThis[k]]))
for (const k of hidden) delete globalThis[k]
const result = { loaded: [], hiddenStillVisible: hidden.filter(k => k in globalThis) }
try {
  const mods = {}
  for (const [name, url] of Object.entries(entries)) { mods[name] = await import(url); result.loaded.push(name) }
  const s = mods['./session']
  result.sessionId = s.toSessionId(s.asProviderInstanceId('dsh:\\u00e9'), s.asNativeSessionId('caf\\u00e9 \\uD83D\\uDE80'))
  result.digest = await mods['.'].payloadDigest({ b: 'caf\\u00e9', a: [1, null] })
} catch (err) {
  result.error = String(err && err.message)
} finally {
  Object.assign(globalThis, saved)
}
out.write(JSON.stringify(result))
`

function publicEntries(): Record<string, string> {
  const pkg = JSON.parse(readFileSync(join(PKG, 'package.json'), 'utf8')) as { exports: Record<string, unknown> }
  const entries: Record<string, string> = {}
  for (const [key, target] of Object.entries(pkg.exports)) {
    if (typeof target !== 'object' || target === null) continue
    const file = join(PKG, String((target as Record<string, unknown>)['default']))
    if (!existsSync(file)) throw new Error(`build output missing for export '${key}'; run pnpm build`)
    entries[key] = pathToFileURL(file).href
  }
  return entries
}

describe('api-v1 browser consumer', () => {
  it('loads every public entry point without Node built-ins or globals and runs ids and digests', () => {
    const entries = publicEntries()
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', CONSUMER, JSON.stringify(entries)], { encoding: 'utf8' })
    const result = JSON.parse(stdout) as Record<string, unknown>
    expect(result['error']).toBeUndefined()
    expect(result['hiddenStillVisible']).toEqual([])
    expect(result['loaded']).toEqual(Object.keys(entries))
    const payload = `${'dsh:é'.length}:dsh:é:café 🚀`
    expect(result['sessionId']).toBe(`sess_v1_${Buffer.from(payload, 'utf8').toString('base64url')}`)
    const canonical = '{"a":[1,null],"b":"café"}'
    expect(result['digest']).toBe(`sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`)
  })
})
