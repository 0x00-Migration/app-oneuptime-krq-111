import type { Database } from './db'
import { appliedMigrations } from './db'
import type { CompatibleCache } from './cache'
import type { EventStore } from './events'
import { handleMockRequest, isUnstableFailing, mockEndpointUrls, setUnstableFailing } from './mock'
import { checkMonitorById, type ProbeRunner } from './probe'
import {
  countRows,
  createMonitor,
  createProject,
  createSession,
  createStatusPage,
  createUser,
  DEFAULT_SETTINGS,
  deleteMonitor,
  deleteSession,
  deleteStatusPage,
  findUserByEmail,
  findUserBySession,
  firstProjectOf,
  getMonitor,
  getSettings,
  isTimeZone,
  listIncidents,
  listMonitors,
  listStatusPages,
  publicStatusPage,
  purgeExpiredSessions,
  recentStatuses,
  SETTINGS_KEYS,
  setIncidentState,
  setStatusPageMonitors,
  touchLastLogin,
  updateMonitor,
  updateSettings,
  type MonitorRecord,
  type ProjectRecord,
  type SettingsRecord,
  type UserRecord,
} from './repository'
import { hashPassword, hashToken, newSessionToken, parseCookies, serializeCookie, expiredCookie, verifyPassword } from './security'

const SESSION_COOKIE = 'ou_session'
const SESSION_SECONDS = 7 * 24 * 60 * 60
const MAX_BODY_BYTES = 64 * 1024
const MAX_MONITORS_PER_PROJECT = 50
const MAX_STATUS_PAGES_PER_PROJECT = 10

export interface ApiContext {
  database: Database
  cache: CompatibleCache
  probe: ProbeRunner
  events: EventStore
  dataRoot: string
  upstream: { version: string; commit: string; license: string }
  boot?: { mode: string; timings: Record<string, number> }
}

class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  })
}

function badRequest(message: string, code = 'invalid_request'): never {
  throw new ApiError(400, code, message)
}

function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') badRequest(`${field} is required`, 'validation_error')
  const trimmed = value.trim()
  if (trimmed.length > max) badRequest(`${field} is longer than ${max} characters`, 'validation_error')
  return trimmed
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  return requireString(value, field, max)
}

function requireInteger(value: unknown, field: string, min: number, max: number, fallback?: number): number {
  if (value === undefined || value === null) {
    if (fallback !== undefined) return fallback
    badRequest(`${field} is required`, 'validation_error')
  }

  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    badRequest(`${field} must be an integer between ${min} and ${max}`, 'validation_error')
  }

  return parsed
}

/** Query-string numbers are clamped instead of rejected: a bookmark with
 * `?hours=9999` should still show something rather than a 400. */
function boundedInteger(raw: string | null, min: number, max: number, fallback: number): number {
  if (raw === null || raw.trim() === '') return fallback

  const parsed = Number(raw)
  if (!Number.isInteger(parsed)) return fallback

  return Math.min(max, Math.max(min, parsed))
}

function normalizeUrl(value: unknown): string {
  const raw = requireString(value, 'url', 2048)

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    badRequest('url must be an absolute http or https URL', 'validation_error')
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    badRequest('url must be an absolute http or https URL', 'validation_error')
  }

  return url.toString()
}

function normalizeEmail(value: unknown): string {
  const email = requireString(value, 'email', 254).toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) badRequest('email is not valid', 'validation_error')
  return email
}

function slugify(value: string): string {
  return (
    value
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'status'
  )
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (declared > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large', 'request body is too large')

  const text = await request.text()
  if (text.length > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large', 'request body is too large')
  if (!text) return {}

  try {
    const parsed = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      badRequest('request body must be a JSON object', 'validation_error')
    }
    return parsed as Record<string, unknown>
  } catch {
    badRequest('request body is not valid JSON', 'validation_error')
  }
}

interface Session {
  user: UserRecord
  project: ProjectRecord
}

export function createApi(context: ApiContext) {
  const { database, cache, probe, events } = context

  async function currentSession(request: Request): Promise<Session | null> {
    const token = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE]
    if (!token) return null

    const user = await findUserBySession(database, hashToken(token))
    if (!user) return null

    const project = await firstProjectOf(database, user.id)
    if (!project) return null

    return { user, project }
  }

  async function requireSession(request: Request): Promise<Session> {
    const session = await currentSession(request)
    if (!session) throw new ApiError(401, 'not_authenticated', 'sign in first')
    return session
  }

  async function startSession(user: UserRecord, responseHeaders: Record<string, string>): Promise<void> {
    const token = newSessionToken()
    await createSession(database, {
      userId: user.id,
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + SESSION_SECONDS * 1000),
    })

    responseHeaders['set-cookie'] = serializeCookie(SESSION_COOKIE, token, { maxAgeSeconds: SESSION_SECONDS })
  }

  async function monitorInProject(monitorId: string, projectId: string): Promise<MonitorRecord> {
    const monitor = await getMonitor(database, monitorId)
    if (!monitor || monitor.projectId !== projectId) {
      throw new ApiError(404, 'no_monitor', 'no such monitor in this project')
    }
    return monitor
  }

  async function handle(request: Request, url: URL): Promise<Response> {
    const method = request.method
    const path = url.pathname

    if (method === 'GET' && path === '/api/health') {
      return json({ status: 'ok', service: 'oneuptime-dopame-adapter', upstreamVersion: context.upstream.version })
    }

    if (method === 'GET' && path === '/api/migration/status') {
      const [migrations, counts, eventStats] = await Promise.all([
        appliedMigrations(database),
        countRows(database),
        events.stats(),
      ])
      const engine = await database.query<{ version: string }>('select version() as version')

      return json({
        stage: 'core-flows',
        upstream: context.upstream,
        persistence: {
          dataRoot: context.dataRoot,
          migrations,
          rows: counts,
          boot: context.boot ?? null,
        },
        services: {
          postgresql: { implementation: 'PGlite (PostgreSQL 19 engine, in-process)', status: 'ready' },
          valkey: { implementation: 'RESP2-compatible in-process cache', status: 'ready', commands: cache.stats() },
          clickhouse: {
            implementation: 'columnar event store, in-process (ClickHouse-compatible SQL subset)',
            status: 'ready',
            table: 'monitor_events',
            partitions: eventStats.partitions,
            events: eventStats.events,
            bytes: eventStats.bytes,
            range: eventStats.range,
          },
          app: { implementation: 'Dopame backend (this process)', status: 'ready' },
          probe: { implementation: 'in-process HTTP probe loop', status: 'ready', ...probe.stats() },
        },
        engine: engine.rows[0]?.version ?? null,
      })
    }

    if (method === 'POST' && path === '/api/auth/register') {
      const body = await readJson(request)
      const email = normalizeEmail(body.email)
      const name = requireString(body.name, 'name', 80)
      const password = typeof body.password === 'string' ? body.password : ''

      if (password.length < 8 || password.length > 200) {
        badRequest('password must be 8 to 200 characters', 'validation_error')
      }

      const attempts = cache.increment(`register:${email}`, 600)
      if (attempts > 20) throw new ApiError(429, 'too_many_attempts', 'too many attempts, try again later')

      if (await findUserByEmail(database, email)) {
        throw new ApiError(409, 'email_in_use', 'that email is already registered')
      }

      const user = await createUser(database, { email, name, passwordHash: await hashPassword(password) })
      const project = await createProject(database, user.id, 'OneUptime Project')

      const headers: Record<string, string> = {}
      await startSession(user, headers)

      return json({ user, project }, 201, headers)
    }

    if (method === 'POST' && path === '/api/auth/login') {
      const body = await readJson(request)
      const email = normalizeEmail(body.email)
      const password = typeof body.password === 'string' ? body.password : ''

      const attempts = cache.increment(`login:${email}`, 300)
      if (attempts > 20) throw new ApiError(429, 'too_many_attempts', 'too many attempts, try again later')

      const user = await findUserByEmail(database, email)
      if (!user || !(await verifyPassword(password, user.passwordHash))) {
        throw new ApiError(401, 'invalid_credentials', 'email or password is wrong')
      }

      cache.delete(`login:${email}`)
      await touchLastLogin(database, user.id)
      await purgeExpiredSessions(database)

      const project = await firstProjectOf(database, user.id)
      if (!project) throw new ApiError(500, 'no_project', 'this account has no project')

      const headers: Record<string, string> = {}
      await startSession(user, headers)

      const { passwordHash: _ignored, ...safeUser } = user
      return json({ user: safeUser, project }, 200, headers)
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      const token = parseCookies(request.headers.get('cookie'))[SESSION_COOKIE]
      if (token) await deleteSession(database, hashToken(token))
      return json({ ok: true }, 200, { 'set-cookie': expiredCookie(SESSION_COOKIE) })
    }

    if (method === 'GET' && path === '/api/auth/me') {
      const session = await currentSession(request)
      if (!session) throw new ApiError(401, 'not_authenticated', 'sign in first')
      return json(session)
    }

    const session = await requireSession(request)

    if (method === 'GET' && path === '/api/bootstrap') {
      const [monitors, incidents, statusPages, settings] = await Promise.all([
        listMonitors(database, session.project.id),
        listIncidents(database, session.project.id),
        listStatusPages(database, session.project.id),
        getSettings(database, session.project.id),
      ])

      return json({
        user: session.user,
        project: session.project,
        monitors,
        incidents,
        statusPages,
        settings,
        probe: probe.stats(),
      })
    }

    if (path === '/api/settings' && method === 'GET') {
      return json({ settings: await getSettings(database, session.project.id) })
    }

    // The drill switch behind the built-in test endpoints. Reading and
    // flipping it needs a session, the endpoints themselves do not.
    if (path === '/api/mock/status' && method === 'GET') {
      const urls = mockEndpointUrls()
      return json({
        endpoints: {
          ok: { url: urls.ok, description: 'always 200; add ?delayMs to delay the answer' },
          unstable: {
            url: urls.unstable,
            failing: isUnstableFailing(),
            description: '200 while healthy, 503 while a failure drill is active',
          },
          slow: { url: urls.slow, description: '200 after a deliberate delay (default 6s, ?delayMs to override)' },
        },
      })
    }

    if (path === '/api/mock/unstable' && method === 'POST') {
      const body = await readJson(request)
      if (typeof body.failing !== 'boolean') badRequest('failing must be a boolean', 'validation_error')

      setUnstableFailing(body.failing)
      return json({ unstable: { url: mockEndpointUrls().unstable, failing: body.failing } })
    }

    if (path === '/api/settings' && method === 'PATCH') {
      const body = await readJson(request)
      const patch: Partial<SettingsRecord> = {}

      for (const key of SETTINGS_KEYS) {
        if (!(key in body)) continue

        if (key === 'timeZone') {
          const value = requireString(body[key], key, 64)
          if (!isTimeZone(value)) throw new ApiError(400, 'invalid_time_zone', `unknown time zone: ${value}`)
          patch.timeZone = value
        } else if (key === 'defaultIntervalSeconds') {
          patch.defaultIntervalSeconds = requireInteger(body[key], key, 15, 86400)
        } else if (key === 'defaultFailureThreshold') {
          patch.defaultFailureThreshold = requireInteger(body[key], key, 1, 20)
        } else if (key === 'statusPageShowTrend') {
          if (typeof body[key] !== 'boolean') throw new ApiError(400, 'invalid_setting', `${key} must be a boolean`)
          patch.statusPageShowTrend = body[key]
        }
      }

      if (Object.keys(patch).length === 0) throw new ApiError(400, 'nothing_to_update', 'no known setting in the body')

      return json({ settings: await updateSettings(database, session.project.id, patch) })
    }

    if (path === '/api/monitors' && method === 'GET') {
      return json({ monitors: await listMonitors(database, session.project.id) })
    }

    if (path === '/api/monitors' && method === 'POST') {
      const body = await readJson(request)
      const [existing, settings] = await Promise.all([
        listMonitors(database, session.project.id),
        getSettings(database, session.project.id),
      ])
      if (existing.length >= MAX_MONITORS_PER_PROJECT) {
        throw new ApiError(409, 'too_many_monitors', `a project can hold ${MAX_MONITORS_PER_PROJECT} monitors`)
      }

      const monitor = await createMonitor(database, {
        projectId: session.project.id,
        name: requireString(body.name, 'name', 100),
        description: optionalString(body.description, 'description', 1000) ?? '',
        url: normalizeUrl(body.url),
        method: optionalString(body.method, 'method', 6)?.toUpperCase() ?? 'GET',
        timeoutMs: requireInteger(body.timeoutMs, 'timeoutMs', 1000, 60000, 10000),
        intervalSeconds: requireInteger(
          body.intervalSeconds,
          'intervalSeconds',
          15,
          86400,
          settings.defaultIntervalSeconds,
        ),
        failureThreshold: requireInteger(
          body.failureThreshold,
          'failureThreshold',
          1,
          20,
          settings.defaultFailureThreshold,
        ),
        expectedStatusCode: requireInteger(body.expectedStatusCode, 'expectedStatusCode', 0, 599, 200),
        maxResponseTimeMs:
          body.maxResponseTimeMs === undefined || body.maxResponseTimeMs === null
            ? null
            : requireInteger(body.maxResponseTimeMs, 'maxResponseTimeMs', 1, 60000),
      })

      // The probe loop picks the monitor up on its next tick; the page shows
      // "pending" until the first real result arrives.
      return json({ monitor }, 201)
    }

    const monitorMatch = /^\/api\/monitors\/([0-9a-fA-F-]{36})(\/check|\/statuses|\/history|\/trend)?$/.exec(path)

    if (monitorMatch) {
      const monitor = await monitorInProject(monitorMatch[1] as string, session.project.id)
      const suffix = monitorMatch[2]

      if (!suffix && method === 'GET') {
        return json({ monitor, statuses: await recentStatuses(database, monitor.id, 20) })
      }

      if (!suffix && method === 'PATCH') {
        const body = await readJson(request)
        const patch: Record<string, unknown> = {}

        if ('name' in body) patch.name = requireString(body.name, 'name', 100)
        if ('description' in body) patch.description = optionalString(body.description, 'description', 1000) ?? ''
        if ('url' in body) patch.url = normalizeUrl(body.url)
        if ('method' in body) patch.method = requireString(body.method, 'method', 6).toUpperCase()
        if ('timeoutMs' in body) patch.timeoutMs = requireInteger(body.timeoutMs, 'timeoutMs', 1000, 60000)
        if ('intervalSeconds' in body) {
          patch.intervalSeconds = requireInteger(body.intervalSeconds, 'intervalSeconds', 15, 86400)
        }
        if ('failureThreshold' in body) {
          patch.failureThreshold = requireInteger(body.failureThreshold, 'failureThreshold', 1, 20)
        }
        if ('expectedStatusCode' in body) {
          patch.expectedStatusCode = requireInteger(body.expectedStatusCode, 'expectedStatusCode', 0, 599)
        }
        if ('maxResponseTimeMs' in body) {
          // null clears the ceiling; sending the field empty means "no limit".
          patch.maxResponseTimeMs =
            body.maxResponseTimeMs === null
              ? null
              : requireInteger(body.maxResponseTimeMs, 'maxResponseTimeMs', 1, 60000)
        }
        if ('isActive' in body) patch.isActive = Boolean(body.isActive)

        const updated = await updateMonitor(database, monitor.id, patch)
        return json({ monitor: updated })
      }

      if (!suffix && method === 'DELETE') {
        await deleteMonitor(database, monitor.id)
        return json({ ok: true })
      }

      if (suffix === '/statuses' && method === 'GET') {
        return json({ statuses: await recentStatuses(database, monitor.id, 50) })
      }

      if (suffix === '/history' && method === 'GET') {
        const hours = boundedInteger(url.searchParams.get('hours'), 1, 24 * 30, 24)
        const limit = boundedInteger(url.searchParams.get('limit'), 1, 1000, 100)

        const history = await events.query({
          monitorIds: [monitor.id],
          from: Date.now() - hours * 3_600_000,
          limit,
          order: 'desc',
        })

        return json({ monitorId: monitor.id, hours, events: history })
      }

      if (suffix === '/trend' && method === 'GET') {
        const hours = boundedInteger(url.searchParams.get('hours'), 1, 24 * 30, 24)
        const bucketHours = boundedInteger(url.searchParams.get('bucketHours'), 1, hours, 1)
        const from = Date.now() - hours * 3_600_000

        const [summary, buckets] = await Promise.all([
          events.summary({ monitorIds: [monitor.id], from }),
          events.buckets({ monitorIds: [monitor.id], from, bucketMs: bucketHours * 3_600_000 }),
        ])

        return json({ monitorId: monitor.id, hours, bucketHours, summary, buckets })
      }

      if (suffix === '/check' && method === 'POST') {
        const result = await checkMonitorById(database, monitor, events)
        return json({
          monitor: await getMonitor(database, monitor.id),
          outcome: result.outcome,
          incident: result.incident,
          resolvedIncident: result.resolvedIncident,
        })
      }
    }

    // The ClickHouse-compatible query entry point. It accepts the same
    // statement text a client would send to ClickHouse's HTTP interface and
    // answers with its `FORMAT JSON` shape.
    if (path === '/api/clickhouse' && method === 'POST') {
      const body = await readJson(request)
      const statement = typeof body.query === 'string' ? body.query : ''

      if (statement.trim() === '') badRequest('query is required', 'validation_error')

      try {
        return json(await events.sql(statement))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return json({ error: { code: 'bad_query', message } }, 400)
      }
    }

    if (path === '/api/incidents' && method === 'GET') {
      return json({ incidents: await listIncidents(database, session.project.id) })
    }

    const incidentMatch = /^\/api\/incidents\/([0-9a-fA-F-]{36})\/(acknowledge|resolve)$/.exec(path)
    if (incidentMatch && method === 'POST') {
      const state = incidentMatch[2] === 'acknowledge' ? 'Acknowledged' : 'Resolved'
      const incident = await setIncidentState(database, incidentMatch[1] as string, session.project.id, state)
      if (!incident) throw new ApiError(404, 'no_incident', 'no such incident in this project')
      return json({ incident })
    }

    if (path === '/api/status-pages' && method === 'GET') {
      return json({ statusPages: await listStatusPages(database, session.project.id) })
    }

    if (path === '/api/status-pages' && method === 'POST') {
      const body = await readJson(request)
      const pages = await listStatusPages(database, session.project.id)
      if (pages.length >= MAX_STATUS_PAGES_PER_PROJECT) {
        throw new ApiError(409, 'too_many_status_pages', `a project can hold ${MAX_STATUS_PAGES_PER_PROJECT} status pages`)
      }

      const name = requireString(body.name, 'name', 100)
      const requested = optionalString(body.slug, 'slug', 48)
      const base = requested ? slugify(requested) : slugify(name)
      let slug = base
      let suffix = 2
      const taken = new Set(pages.map((page) => page.slug))

      while (taken.has(slug)) {
        slug = `${base}-${suffix}`
        suffix += 1
      }

      const page = await createStatusPage(database, {
        projectId: session.project.id,
        name,
        slug,
        description: optionalString(body.description, 'description', 500) ?? '',
        isPublic: body.isPublic === undefined ? true : Boolean(body.isPublic),
      })

      return json({ statusPage: page }, 201)
    }

    const statusPageMatch = /^\/api\/status-pages\/([0-9a-fA-F-]{36})(\/monitors)?$/.exec(path)

    if (statusPageMatch) {
      const statusPageId = statusPageMatch[1] as string
      const suffix = statusPageMatch[2]

      if (suffix === '/monitors' && method === 'PUT') {
        const body = await readJson(request)

        if (!Array.isArray(body.monitorIds)) badRequest('monitorIds must be an array', 'validation_error')
        const monitorIds = body.monitorIds.filter((value): value is string => typeof value === 'string')

        const ok = await setStatusPageMonitors(database, statusPageId, session.project.id, monitorIds)
        if (!ok) throw new ApiError(404, 'no_status_page', 'no such status page in this project')

        const statusPages = await listStatusPages(database, session.project.id)
        return json({ statusPage: statusPages.find((page) => page.id === statusPageId) ?? null })
      }

      if (!suffix && method === 'DELETE') {
        await deleteStatusPage(database, statusPageId, session.project.id)
        return json({ ok: true })
      }
    }

    throw new ApiError(404, 'not_found', `no route for ${method} ${path}`)
  }

  return async function route(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { allow: 'GET, POST, PATCH, PUT, DELETE' } })
    }

    try {
      // The built-in test endpoints are public on purpose: they exist to be
      // monitored, and a monitor has no session.
      if (request.method === 'GET' && url.pathname.startsWith('/mock/')) {
        return handleMockRequest(url)
      }

      if (url.pathname.startsWith('/api/public/status/') || url.pathname.startsWith('/status/')) {
        const isHtml = url.pathname.startsWith('/status/')
        const slug = isHtml
          ? url.pathname.slice('/status/'.length).replace(/\/$/, '')
          : url.pathname.slice('/api/public/status/'.length)

        if (isHtml && request.method !== 'GET') {
          return new Response('method not allowed', { status: 405, headers: { allow: 'GET' } })
        }

        const page = await publicStatusPage(database, slug)

        if (!page) {
          if (isHtml) {
            return new Response(renderNotFound(), { status: 404, headers: { 'content-type': 'text/html; charset=utf-8' } })
          }
          throw new ApiError(404, 'no_status_page', 'no such public status page')
        }

        const settings = await getSettings(database, page.page.projectId)
        const availability = new Map<string, { successRate: number; checks: number }>()

        if (settings.statusPageShowTrend) {
          const from = Date.now() - 24 * 3_600_000

          for (const monitor of page.monitors) {
            const summary = await events.summary({ monitorIds: [monitor.id], from })
            if (summary.count > 0 && summary.successRate !== null) {
              availability.set(monitor.id, { successRate: summary.successRate, checks: summary.count })
            }
          }
        }

        if (isHtml) {
          return new Response(renderStatusPage(page, settings, availability), {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
          })
        }

        return json({
          name: page.page.name,
          description: page.page.description,
          timeZone: settings.timeZone,
          monitors: page.monitors.map((monitor) => ({
            ...monitor,
            availability: availability.get(monitor.id) ?? null,
          })),
        })
      }

      return await handle(request, url)
    } catch (error) {
      if (error instanceof ApiError) {
        return json({ error: { code: error.code, message: error.message } }, error.status)
      }

      console.error('[oneuptime] unhandled error', error)
      return json({ error: { code: 'internal_error', message: 'unexpected failure' } }, 500)
    }
  }
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatTime(value: string | null, timeZone: string): string {
  if (!value) return 'never'

  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(value))

  return `${formatted.replace(',', '')} ${timeZone}`
}

export function renderStatusPage(
  page: {
    page: { name: string; slug: string; description: string }
    monitors: MonitorRecord[]
  },
  settings: SettingsRecord = DEFAULT_SETTINGS,
  availability: Map<string, { successRate: number; checks: number }> = new Map(),
): string {
  const monitors = page.monitors
  const down = monitors.filter((monitor) => monitor.currentStatus === 'offline')
  const headline = monitors.length === 0 ? 'No monitors yet' : down.length === 0 ? 'All systems operational' : `${down.length} of ${monitors.length} monitors down`
  const tone = monitors.length === 0 ? 'neutral' : down.length === 0 ? 'ok' : 'bad'

  const rows = monitors
    .map((monitor) => {
      const label = monitor.currentStatus === 'online' ? 'Operational' : monitor.currentStatus === 'paused' ? 'Paused' : 'Down'
      const latency = monitor.lastResponseTimeMs === null ? '—' : `${monitor.lastResponseTimeMs} ms`
      const stats = availability.get(monitor.id)
      const uptime = stats
        ? ` · 24h uptime ${(stats.successRate * 100).toFixed(1)}% (${stats.checks} checks)`
        : ''

      return `        <li class="monitor ${monitor.currentStatus}">
          <div>
            <p class="name">${escapeHtml(monitor.name)}</p>
            <p class="meta"><span class="url">${escapeHtml(monitor.url)}</span> · last check ${escapeHtml(formatTime(monitor.lastCheckedAt, settings.timeZone))} · ${escapeHtml(latency)}${escapeHtml(uptime)}</p>
          </div>
          <p class="badge"><span aria-hidden="true">●</span> ${escapeHtml(label)}</p>
        </li>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(page.page.name)} — status</title>
    <style>
      :root { color-scheme: light dark; }
      body { margin: 0; font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f6f7f9; color: #14161a; }
      main { max-width: 720px; margin: 0 auto; padding: 48px 24px; }
      h1 { font-size: 28px; margin: 0 0 8px; }
      .description { margin: 0 0 24px; color: #5b6270; }
      .headline { padding: 16px 20px; border-radius: 12px; font-weight: 600; margin: 0 0 24px; }
      .headline.ok { background: #e7f6ec; color: #1f6f3f; }
      .headline.bad { background: #fdeaea; color: #a02525; }
      .headline.neutral { background: #eceff3; color: #4b5360; }
      ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 10px; }
      .monitor { display: flex; justify-content: space-between; gap: 16px; align-items: center; background: #fff; border: 1px solid #e3e6ea; border-radius: 10px; padding: 14px 18px; }
      .name { margin: 0; font-weight: 600; }
      .meta { margin: 2px 0 0; font-size: 13px; color: #6a7280; word-break: break-all; }
      .badge { margin: 0; font-size: 14px; font-weight: 600; white-space: nowrap; }
      .online .badge { color: #1f6f3f; }
      .offline .badge { color: #a02525; }
      .paused .badge { color: #6a7280; }
      footer { margin-top: 32px; font-size: 13px; color: #6a7280; }
      @media (prefers-color-scheme: dark) {
        body { background: #111318; color: #e6e8ec; }
        .description, .meta, footer { color: #9aa3b2; }
        .monitor { background: #171a21; border-color: #262b34; }
        .headline.ok { background: #13301f; color: #6fd39a; }
        .headline.bad { background: #35171a; color: #f08383; }
        .headline.neutral { background: #1d2128; color: #a8b0bd; }
        .online .badge { color: #6fd39a; }
        .offline .badge { color: #f08383; }
      }
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(page.page.name)}</h1>
      <p class="description">${escapeHtml(page.page.description || 'Service status and recent monitor results.')}</p>
      <p class="headline ${tone}" role="status" aria-live="polite">${escapeHtml(headline)}</p>
      <section aria-labelledby="monitors-heading">
        <h2 id="monitors-heading" hidden>Monitors</h2>
        <ul>
${rows}
        </ul>
      </section>
      <footer>Powered by OneUptime on Dopame OS · updated every 15 seconds</footer>
    </main>
    <script>
      const slug = ${JSON.stringify(page.page.slug)};
      async function refresh() {
        try {
          const response = await fetch('/api/public/status/' + encodeURIComponent(slug));
          if (response.ok) location.reload();
        } catch {}
      }
      setInterval(refresh, 15000);
    </script>
  </body>
</html>
`
}

function renderNotFound(): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Status page not found</title></head>
  <body style="font: 16px/1.6 system-ui, sans-serif; max-width: 40rem; margin: 4rem auto; padding: 0 1.5rem;">
    <h1>Status page not found</h1>
    <p>This status page does not exist, or it is not public.</p>
  </body>
</html>
`
}
