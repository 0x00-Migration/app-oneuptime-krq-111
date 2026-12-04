import { ensureRuntime, migrationStatus } from './backend/runtime.mjs'

const runtimePromise = ensureRuntime()

function json(value: unknown, status = 200): Response {
  return Response.json(value, {
    status,
    headers: {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
    },
  })
}

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method !== 'GET') {
      return json({ error: 'method_not_allowed' }, 405)
    }

    try {
      const runtime = await runtimePromise

      if (url.pathname === '/api/health') {
        return json({
          status: 'ok',
          service: 'oneuptime-dopame-adapter',
          upstreamVersion: runtime.upstreamVersion,
          persistenceInitialized: true,
        })
      }

      if (url.pathname === '/api/migration/status') {
        return json(migrationStatus(runtime))
      }

      return json({ error: 'not_found' }, 404)
    } catch (error) {
      return json({
        error: 'runtime_initialization_failed',
        message: error instanceof Error ? error.message : String(error),
      }, 500)
    }
  },
}
