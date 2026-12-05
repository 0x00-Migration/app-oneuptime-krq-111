import type { Database } from './db'
import type { EventStore } from './events'
import { handleMockRequest, isLoopbackMockUrl } from './mock'
import {
  createMonitorDownIncident,
  dueMonitors,
  openIncidentFor,
  resolveOpenIncidentFor,
  type IncidentRecord,
  type MonitorRecord,
} from './repository'

export interface CheckOutcome {
  ok: boolean
  responseCode: number | null
  responseTimeMs: number
  errorMessage: string | null
}

export interface CheckResult {
  monitor: MonitorRecord
  incident: IncidentRecord | null
  resolvedIncident: IncidentRecord | null
  outcome: CheckOutcome
}

/**
 * One HTTP check, with the semantics OneUptime's HTTP monitor uses: a status
 * code that does not match fails the check, a timeout or a transport error
 * fails it too, and the response time is what the check took end to end. On
 * top of that, a monitor may set a response-time ceiling, and an answer
 * slower than the ceiling fails the check as well — upstream only ever
 * reports the latency, it never lets it decide the verdict.
 */
export async function performHttpCheck(
  monitor: Pick<
    MonitorRecord,
    'url' | 'method' | 'timeoutMs' | 'expectedStatusCode' | 'maxResponseTimeMs'
  >,
): Promise<CheckOutcome> {
  const started = performance.now()

  try {
    // The built-in test endpoints live in this very process, and a Dopame
    // backend has no TCP port, so a check aimed at them is answered
    // in-process instead of over the wire. The clock still measures the
    // real elapsed time, deliberate delays included.
    const target = new URL(monitor.url)
    const response = isLoopbackMockUrl(target)
      ? await handleMockRequest(target, { signal: AbortSignal.timeout(monitor.timeoutMs) })
      : await fetch(monitor.url, {
          method: monitor.method,
          redirect: 'follow',
          signal: AbortSignal.timeout(monitor.timeoutMs),
          headers: { 'user-agent': 'OneUptime-Probe/18.3.0 (Dopame)' },
        })

    const responseTimeMs = Math.max(0, Math.round(performance.now() - started))
    await response.body?.cancel().catch(() => {})

    const expected = monitor.expectedStatusCode
    const matched = expected === 0 ? response.status >= 200 && response.status < 400 : response.status === expected
    const tooSlow = monitor.maxResponseTimeMs !== null && responseTimeMs > monitor.maxResponseTimeMs

    let errorMessage: string | null = null
    if (!matched) {
      errorMessage = `Expected status ${expected === 0 ? '2xx-3xx' : expected}, received ${response.status}`
    } else if (tooSlow) {
      errorMessage = `Slower than ${monitor.maxResponseTimeMs} ms: took ${responseTimeMs} ms`
    }

    return {
      ok: matched && !tooSlow,
      responseCode: response.status,
      responseTimeMs,
      errorMessage,
    }
  } catch (error) {
    const responseTimeMs = Math.max(0, Math.round(performance.now() - started))
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)

    return {
      ok: false,
      responseCode: null,
      responseTimeMs,
      errorMessage: message.slice(0, 300),
    }
  }
}

/**
 * Persists one check: the status row, the monitor's new state, and the incident
 * that the state change implies. The status follows the last check, while the
 * incident waits for `failureThreshold` consecutive failures, so a single blip
 * is visible but does not page anyone. The first successful check resolves the
 * open incident.
 */
export async function recordOutcome(
  database: Database,
  monitor: MonitorRecord,
  outcome: CheckOutcome,
  events?: EventStore,
): Promise<CheckResult> {
  const failures = outcome.ok ? 0 : monitor.consecutiveFailures + 1
  const offline = !outcome.ok && failures >= monitor.failureThreshold
  const status: MonitorRecord['currentStatus'] = monitor.isActive
    ? outcome.ok
      ? 'online'
      : 'offline'
    : 'paused'

  await database.query(
    `insert into "MonitorStatus" ("monitorId", "status", "responseCode", "responseTimeMs", "errorMessage")
     values ($1, $2, $3, $4, $5)`,
    [
      monitor.id,
      outcome.ok ? 'online' : 'offline',
      outcome.responseCode,
      outcome.responseTimeMs,
      outcome.errorMessage,
    ],
  )

  const updated = await database.query(
    `update "Monitor"
        set "currentStatus" = $2,
            "consecutiveFailures" = $3,
            "lastCheckedAt" = now(),
            "lastResponseTimeMs" = $4,
            "nextCheckAt" = now() + make_interval(secs => $5),
            "updatedAt" = now()
      where "_id" = $1
      returning *`,
    [monitor.id, status, failures, outcome.responseTimeMs, monitor.intervalSeconds],
  )

  let incident: IncidentRecord | null = null
  let resolvedIncident: IncidentRecord | null = null

  if (offline) {
    const open = await openIncidentFor(database, monitor.id)
    incident = open ?? (await createMonitorDownIncident(database, monitor, failures))
  } else if (outcome.ok) {
    resolvedIncident = await resolveOpenIncidentFor(database, monitor.id)
  }

  // The check event stream lives in the columnar store, not in PostgreSQL:
  // it is append-only time-series data and is only ever aggregated. A failure
  // here must not lose the check result that was already committed above.
  if (events) {
    try {
      await events.append([
        {
          timestamp: Date.now(),
          monitorId: monitor.id,
          success: outcome.ok,
          responseCode: outcome.responseCode ?? 0,
          responseTimeMs: outcome.responseTimeMs,
          errorMessage: outcome.errorMessage ?? '',
        },
      ])
    } catch (error) {
      console.error('[oneuptime] could not append check event', error)
    }
  }

  const row = updated.rows[0] as Record<string, unknown>

  return {
    monitor: {
      ...monitor,
      currentStatus: row.currentStatus as MonitorRecord['currentStatus'],
      consecutiveFailures: Number(row.consecutiveFailures),
      lastCheckedAt: row.lastCheckedAt instanceof Date ? row.lastCheckedAt.toISOString() : String(row.lastCheckedAt),
      lastResponseTimeMs: Number(row.lastResponseTimeMs),
    },
    incident,
    resolvedIncident,
    outcome,
  }
}

export async function checkMonitorById(
  database: Database,
  monitor: MonitorRecord,
  events?: EventStore,
): Promise<CheckResult> {
  const outcome = await performHttpCheck(monitor)
  return recordOutcome(database, monitor, outcome, events)
}

/**
 * The probe loop. One timer drives every due monitor instead of a timer per
 * monitor, so a large project does not turn into thousands of timers, and the
 * tick never overlaps itself.
 */
export class ProbeRunner {
  readonly #database: Database
  readonly #intervalMs: number
  readonly #batchSize: number
  readonly #events: EventStore | null
  #timer: ReturnType<typeof setInterval> | null = null
  #running = false
  #checks = 0
  #lastError: string | null = null

  constructor(
    database: Database,
    options: { intervalMs?: number; batchSize?: number; events?: EventStore } = {},
  ) {
    this.#database = database
    this.#intervalMs = options.intervalMs ?? 2000
    this.#batchSize = options.batchSize ?? 5
    this.#events = options.events ?? null
  }

  start(): void {
    if (this.#timer) return
    this.#timer = setInterval(() => void this.tick(), this.#intervalMs)
    void this.tick()
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
  }

  stats(): { running: boolean; checks: number; lastError: string | null } {
    return { running: this.#timer !== null, checks: this.#checks, lastError: this.#lastError }
  }

  async tick(): Promise<number> {
    if (this.#running) return 0
    this.#running = true

    try {
      const due = await dueMonitors(this.#database, this.#batchSize)

      for (const monitor of due) {
        try {
          await checkMonitorById(this.#database, monitor, this.#events ?? undefined)
          this.#checks += 1
          this.#lastError = null
        } catch (error) {
          this.#lastError = error instanceof Error ? error.message : String(error)
        }
      }

      return due.length
    } finally {
      this.#running = false
    }
  }
}
