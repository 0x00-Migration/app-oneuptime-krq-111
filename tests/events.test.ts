import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventStore, partitionOf, type MonitorEvent } from '../src/backend/events'

const MONITOR_A = '11111111-1111-4111-8111-111111111111'
const MONITOR_B = '22222222-2222-4222-8222-222222222222'

const NOV_30 = Date.UTC(2026, 10, 30, 23, 30, 0)
const DEC_04 = Date.UTC(2026, 11, 4, 10, 0, 0)
const DEC_04_LATER = Date.UTC(2026, 11, 4, 11, 0, 0)

function event(overrides: Partial<MonitorEvent> = {}): MonitorEvent {
  return {
    timestamp: DEC_04,
    monitorId: MONITOR_A,
    success: true,
    responseCode: 200,
    responseTimeMs: 100,
    errorMessage: '',
    ...overrides,
  }
}

describe('EventStore', () => {
  let root: string
  let store: EventStore

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ou-events-'))
    store = new EventStore(root)
    await store.init()
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('appends events and reads them back field by field', async () => {
    await store.append([
      event({ responseTimeMs: 120, errorMessage: '' }),
      event({ success: false, responseCode: 0, responseTimeMs: 800, errorMessage: 'TimeoutError: timed out' }),
    ])

    const rows = await store.query()

    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ monitorId: MONITOR_A, success: true, responseCode: 200, responseTimeMs: 120 })
    expect(rows[1]).toMatchObject({ success: false, responseCode: 0, errorMessage: 'TimeoutError: timed out' })
  })

  it('keeps rows in separate day partitions and queries across them', async () => {
    await store.append([
      event({ timestamp: NOV_30, monitorId: MONITOR_A }),
      event({ timestamp: DEC_04, monitorId: MONITOR_B }),
      event({ timestamp: DEC_04_LATER, monitorId: MONITOR_A, success: false }),
    ])

    expect(partitionOf(NOV_30)).toBe('20261130')
    expect(partitionOf(DEC_04)).toBe('20261204')

    const stats = await store.stats()
    expect(stats.partitions).toBe(2)
    expect(stats.events).toBe(3)
    expect(stats.range).toEqual({ from: '20261130', to: '20261204' })

    const all = await store.query({ monitorIds: [MONITOR_A] })
    expect(all.map((row) => row.timestamp)).toEqual([NOV_30, DEC_04_LATER])
  })

  it('aggregates success rate and percentiles', async () => {
    await store.append([
      event({ responseTimeMs: 100 }),
      event({ responseTimeMs: 200 }),
      event({ responseTimeMs: 300 }),
      event({ success: false, responseTimeMs: 900, errorMessage: 'boom' }),
    ])

    const summary = await store.summary({ monitorIds: [MONITOR_A] })

    expect(summary.count).toBe(4)
    expect(summary.successCount).toBe(3)
    expect(summary.failureCount).toBe(1)
    expect(summary.successRate).toBe(0.75)
    expect(summary.avgResponseTimeMs).toBe(375)
    expect(summary.firstEventAt).toBe(DEC_04)
  })

  it('returns an empty summary instead of NaN when nothing matched', async () => {
    const summary = await store.summary({ monitorIds: ['no-such-monitor'] })

    expect(summary.count).toBe(0)
    expect(summary.successRate).toBeNull()
    expect(summary.avgResponseTimeMs).toBeNull()
  })

  it('buckets events by hour', async () => {
    await store.append([
      event({ timestamp: DEC_04 }),
      event({ timestamp: DEC_04 + 60_000 }),
      event({ timestamp: DEC_04_LATER, success: false }),
    ])

    const buckets = await store.buckets({ monitorIds: [MONITOR_A], bucketMs: 3_600_000 })

    expect(buckets).toHaveLength(2)
    expect(buckets[0]?.count).toBe(2)
    expect(buckets[0]?.successRate).toBe(1)
    expect(buckets[1]?.count).toBe(1)
    expect(buckets[1]?.successRate).toBe(0)
  })

  it('keeps data across a restart by reading the existing partitions', async () => {
    await store.append([event({ responseTimeMs: 321 }), event({ timestamp: NOV_30, success: false })])

    const reopened = new EventStore(root)
    await reopened.init()

    const rows = await reopened.query()
    expect(rows).toHaveLength(2)
    expect(rows[1]?.responseTimeMs).toBe(321)

    await reopened.append([event({ timestamp: DEC_04_LATER })])
    expect(await reopened.query()).toHaveLength(3)
  })

  it('serializes concurrent appends without corrupting offsets', async () => {
    const writes = Array.from({ length: 25 }, (_, index) =>
      store.append([event({ responseTimeMs: index, errorMessage: `e${index}` })]),
    )

    await Promise.all(writes)

    const rows = await store.query()
    expect(rows).toHaveLength(25)
    expect(rows.map((row) => row.errorMessage).sort()).toHaveLength(25)
    expect(new Set(rows.map((row) => row.errorMessage)).size).toBe(25)
  })

  it('accepts the ClickHouse INSERT / SELECT subset', async () => {
    await store.sql(`
      INSERT INTO monitor_events (timestamp, monitor_id, success, response_code, response_time_ms, error_message)
      VALUES (${DEC_04}, '${MONITOR_A}', 1, 200, 150, ''), (${DEC_04}, '${MONITOR_A}', 0, 500, 650, 'bad gateway')
    `)

    const result = await store.sql(`
      SELECT count() AS total, countIf(success = 1) AS ok, avg(response_time_ms) AS avg_rt
      FROM monitor_events
      WHERE monitor_id = '${MONITOR_A}'
    `)

    expect(result.meta.map((column) => column.name)).toEqual(['total', 'ok', 'avg_rt'])
    expect(result.rows).toBe(1)
    expect(result.data[0]).toEqual({ total: 2, ok: 1, avg_rt: 400 })
  })

  it('filters the SQL subset by time window and limit', async () => {
    await store.append([
      event({ timestamp: NOV_30, responseTimeMs: 10 }),
      event({ timestamp: DEC_04, responseTimeMs: 20 }),
    ])

    const result = await store.sql(`
      SELECT * FROM monitor_events WHERE timestamp >= ${DEC_04} LIMIT 10
    `)

    expect(result.rows).toBe(1)
    expect(result.data[0]).toMatchObject({ monitor_id: MONITOR_A, response_time_ms: 20 })
  })

  it('rejects statements outside the supported subset', async () => {
    await expect(store.sql('DROP TABLE monitor_events')).rejects.toThrow('unsupported statement')
    await expect(store.sql('SELECT count() FROM unknown_table')).rejects.toThrow('unknown table')
    await expect(
      store.sql(`SELECT count() FROM monitor_events WHERE service_name = 'api'`),
    ).rejects.toThrow('unsupported WHERE clause')
    await expect(
      store.sql(`INSERT INTO monitor_events (nope) VALUES (1)`),
    ).rejects.toThrow('no column nope')
  })

  it('does not let a missing offset file silently shift rows', async () => {
    const corrupt = new EventStore(root)
    await corrupt.init()

    // A row written through the SQL path, then the offset index removed, is
    // exactly the corruption that would otherwise misalign every later read.
    await corrupt.append([event()])
    await rm(join(root, 'clickhouse', 'tables', 'monitor_events', '20261204', 'monitor_id.off'))

    const reopened = new EventStore(root)
    await expect(reopened.init()).rejects.toThrow('corrupt partition')
  })
})
