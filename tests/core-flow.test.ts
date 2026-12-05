import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApi } from '../src/backend/api'
import { CompatibleCache } from '../src/backend/cache'
import { openDatabase, type Database } from '../src/backend/db'
import { EventStore } from '../src/backend/events'
import { resetMockState } from '../src/backend/mock'
import { ProbeRunner } from '../src/backend/probe'
import { ensureRuntime } from '../src/backend/runtime'

let target: Server
let origin = ''
let healthy = true

beforeAll(async () => {
  target = createServer((request, response) => {
    if (request.url === '/ok') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('ok')
      return
    }

    if (request.url === '/flaky') {
      response.writeHead(healthy ? 200 : 503, { 'content-type': 'text/plain' })
      response.end(healthy ? 'ok' : 'down')
      return
    }

    response.writeHead(404, { 'content-type': 'text/plain' })
    response.end('missing')
  })

  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(target.address() as AddressInfo).port}`
})

afterAll(() => {
  target.close()
})

interface Harness {
  database: Database
  route: (request: Request) => Promise<Response>
  cookie: string
  dataRoot: string
}

async function harness(): Promise<Harness> {
  const dataRoot = await mkdtemp(join(tmpdir(), 'oneuptime-flow-'))
  await ensureRuntime(dataRoot)

  const { database } = await openDatabase(dataRoot)
  const events = new EventStore(dataRoot)
  await events.init()

  const route = createApi({
    database,
    cache: new CompatibleCache(),
    probe: new ProbeRunner(database, { events, intervalMs: 60000 }),
    events,
    dataRoot,
    upstream: { version: '18.3.0', commit: 'cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c', license: 'Apache-2.0' },
  })

  return { database, route, cookie: '', dataRoot }
}

async function call(
  context: Harness,
  path: string,
  options: { method?: string; body?: unknown; cookie?: string | null } = {},
): Promise<{ status: number; body: any; headers: Headers }> {
  const headers: Record<string, string> = {}
  const cookie = options.cookie === undefined ? context.cookie : options.cookie

  if (cookie) headers.cookie = cookie
  if (options.body !== undefined) headers['content-type'] = 'application/json'

  const response = await context.route(
    new Request(`http://localhost${path}`, {
      method: options.method ?? 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
  )

  const text = await response.text()
  const isJson = (response.headers.get('content-type') ?? '').includes('application/json')

  return {
    status: response.status,
    body: isJson && text ? JSON.parse(text) : text,
    headers: response.headers,
  }
}

function sessionCookie(headers: Headers): string {
  const raw = headers.get('set-cookie') ?? ''
  const match = /ou_session=([^;]+)/.exec(raw)
  if (!match) throw new Error(`no session cookie in: ${raw}`)
  return `ou_session=${match[1]}`
}

describe('OneUptime core flows on the Dopame backend', () => {
  test('registration, HTTP monitoring, automatic incidents and a status page', async () => {
    const context = await harness()

    // 1. Everything except health and public pages needs a session.
    const anonymous = await call(context, '/api/monitors', { cookie: null })
    expect(anonymous.status).toBe(401)

    // 2. Registration creates the account, its project and a session.
    const registered = await call(context, '/api/auth/register', {
      method: 'POST',
      cookie: null,
      body: { email: 'ops@example.com', name: 'Ops', password: 'a-long-enough-password' },
    })

    expect(registered.status).toBe(201)
    context.cookie = sessionCookie(registered.headers)

    const bootstrap = await call(context, '/api/bootstrap')
    expect(bootstrap.status).toBe(200)
    expect(bootstrap.body.user.email).toBe('ops@example.com')
    expect(bootstrap.body.monitors).toEqual([])

    // 3. A monitor for a healthy endpoint goes online on the first check.
    const created = await call(context, '/api/monitors', {
      method: 'POST',
      body: { name: 'Healthy API', url: `${origin}/ok`, intervalSeconds: 30 },
    })

    expect(created.status).toBe(201)
    expect(created.body.monitor.currentStatus).toBe('pending')

    const healthyId = created.body.monitor.id as string
    const firstCheck = await call(context, `/api/monitors/${healthyId}/check`, { method: 'POST' })

    expect(firstCheck.status).toBe(200)
    expect(firstCheck.body.outcome.ok).toBe(true)
    expect(firstCheck.body.outcome.responseCode).toBe(200)
    expect(firstCheck.body.monitor.currentStatus).toBe('online')

    const detail = await call(context, `/api/monitors/${healthyId}`)
    expect(detail.body.statuses).toHaveLength(1)
    expect(detail.body.statuses[0].status).toBe('online')

    // 4. A monitor for a failing endpoint becomes an incident after the threshold.
    const flaky = await call(context, '/api/monitors', {
      method: 'POST',
      body: { name: 'Flaky endpoint', url: `${origin}/flaky`, failureThreshold: 2, intervalSeconds: 30 },
    })

    expect(flaky.status).toBe(201)
    const flakyId = flaky.body.monitor.id as string

    healthy = false

    const belowThreshold = await call(context, `/api/monitors/${flakyId}/check`, { method: 'POST' })
    expect(belowThreshold.body.outcome.ok).toBe(false)
    expect(belowThreshold.body.incident).toBeNull()
    expect(belowThreshold.body.monitor.consecutiveFailures).toBe(1)

    const atThreshold = await call(context, `/api/monitors/${flakyId}/check`, { method: 'POST' })
    expect(atThreshold.body.incident).not.toBeNull()
    expect(atThreshold.body.incident.title).toContain('Flaky endpoint')
    expect(atThreshold.body.incident.currentState).toBe('Created')
    expect(atThreshold.body.monitor.currentStatus).toBe('offline')

    const incidents = await call(context, '/api/incidents')
    expect(incidents.body.incidents).toHaveLength(1)

    // 5. Recovery resolves the incident automatically.
    healthy = true

    const recovered = await call(context, `/api/monitors/${flakyId}/check`, { method: 'POST' })
    expect(recovered.body.resolvedIncident).not.toBeNull()
    expect(recovered.body.resolvedIncident.currentState).toBe('Resolved')
    expect(recovered.body.monitor.currentStatus).toBe('online')

    const afterRecovery = await call(context, '/api/incidents')
    expect(afterRecovery.body.incidents[0].currentState).toBe('Resolved')

    // 6. A status page shows the monitors it contains, on a public route.
    const page = await call(context, '/api/status-pages', { method: 'POST', body: { name: 'Public Status' } })
    expect(page.status).toBe(201)
    expect(page.body.statusPage.slug).toBe('public-status')

    const pageId = page.body.statusPage.id as string
    const attached = await call(context, `/api/status-pages/${pageId}/monitors`, {
      method: 'PUT',
      body: { monitorIds: [healthyId, flakyId] },
    })

    expect(attached.status).toBe(200)
    expect(attached.body.statusPage.monitors).toHaveLength(2)

    const publicJson = await call(context, '/api/public/status/public-status', { cookie: null })
    expect(publicJson.status).toBe(200)
    expect(publicJson.body.monitors).toHaveLength(2)
    expect(publicJson.body.monitors.map((monitor: { name: string }) => monitor.name)).toContain('Healthy API')

    const publicHtml = await call(context, '/status/public-status', { cookie: null })
    expect(publicHtml.status).toBe(200)
    expect(publicHtml.body).toContain('All systems operational')
    expect(publicHtml.body).toContain('Healthy API')

    // 7. Restart: a new process opens the same cluster and still has everything.
    await context.database.close()

    const { database: reopened } = await openDatabase(context.dataRoot)
    const reopenedEvents = new EventStore(context.dataRoot)
    await reopenedEvents.init()

    const restarted = createApi({
      database: reopened,
      cache: new CompatibleCache(),
      probe: new ProbeRunner(reopened, { events: reopenedEvents, intervalMs: 60000 }),
      events: reopenedEvents,
      dataRoot: context.dataRoot,
      upstream: { version: '18.3.0', commit: 'cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c', license: 'Apache-2.0' },
    })

    const afterRestart = await restarted(
      new Request('http://localhost/api/bootstrap', { headers: { cookie: context.cookie } }),
    )
    const payload = (await afterRestart.json()) as any

    expect(afterRestart.status).toBe(200)
    expect(payload.monitors).toHaveLength(2)
    expect(payload.incidents).toHaveLength(1)
    expect(payload.statusPages).toHaveLength(1)

    const status = await reopened.query<{ n: number }>('select count(*)::int as n from "MonitorStatus"')
    expect(status.rows[0]?.n).toBe(4)

    await reopened.close()
  }, 120000)

  test('settings persist across a restart and drive new monitor defaults', async () => {
    const context = await harness()

    const registered = await call(context, '/api/auth/register', {
      method: 'POST',
      cookie: null,
      body: { email: 'settings@example.com', name: 'Settings', password: 'a-long-enough-password' },
    })

    context.cookie = sessionCookie(registered.headers)

    const initial = await call(context, '/api/settings')
    expect(initial.status).toBe(200)
    expect(initial.body.settings).toEqual({
      timeZone: 'Asia/Shanghai',
      defaultIntervalSeconds: 60,
      defaultFailureThreshold: 3,
      statusPageShowTrend: true,
    })

    const patched = await call(context, '/api/settings', {
      method: 'PATCH',
      body: {
        timeZone: 'Asia/Tokyo',
        defaultIntervalSeconds: 45,
        defaultFailureThreshold: 2,
        statusPageShowTrend: false,
      },
    })

    expect(patched.status).toBe(200)
    expect(patched.body.settings.timeZone).toBe('Asia/Tokyo')
    expect(patched.body.settings.defaultFailureThreshold).toBe(2)

    // A monitor created without explicit values takes the new defaults.
    const created = await call(context, '/api/monitors', {
      method: 'POST',
      body: { name: 'Defaults', url: `${origin}/ok` },
    })

    expect(created.status).toBe(201)
    expect(created.body.monitor.intervalSeconds).toBe(45)
    expect(created.body.monitor.failureThreshold).toBe(2)

    const bogus = await call(context, '/api/settings', {
      method: 'PATCH',
      body: { timeZone: 'Mars/Olympus' },
    })

    expect(bogus.status).toBe(400)
    expect(bogus.body.error.code).toBe('invalid_time_zone')

    // Close the database, reopen the same data directory: the settings are
    // still there, which is what "改一项设置，退出再打开" checks.
    await context.database.close()

    const { database: reopenedDatabase } = await openDatabase(context.dataRoot)
    const reopenedEvents = new EventStore(context.dataRoot)
    await reopenedEvents.init()

    const reopened = createApi({
      database: reopenedDatabase,
      cache: new CompatibleCache(),
      probe: new ProbeRunner(reopenedDatabase, { events: reopenedEvents, intervalMs: 60000 }),
      events: reopenedEvents,
      dataRoot: context.dataRoot,
      upstream: { version: '18.3.0', commit: 'cad2239d37b25a7ecb9ccdcf6f5dbf744ba58e6c', license: 'Apache-2.0' },
    })

    const afterRestart = await reopened(new Request('http://localhost/api/settings', { headers: { cookie: context.cookie } }))
    const body = (await afterRestart.json()) as { settings: Record<string, unknown> }

    expect(afterRestart.status).toBe(200)
    expect(body.settings).toEqual({
      timeZone: 'Asia/Tokyo',
      defaultIntervalSeconds: 45,
      defaultFailureThreshold: 2,
      statusPageShowTrend: false,
    })

    await reopenedDatabase.close()
  }, 120000)

  test('built-in test endpoints: in-process monitoring and a failure drill', async () => {
    resetMockState()
    const context = await harness()

    const registered = await call(context, '/api/auth/register', {
      method: 'POST',
      cookie: null,
      body: { email: 'drill@example.com', name: 'Drill', password: 'a-long-enough-password' },
    })

    context.cookie = sessionCookie(registered.headers)

    // The endpoints are public and answer plain GETs, no session attached.
    const publicOk = await call(context, '/mock/ok', { cookie: null })
    expect(publicOk.status).toBe(200)

    const publicSlow = await call(context, '/mock/slow?delayMs=250', { cookie: null })
    expect(publicSlow.status).toBe(200)

    const unknown = await call(context, '/mock/nope', { cookie: null })
    expect(unknown.status).toBe(404)

    const status = await call(context, '/api/mock/status')
    expect(status.status).toBe(200)
    expect(status.body.endpoints.ok.url).toContain('/mock/ok')
    expect(status.body.endpoints.unstable.failing).toBe(false)

    // A monitor aimed at the app's own test endpoint is answered in-process:
    // nothing listens on TCP 3000 inside this test, so a passing check proves
    // the check never left the process.
    const created = await call(context, '/api/monitors', {
      method: 'POST',
      body: {
        name: 'Drill monitor',
        url: 'http://localhost:3000/mock/unstable',
        failureThreshold: 1,
        intervalSeconds: 30,
      },
    })

    expect(created.status).toBe(201)
    const monitorId = created.body.monitor.id as string

    const healthyCheck = await call(context, `/api/monitors/${monitorId}/check`, { method: 'POST' })
    expect(healthyCheck.body.outcome.ok).toBe(true)
    expect(healthyCheck.body.monitor.currentStatus).toBe('online')

    // Start the drill: the endpoint answers 503, the check fails, and with a
    // threshold of one failure an incident is created automatically.
    const drillOn = await call(context, '/api/mock/unstable', { method: 'POST', body: { failing: true } })
    expect(drillOn.body.unstable.failing).toBe(true)

    const failingCheck = await call(context, `/api/monitors/${monitorId}/check`, { method: 'POST' })
    expect(failingCheck.body.outcome.ok).toBe(false)
    expect(failingCheck.body.outcome.responseCode).toBe(503)
    expect(failingCheck.body.incident.currentState).toBe('Created')

    const incidents = await call(context, '/api/incidents')
    expect(incidents.body.incidents).toHaveLength(1)

    // End the drill: the monitor recovers and the incident resolves itself.
    await call(context, '/api/mock/unstable', { method: 'POST', body: { failing: false } })

    const recoveredCheck = await call(context, `/api/monitors/${monitorId}/check`, { method: 'POST' })
    expect(recoveredCheck.body.outcome.ok).toBe(true)
    expect(recoveredCheck.body.resolvedIncident.currentState).toBe('Resolved')

    // The switch needs a session; an anonymous caller cannot flip it.
    const anonymous = await call(context, '/api/mock/unstable', {
      method: 'POST',
      cookie: null,
      body: { failing: true },
    })
    expect(anonymous.status).toBe(401)

    // A response-time ceiling turns a slow-but-200 answer into a failed
    // check, which upstream never does: it only reports the latency.
    const slow = await call(context, '/api/monitors', {
      method: 'POST',
      body: {
        name: 'Slow monitor',
        url: 'http://localhost:3000/mock/slow?delayMs=250',
        failureThreshold: 1,
        intervalSeconds: 30,
        maxResponseTimeMs: 100,
      },
    })

    expect(slow.status).toBe(201)
    expect(slow.body.monitor.maxResponseTimeMs).toBe(100)

    const slowCheck = await call(context, `/api/monitors/${slow.body.monitor.id}/check`, { method: 'POST' })
    expect(slowCheck.body.outcome.ok).toBe(false)
    expect(slowCheck.body.outcome.responseCode).toBe(200)
    expect(slowCheck.body.outcome.errorMessage).toContain('Slower than 100 ms')
    expect(slowCheck.body.incident.currentState).toBe('Created')

    // Clearing the ceiling makes the same slow endpoint pass again.
    const patched = await call(context, `/api/monitors/${slow.body.monitor.id}`, {
      method: 'PATCH',
      body: { maxResponseTimeMs: null },
    })
    expect(patched.body.monitor.maxResponseTimeMs).toBeNull()

    const slowCheckAfter = await call(context, `/api/monitors/${slow.body.monitor.id}/check`, { method: 'POST' })
    expect(slowCheckAfter.body.outcome.ok).toBe(true)

    resetMockState()
    await context.database.close()
  }, 120000)

  test('rejects invalid input instead of storing it', async () => {
    const context = await harness()

    const registered = await call(context, '/api/auth/register', {
      method: 'POST',
      cookie: null,
      body: { email: 'ops@example.com', name: 'Ops', password: 'a-long-enough-password' },
    })

    context.cookie = sessionCookie(registered.headers)

    const badUrl = await call(context, '/api/monitors', {
      method: 'POST',
      body: { name: 'Bad', url: 'ftp://example.com' },
    })

    expect(badUrl.status).toBe(400)
    expect(badUrl.body.error.code).toBe('validation_error')

    const badCeiling = await call(context, '/api/monitors', {
      method: 'POST',
      body: { name: 'Bad ceiling', url: `${origin}/ok`, maxResponseTimeMs: 99999 },
    })

    expect(badCeiling.status).toBe(400)
    expect(badCeiling.body.error.code).toBe('validation_error')

    const shortPassword = await call(context, '/api/auth/register', {
      method: 'POST',
      cookie: null,
      body: { email: 'other@example.com', name: 'Other', password: 'short' },
    })

    expect(shortPassword.status).toBe(400)

    const duplicate = await call(context, '/api/auth/register', {
      method: 'POST',
      cookie: null,
      body: { email: 'ops@example.com', name: 'Ops', password: 'a-long-enough-password' },
    })

    expect(duplicate.status).toBe(409)

    const wrongPassword = await call(context, '/api/auth/login', {
      method: 'POST',
      cookie: null,
      body: { email: 'ops@example.com', password: 'not-the-password' },
    })

    expect(wrongPassword.status).toBe(401)

    await context.database.close()
  }, 120000)
})
