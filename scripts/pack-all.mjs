// Packs every workspace package (packages/* and examples/*) into artifacts/packages/<stamp>/ and
// writes SHA256SUMS plus a manifest with versions and dependency metadata. These tarballs are the
// unit of install / frozen-RC compatibility testing; never rebuild a frozen candidate.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { conductableCommit } from './lib/evidence.mjs'

const stamp = process.argv[2] ?? new Date().toISOString().replace(/[:.]/g, '-')
const out = resolve('artifacts', 'packages', stamp)
mkdirSync(out, { recursive: true })

const dirs = ['packages', 'examples'].flatMap(g => readdirSync(g).map(d => join(g, d)))
const entries = []
for (const dir of dirs) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const res = execFileSync('pnpm', ['pack', '--pack-destination', out, '--json'], { cwd: dir, encoding: 'utf8' })
  const info = JSON.parse(res)
  const file = info.filename.split('/').pop()
  const sha256 = createHash('sha256').update(readFileSync(join(out, file))).digest('hex')
  entries.push({
    name: pkg.name, version: pkg.version, dir, file, sha256,
    engines: pkg.engines ?? null, dshBundle: pkg.dsh?.bundle ?? null,
    dependencies: pkg.dependencies ?? {}, peerDependencies: pkg.peerDependencies ?? {},
    files: info.files?.map(f => f.path) ?? [],
  })
  console.log(`packed ${pkg.name}@${pkg.version} -> ${file}`)
}
writeFileSync(join(out, 'SHA256SUMS'), entries.map(e => `${e.sha256}  ${e.file}`).join('\n') + '\n')
writeFileSync(join(out, 'manifest.json'), JSON.stringify({ conductableCommit: conductableCommit(), createdAt: new Date().toISOString(), packages: entries }, null, 2) + '\n')
console.log(`\n${entries.length} packages -> ${out}`)
