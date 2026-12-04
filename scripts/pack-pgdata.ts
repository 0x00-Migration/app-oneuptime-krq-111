/**
 * Regenerates `src/backend/vendor/pgdata.template.gz`.
 *
 * The template is a PGlite cluster: initial db init, the app migrations applied,
 * a clean shutdown, then packed into one gzip blob. Shipping it means a first
 * boot only restores ~1000 files (parallel writes) instead of running initdb and
 * the migrations inside WebAssembly, which cost ~7s on a cold start. Migrations
 * are idempotent at boot, so the template never has to be exactly current; it is
 * only a speed-up.
 *
 * Run with `bun run scripts/pack-pgdata.ts` after bumping `@electric-sql/pglite`,
 * changing the vendor WASM files, or adding a migration.
 */
import { PGlite } from '@electric-sql/pglite'
import { gzipSync } from 'node:zlib'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { applyMigrations } from '../src/backend/db'

const root = process.cwd()
const vendor = join(root, 'src/backend/vendor/pglite')
const workspace = join(root, '.upstream-work/pack-pgdata')
const dataDir = join(workspace, 'pgdata')
const output = join(root, 'src/backend/vendor/pgdata.template.gz')

const MAGIC = 'OUPGDATA1'

interface TemplateIndex {
  /** PostgreSQL major version of the packed cluster, for diagnostics. */
  version: string
  entries: { path: string; size: number; kind: 'file' | 'dir' }[]
}

async function listCluster(directory: string, base = ''): Promise<TemplateIndex['entries']> {
  const entries: TemplateIndex['entries'] = []
  for (const entry of await readdir(join(directory, base), { withFileTypes: true })) {
    const path = base ? `${base}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      entries.push({ path, size: 0, kind: 'dir' })
      entries.push(...(await listCluster(directory, path)))
    } else {
      entries.push({ path, size: (await stat(join(directory, path))).size, kind: 'file' })
    }
  }
  return entries.sort((a, b) => a.path.localeCompare(b.path))
}

await rm(workspace, { recursive: true, force: true })
await mkdir(dataDir, { recursive: true })

const database = await PGlite.create({
  dataDir,
  pgliteWasmModule: await WebAssembly.compile(await readFile(join(vendor, 'pglite.wasm'))),
  initdbWasmModule: await WebAssembly.compile(await readFile(join(vendor, 'initdb.wasm'))),
  fsBundle: new Blob([await readFile(join(vendor, 'pglite.data'))]),
})

await applyMigrations(database)
await database.close()

const version = (await readFile(join(dataDir, 'PG_VERSION'), 'utf8')).trim()

const entries = await listCluster(dataDir)
const files = entries.filter((entry) => entry.kind === 'file')

const chunks: Buffer[] = []
const index: TemplateIndex = { version, entries }
let cursor = 0

for (const entry of files) {
  const bytes = await readFile(join(dataDir, entry.path))
  if (bytes.length !== entry.size) throw new Error(`${entry.path} changed size while packing`)
  entry.size = bytes.length
  chunks.push(bytes)
  cursor += bytes.length
}

const header = Buffer.from(JSON.stringify(index), 'utf8')
const prefix = Buffer.alloc(MAGIC.length + 4)
prefix.write(MAGIC, 0, 'ascii')
prefix.writeUInt32LE(header.length, MAGIC.length)

const packed = gzipSync(Buffer.concat([prefix, header, ...chunks]), { level: 9 })
await writeFile(output, packed)

console.log(
  `packed ${files.length} files + ${entries.length - files.length} dirs, ${(cursor / 1048576).toFixed(1)}MB raw -> ` +
    `${(packed.length / 1048576).toFixed(1)}MB at ${relative(root, output).split(sep).join('/')} (PostgreSQL ${version})`,
)
