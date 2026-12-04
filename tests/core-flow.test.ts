import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApi } from '../src/backend/api'
import { CompatibleCache } from '../src/backend/cache'
import { openDatabase, type Database } from '../src/backend/db'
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

  const database = await openDatabase(dataRoot)
  const route = createApi({
    database,
    cache: new CompatibleCache(),
    probe: new ProbeRunner(database, { intervalMs: 60000 }),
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

    const reopened = await openDatabase(context.dataRoot)
    const restarted = createApi({
      database: reopened,
      cache: new CompatibleCache(),
      probe: new ProbeRunner(reopened, { intervalMs: 60000 }),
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
