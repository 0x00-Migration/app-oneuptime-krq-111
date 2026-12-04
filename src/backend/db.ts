import { PGlite } from '@electric-sql/pglite'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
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

/**
 * PostgreSQL runs in the backend process: PGlite is the PostgreSQL 19 engine
 * compiled to WebAssembly, and it keeps its cluster in
 * `ACDE_APP_DATA/pgdata`, so the data survives app restarts without a
 * separately installed server.
 */
export async function openDatabase(dataRoot: string): Promise<Database> {
  const dataDir = join(dataRoot, 'pgdata')
  await mkdir(dataDir, { recursive: true })

  const vendor = backendPath(join('backend', 'vendor', 'pglite'))
  const [postgres, initdb, filesystem] = await Promise.all([
    readFile(join(vendor, 'pglite.wasm')),
    readFile(join(vendor, 'initdb.wasm')),
    readFile(join(vendor, 'pglite.data')),
  ])

  const database = await PGlite.create({
    dataDir,
    pgliteWasmModule: await WebAssembly.compile(postgres),
    initdbWasmModule: await WebAssembly.compile(initdb),
    fsBundle: new Blob([filesystem]),
  })

  await migrate(database)
  return database
}

async function migrate(database: Database): Promise<void> {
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
