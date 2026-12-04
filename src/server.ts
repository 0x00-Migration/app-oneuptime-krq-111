import { createApi } from './backend/api'
import { CompatibleCache } from './backend/cache'
import { openDatabase } from './backend/db'
import { EventStore } from './backend/events'
import { ProbeRunner } from './backend/probe'
import { ensureRuntime } from './backend/runtime'

/**
 * Boot order matters: the data directory and secret first, then PostgreSQL
 * (migrations run inside `openDatabase`), then the columnar event store, then
 * the probe loop, then HTTP. The promise is created once, so concurrent
 * requests share one boot.
 */
const ready = (async () => {
  const runtime = await ensureRuntime()
  const { database, boot, timings } = await openDatabase(runtime.dataRoot)
  const events = new EventStore(runtime.dataRoot)
  await events.init()

  const cache = new CompatibleCache()
  const probe = new ProbeRunner(database, { events })

  probe.start()

  const route = createApi({
    database,
    cache,
    probe,
    events,
    dataRoot: runtime.dataRoot,
    upstream: runtime.upstream,
    boot: { mode: boot, timings },
  })

  const shutdown = async (): Promise<void> => {
    probe.stop()
    await database.close().catch(() => {})
    process.exit(0)
  }

  process.once('SIGTERM', () => void shutdown())
  process.once('SIGINT', () => void shutdown())

  console.log(`[oneuptime] backend ready, data at ${runtime.dataRoot}`)

  return { route, runtime, database, probe, cache }
})()

ready.catch((error) => {
  console.error('[oneuptime] backend failed to start', error)
})

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      const { route } = await ready
      return await route(request)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return Response.json({ error: { code: 'not_ready', message } }, { status: 503 })
    }
  },
}
