import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appliedMigrations, openDatabase } from '../src/backend/db'

/**
 * First boot must not fall back to a cold initdb: the bundled cluster template
 * is what keeps the first screen fast. This test pins that behaviour plus the
 * restart path, without asserting on wall-clock times (CI machines vary).
 */
describe('database boot', () => {
  test('restores the bundled cluster on a fresh data directory', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'oneuptime-boot-'))

    try {
      const { database, boot, timings } = await openDatabase(dataRoot)
      expect(boot).toBe('template')
      expect(timings.cluster).toBeGreaterThan(0)

      const migrations = await appliedMigrations(database)
      expect(migrations.length).toBeGreaterThanOrEqual(3)

      // The template carries a clean cluster, not residual state.
      const users = await database.query<{ count: string }>('select count(*)::text as count from "User"')
      expect(users.rows[0].count).toBe('0')

      const version = (await readFile(join(dataRoot, 'pgdata', 'PG_VERSION'), 'utf8')).trim()
      expect(version).toBe('19')

      await database.close()

      const reopened = await openDatabase(dataRoot)
      expect(reopened.boot).toBe('existing')
      await reopened.database.close()
    } finally {
      await rm(dataRoot, { recursive: true, force: true })
    }
  }, 120_000)
})

