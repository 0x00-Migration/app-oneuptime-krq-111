import { PGlite } from '@electric-sql/pglite'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

/**
 * The backend is bundled into `backend/src/server.js` and its run-time files
 * are copied next to it at the same project-relative paths, so everything is
 * resolved from the module's own directory rather than from the working
 * directory (which is the app data directory under Dopame).
 */
const moduleDir: string = (() => {
  const meta = import.meta as unknown as { dir?: string; url?: string }
  if (typeof meta.dir === 'string') return meta.dir
  return dirname(fileURLToPath(meta.url as string))
})()

export function backendPath(relativeToBackend: string): string {
  // Project layout: the module lives in `src/backend/`. Built layout: the
  // bundle sits at `backend/src/server.js` and the run-time files are copied to
  // `backend/src/backend/...`. Walking up a few directories and accepting a
  // leading `src/` covers both without depending on the working directory.
  const roots = [moduleDir, join(moduleDir, '..'), join(moduleDir, '../..'), join(moduleDir, '../../..')]

  for (const root of roots) {
    for (const prefix of ['', 'src']) {
      const candidate = join(root, prefix, relativeToBackend)
      if (existsSync(candidate)) return candidate
    }
  }

  throw new Error(`cannot find ${relativeToBackend} next to ${moduleDir}`)
}

export type Database = PGlite

export interface OpenDatabaseResult {
  database: Database
  /** How the cluster came to be: restored template, initdb, or an existing dir. */
  boot: 'template' | 'initdb' | 'existing'
  timings: { wasm: number; cluster: number; migrate: number; total: number }
}

const TEMPLATE_MAGIC = 'OUPGDATA1'
const RESTORE_CONCURRENCY = 16

interface TemplateIndex {
  version: string
  entries: { path: string; size: number; kind: 'file' | 'dir' }[]
}

/**
 * PostgreSQL runs in the backend process: PGlite is the PostgreSQL 19 engine
 * compiled to WebAssembly, and it keeps its cluster in `ACDE_APP_DATA/pgdata`,
 * so the data survives app restarts without a separately installed server.
 *
 * A cold `initdb` inside WebAssembly costs 5-7s, which is most of the first
 * boot. `backend/vendor/pgdata.template.gz` is a cluster produced by
 * `scripts/pack-pgdata.ts`: initialised once, then migrated, then packed. A
 * first boot restores it with parallel file writes and re-runs `applyMigrations`,
 * which is idempotent, so a template packed before a new migration simply
 * applies the missing one. When the schema changes, re-run the packer to keep
 * the fast path fast; correctness never depends on it.
 */
export async function openDatabase(dataRoot: string): Promise<OpenDatabaseResult> {
  const started = Date.now()
  const dataDir = join(dataRoot, 'pgdata')
  await mkdir(dataDir, { recursive: true })

  const vendor = backendPath(join('backend', 'vendor', 'pglite'))
  const templatePath = backendPath(join('backend', 'vendor', 'pgdata.template.gz'))

  const wasmStart = Date.now()
  const filesystem = await readFile(join(vendor, 'pglite.data'))
  const postgres = await WebAssembly.compile(await readFile(join(vendor, 'pglite.wasm')))
  const wasm = Date.now() - wasmStart

  const clusterStart = Date.now()
  let boot: OpenDatabaseResult['boot'] = 'existing'
  let releaseInit: (() => Promise<void>) | null = null

  if (!existsSync(join(dataDir, 'PG_VERSION'))) {
    // Two processes opening the same fresh directory would otherwise interleave
    // their restores. The lock is a directory, so creating it is atomic.
    releaseInit = await acquireInitLock(dataRoot, dataDir)
    boot = existsSync(join(dataDir, 'PG_VERSION'))
      ? 'existing'
      : (await restoreTemplate(templatePath, dataDir))
        ? 'template'
        : 'initdb'
  }

  let database: Database
  try {
    database = await createCluster(dataDir, postgres, filesystem, boot === 'initdb')

    if (boot === 'template') {
      // A template that cannot be opened is worse than no template: rebuild it
      // from scratch. The directory held no user data (PG_VERSION was missing).
      try {
        await database.query('select 1')
      } catch (error) {
        console.error('[oneuptime] restored cluster is unusable, falling back to initdb', error)
        await database.close().catch(() => {})
        await resetDirectory(dataDir)
        boot = 'initdb'
        database = await createCluster(dataDir, postgres, filesystem, true)
      }
    }
  } finally {
    await releaseInit?.()
  }

  const cluster = Date.now() - clusterStart

  const migrateStart = Date.now()
  await applyMigrations(database)
  const migrateMs = Date.now() - migrateStart

  const timings = { wasm, cluster, migrate: migrateMs, total: Date.now() - started }
  console.log(
    `[oneuptime] database ready in ${timings.total}ms ` +
      `(${boot}: wasm ${wasm}ms, cluster ${cluster}ms, migrations ${migrateMs}ms)`,
  )

  return { database, boot, timings }
}

async function createCluster(
  dataDir: string,
  postgres: WebAssembly.Module,
  filesystem: Uint8Array,
  needInitdb: boolean,
): Promise<Database> {
  const vendor = backendPath(join('backend', 'vendor', 'pglite'))

  // initdb.wasm is only compiled when the cluster really has to be created;
  // the template path saves the compile as well as the work.
  const initdbWasmModule = needInitdb
    ? await WebAssembly.compile(await readFile(join(vendor, 'initdb.wasm')))
    : undefined

  return PGlite.create({
    dataDir,
    pgliteWasmModule: postgres,
    initdbWasmModule,
    fsBundle: new Blob([filesystem]),
  })
}

async function resetDirectory(directory: string): Promise<void> {
  const entries = await readdir(directory).catch(() => [] as string[])
  await Promise.all(entries.map((entry) => rm(join(directory, entry), { recursive: true, force: true })))
}

const INIT_LOCK = '.pgdata-init.lock'

/**
 * Serialises the very first start of a data directory. `mkdir` fails with
 * EEXIST atomically, which is all a lock needs here. If another process is
 * initialising, we wait for its `PG_VERSION` (up to ~10s) and then open the
 * finished cluster instead of racing it. A stale lock from a crashed boot is
 * tolerated: after the wait we proceed, and the restore is idempotent.
 */
async function acquireInitLock(dataRoot: string, dataDir: string): Promise<() => Promise<void>> {
  const lock = join(dataRoot, INIT_LOCK)

  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await mkdir(lock)
      return async () => {
        await rm(lock, { recursive: true, force: true }).catch(() => {})
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
      // Another process is initialising. Wait for it to finish and let go.
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  // The holder never released (crashed); restore is idempotent, so proceed.
  if (!existsSync(join(dataDir, 'PG_VERSION'))) {
    console.warn('[oneuptime] stale database init lock, continuing without it')
  }
  return async () => {}
}

/**
 * Writes the packed cluster into `dataDir`. File count, not byte count, is what
 * costs time on a cold cache, so writes are batched instead of serialised.
 * Returns false when the template is missing or unreadable, in which case the
 * caller falls back to initdb.
 */
async function restoreTemplate(templatePath: string, dataDir: string): Promise<boolean> {
  let blob: Buffer
  try {
    blob = gunzipSync(await readFile(templatePath))
  } catch (error) {
    console.error('[oneuptime] cluster template unavailable, falling back to initdb', error)
    return false
  }

  try {
    const headerLength = blob.readUInt32LE(TEMPLATE_MAGIC.length)
    const headerStart = TEMPLATE_MAGIC.length + 4
    const index = JSON.parse(blob.subarray(headerStart, headerStart + headerLength).toString('utf8')) as TemplateIndex

    let cursor = headerStart + headerLength
    const directories: string[] = []
    const writes: { target: string; content: Buffer }[] = []

    for (const entry of index.entries) {
      if (entry.path.startsWith('/') || entry.path.includes('..')) {
        throw new Error(`refusing to restore suspicious path ${entry.path}`)
      }

      const target = join(dataDir, entry.path)
      if (entry.kind === 'dir') {
        directories.push(target)
        continue
      }

      writes.push({ target, content: blob.subarray(cursor, cursor + entry.size) })
      cursor += entry.size
    }

    // Parents before children: a file write must never race its own directory.
    await Promise.all(directories.map((directory) => mkdir(directory, { recursive: true })))

    await Promise.all(
      Array.from({ length: RESTORE_CONCURRENCY }, async (_, worker) => {
        for (let i = worker; i < writes.length; i += RESTORE_CONCURRENCY) {
          await writeFile(writes[i].target, writes[i].content)
        }
      }),
    )

    if (!existsSync(join(dataDir, 'PG_VERSION'))) throw new Error('template did not produce PG_VERSION')

    return true
  } catch (error) {
    console.error('[oneuptime] cluster template could not be restored, falling back to initdb', error)
    await resetDirectory(dataDir)
    return false
  }
}

/**
 * Applies every migration that is not recorded in `Migration` yet, in file
 * order. Idempotent, so the template may already carry some or all of them.
 */
export async function applyMigrations(database: Database): Promise<void> {
  await database.exec(`
    create table if not exists "Migration" (
      "_id" uuid primary key default gen_random_uuid(),
      "name" text not null unique,
      "appliedAt" timestamptz not null default now()
    );
  `)

  const applied = new Set(
    (await database.query<{ name: string }>('select "name" from "Migration"')).rows.map((row) => row.name),
  )

  const directory = backendPath(join('backend', 'db', 'migrations'))
  const files = (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()

  for (const file of files) {
    if (applied.has(file)) continue

    const sql = await readFile(join(directory, file), 'utf8')

    await database.transaction(async (transaction) => {
      await transaction.exec(sql)
      await transaction.query('insert into "Migration" ("name") values ($1)', [file])
    })
  }
}

export async function appliedMigrations(database: Database): Promise<string[]> {
  const result = await database.query<{ name: string }>(
    'select "name" from "Migration" order by "name"',
  )
  return result.rows.map((row) => row.name)
}
