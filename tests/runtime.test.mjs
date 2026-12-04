import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { ensureRuntime, migrationStatus } from '../src/backend/runtime.mjs'

async function withRuntimeRoot(run) {
  const root = await mkdtemp(path.join(tmpdir(), 'oneuptime-dopame-'))
  try {
    await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('runtime initialization persists directories and encryption secret', async () => {
  await withRuntimeRoot(async (root) => {
    const first = await ensureRuntime(root)
    const second = await ensureRuntime(root)

    assert.equal(first.encryptionSecret, second.encryptionSecret)
    assert.match(first.encryptionSecret, /^[a-f0-9]{64}$/)
    assert.equal((await stat(first.paths.services)).isDirectory(), true)
    assert.equal((await stat(first.paths.logs)).isDirectory(), true)

    const secret = await readFile(path.join(first.paths.services, 'encryption-secret'), 'utf8')
    assert.equal(secret.trim(), first.encryptionSecret)
  })
})

test('public migration status never exposes the encryption secret', async () => {
  await withRuntimeRoot(async (root) => {
    const runtime = await ensureRuntime(root)
    const status = migrationStatus(runtime)
    const serialized = JSON.stringify(status)

    assert.equal(status.stage, 'foundation')
    assert.equal(status.coreFeatures.length, 4)
    assert.equal(status.coreFeatures.every((feature) => feature.ready === false), true)
    assert.equal(serialized.includes(runtime.encryptionSecret), false)
    assert.equal(serialized.includes(root), false)
  })
})
