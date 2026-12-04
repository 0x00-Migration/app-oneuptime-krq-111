import { describe, expect, test } from 'bun:test'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureRuntime, UPSTREAM_COMMIT, UPSTREAM_VERSION } from '../src/backend/runtime'

describe('app runtime', () => {
  test('creates the data directories and a stable encryption secret', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oneuptime-runtime-'))

    const first = await ensureRuntime(root)
    expect(first.upstream.version).toBe(UPSTREAM_VERSION)
    expect(first.upstream.commit).toBe(UPSTREAM_COMMIT)
    expect(first.encryptionSecret).toMatch(/^[a-f0-9]{64}$/)

    const stored = (await readFile(join(root, 'services', 'encryption-secret'), 'utf8')).trim()
    expect(stored).toBe(first.encryptionSecret)

    const second = await ensureRuntime(root)
    expect(second.encryptionSecret).toBe(first.encryptionSecret)
  })

  test('refuses a corrupted secret instead of silently replacing it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'oneuptime-runtime-'))
    await ensureRuntime(root)
    await writeFile(join(root, 'services', 'encryption-secret'), 'not-a-secret\n')

    expect(ensureRuntime(root)).rejects.toThrow(/encryption secret is invalid/)
  })
})
