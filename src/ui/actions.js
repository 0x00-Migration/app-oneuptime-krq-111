import { actions } from 'acde:actions'

async function request(path, options = {}) {
  const init = { method: options.method || 'GET', credentials: 'same-origin', headers: {} }

  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }

  const response = await fetch(path, init)
  const text = await response.text()
  const payload = text ? JSON.parse(text) : null

  if (!response.ok) {
    throw new Error(payload?.error?.message || `HTTP ${response.status}`)
  }

  return payload
}

function failure(error, code = 'request_failed') {
  return { error: { code, message: error instanceof Error ? error.message : String(error) } }
}

function summarize(monitor) {
  return {
    id: monitor.id,
    name: monitor.name,
    url: monitor.url,
    status: monitor.currentStatus,
    consecutiveFailures: monitor.consecutiveFailures,
    lastResponseTimeMs: monitor.lastResponseTimeMs,
    lastCheckedAt: monitor.lastCheckedAt,
  }
}

/**
 * Actions an agent (Dopame's steward or a test) can call. Each one goes through
 * the same HTTP API the UI uses, so permissions, validation and persistence are
 * identical.
 */
export function register() {
  actions.handle('list_monitors', async () => {
    try {
      const { monitors } = await request('/api/monitors')
      return { ok: true, output: { monitors: monitors.map(summarize) } }
    } catch (error) {
      return failure(error, 'not_available')
    }
  })

  actions.handle('create_monitor', async (args) => {
    try {
      const { monitor } = await request('/api/monitors', {
        method: 'POST',
        body: {
          name: args.name,
          url: args.url,
          intervalSeconds: args.intervalSeconds,
          failureThreshold: args.failureThreshold,
          expectedStatusCode: args.expectedStatusCode,
          maxResponseTimeMs: args.maxResponseTimeMs,
        },
      })

      return { ok: true, output: { monitor: summarize(monitor) } }
    } catch (error) {
      return failure(error, 'create_failed')
    }
  })

  actions.handle('check_monitor', async (args) => {
    try {
      const result = await request(`/api/monitors/${args.monitorId}/check`, { method: 'POST' })
      return {
        ok: true,
        output: {
          monitor: summarize(result.monitor),
          ok: result.outcome.ok,
          responseCode: result.outcome.responseCode,
          responseTimeMs: result.outcome.responseTimeMs,
          errorMessage: result.outcome.errorMessage,
        },
      }
    } catch (error) {
      return failure(error, 'check_failed')
    }
  })

  actions.handle('list_incidents', async () => {
    try {
      const { incidents } = await request('/api/incidents')
      return {
        ok: true,
        output: {
          incidents: incidents.map((incident) => ({
            id: incident.id,
            title: incident.title,
            state: incident.currentState,
            severity: incident.severity,
            monitorId: incident.monitorId,
            createdAt: incident.createdAt,
            resolvedAt: incident.resolvedAt,
          })),
        },
      }
    } catch (error) {
      return failure(error, 'not_available')
    }
  })

  actions.handle('get_status_page', async (args) => {
    try {
      const page = await request(`/api/public/status/${encodeURIComponent(args.slug)}`)
      return {
        ok: true,
        output: {
          name: page.name,
          url: `/status/${args.slug}`,
          monitors: page.monitors.map(summarize),
        },
      }
    } catch (error) {
      return failure(error, 'not_found')
    }
  })

  // Covers the fourth core flow end to end: build a status page and attach
  // monitors to it, then report the public URL it can be opened at.
  actions.handle('create_status_page', async (args) => {
    try {
      const created = await request('/api/status-pages', {
        method: 'POST',
        body: { name: args.name, slug: args.slug },
      })

      const page = created.statusPage

      if (Array.isArray(args.monitorIds) && args.monitorIds.length > 0) {
        const updated = await request(`/api/status-pages/${page.id}/monitors`, {
          method: 'PUT',
          body: { monitorIds: args.monitorIds },
        })

        page.monitors = updated.statusPage?.monitors ?? page.monitors
      }

      return {
        ok: true,
        output: {
          statusPage: {
            id: page.id,
            name: page.name,
            slug: page.slug,
            url: `/status/${page.slug}`,
            monitors: (page.monitors ?? []).map((monitor) => ({
              id: monitor.id,
              displayName: monitor.displayName,
            })),
          },
        },
      }
    } catch (error) {
      return failure(error, 'create_failed')
    }
  })

  // Reads the columnar event store: uptime percentages and response time
  // aggregates per hour, which the PostgreSQL status rows cannot answer.
  actions.handle('get_monitor_trend', async (args) => {
    try {
      const hours = Number.isInteger(args.hours) ? args.hours : 24
      const trend = await request(`/api/monitors/${args.monitorId}/trend?hours=${hours}&bucketHours=1`)

      return {
        ok: true,
        output: {
          monitorId: trend.monitorId,
          hours: trend.hours,
          checks: trend.summary.count,
          successRate: trend.summary.successRate,
          avgResponseTimeMs: trend.summary.avgResponseTimeMs,
          p95ResponseTimeMs: trend.summary.p95ResponseTimeMs,
          buckets: trend.buckets.map((bucket) => ({
            start: new Date(bucket.start).toISOString(),
            checks: bucket.count,
            successRate: bucket.successRate,
            avgResponseTimeMs: bucket.avgResponseTimeMs,
          })),
        },
      }
    } catch (error) {
      return failure(error, 'not_available')
    }
  })
}
