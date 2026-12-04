import { appendFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * ClickHouse replacement.
 *
 * Upstream OneUptime keeps its time-series data (check events, logs, traces,
 * metrics) in ClickHouse, a columnar store, and only reads it back for
 * aggregation: "how many checks failed in the last day", "what was the average
 * response time per hour". The project card requires ClickHouse to ship with
 * the app; the acceptance rules allow replacing it with an in-process
 * implementation as long as the data really lives there.
 *
 * This is that implementation. It is not a SQL database: it is an
 * append-only columnar table with one file per column per day partition, which
 * is the part of ClickHouse's model the migrated app actually uses:
 *
 *   ACDE_APP_DATA/clickhouse/tables/monitor_events/20261204/
 *     timestamp.bin        Float64, one per row
 *     monitor_id.bin       UTF-8 bytes, concatenated
 *     monitor_id.off       Uint32 offsets, row i is [off[i], off[i+1])
 *     success.bin          UInt8
 *     response_code.bin    Int32 (0 means "no response")
 *     response_time_ms.bin Float64
 *     error_message.bin    UTF-8 bytes
 *     error_message.off    Uint32 offsets
 *
 * Reading one column does not touch the others, so an aggregate query only
 * pays for the columns it selects. Rows are never updated or deleted, matching
 * ClickHouse's append-only semantics.
 */

export type ColumnType = 'float64' | 'uint8' | 'int32' | 'string'

export const TABLE = 'monitor_events'

const COLUMNS: Record<string, ColumnType> = {
  timestamp: 'float64',
  monitor_id: 'string',
  success: 'uint8',
  response_code: 'int32',
  response_time_ms: 'float64',
  error_message: 'string',
}

const FIXED_WIDTH: Record<'float64' | 'uint8' | 'int32', number> = {
  float64: 8,
  uint8: 1,
  int32: 4,
}

/** Column types as ClickHouse reports them in `FORMAT JSON` metadata. */
const CLICKHOUSE_TYPES: Record<string, string> = {
  timestamp: 'DateTime64(3)',
  monitor_id: 'String',
  success: 'UInt8',
  response_code: 'Int32',
  response_time_ms: 'Float64',
  error_message: 'String',
}

export interface MonitorEvent {
  /** Epoch milliseconds; ClickHouse stores DateTime64(3). */
  timestamp: number
  monitorId: string
  success: boolean
  /** 0 means the request never produced a response. */
  responseCode: number
  responseTimeMs: number
  errorMessage: string
}

export interface EventQuery {
  monitorIds?: string[]
  /** Inclusive lower bound, epoch milliseconds. */
  from?: number
  /** Inclusive upper bound, epoch milliseconds. */
  to?: number
  limit?: number
  order?: 'asc' | 'desc'
}

export interface EventSummary {
  count: number
  successCount: number
  failureCount: number
  successRate: number | null
  avgResponseTimeMs: number | null
  p95ResponseTimeMs: number | null
  firstEventAt: number | null
  lastEventAt: number | null
}

export interface EventBucket extends EventSummary {
  /** Bucket start, epoch milliseconds. */
  start: number
}

export interface StoreStats {
  partitions: number
  events: number
  bytes: number
  /** Oldest and newest partition names, `YYYYMMDD`. */
  range: { from: string | null; to: string | null }
}

interface PartitionState {
  count: number
  /** End offset of each string column's data file, in bytes. */
  ends: Map<string, number>
  /** False when the partition has no offset file yet. */
  initialized: boolean
}

interface ColumnSet {
  count: number
  numbers: Record<string, number[]>
  strings: Record<string, string[]>
}

interface InsertStatement {
  kind: 'insert'
  table: string
  columns: string[]
  rows: unknown[][]
}

interface SelectExpression {
  raw: string
  alias: string
}

interface SelectStatement {
  kind: 'select'
  table: string
  expressions: SelectExpression[]
  where: string | null
  limit: number | null
}

type Statement = InsertStatement | SelectStatement

export interface ClickHouseResult {
  meta: Array<{ name: string; type: string }>
  data: Array<Record<string, unknown>>
  rows: number
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return 0
    throw error
  }
}

async function readOrEmpty(path: string): Promise<Buffer> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return Buffer.alloc(0)
    throw error
  }
}

export function partitionOf(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 10).replace(/-/g, '')
}

function columnValue(event: MonitorEvent, column: string): unknown {
  switch (column) {
    case 'timestamp':
      return event.timestamp
    case 'monitor_id':
      return event.monitorId
    case 'success':
      return event.success ? 1 : 0
    case 'response_code':
      return event.responseCode
    case 'response_time_ms':
      return event.responseTimeMs
    case 'error_message':
      return event.errorMessage
    default:
      throw new Error(`monitor_events has no column ${column}`)
  }
}

function fromColumns(columns: ColumnSet, index: number): MonitorEvent {
  return {
    timestamp: columns.numbers.timestamp?.[index] ?? 0,
    monitorId: columns.strings.monitor_id?.[index] ?? '',
    success: columns.numbers.success?.[index] === 1,
    responseCode: columns.numbers.response_code?.[index] ?? 0,
    responseTimeMs: columns.numbers.response_time_ms?.[index] ?? 0,
    errorMessage: columns.strings.error_message?.[index] ?? '',
  }
}

function summarize(rows: MonitorEvent[]): EventSummary {
  if (rows.length === 0) {
    return {
      count: 0,
      successCount: 0,
      failureCount: 0,
      successRate: null,
      avgResponseTimeMs: null,
      p95ResponseTimeMs: null,
      firstEventAt: null,
      lastEventAt: null,
    }
  }

  let successCount = 0
  let total = 0
  let first = rows[0]!.timestamp
  let last = rows[0]!.timestamp

  for (const row of rows) {
    if (row.success) successCount += 1
    total += row.responseTimeMs
    if (row.timestamp < first) first = row.timestamp
    if (row.timestamp > last) last = row.timestamp
  }

  const sorted = rows.map((row) => row.responseTimeMs).sort((left, right) => left - right)
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? null

  return {
    count: rows.length,
    successCount,
    failureCount: rows.length - successCount,
    successRate: Number((successCount / rows.length).toFixed(4)),
    avgResponseTimeMs: Math.round(total / rows.length),
    p95ResponseTimeMs: p95 === null ? null : Math.round(p95),
    firstEventAt: first,
    lastEventAt: last,
  }
}

export class EventStore {
  readonly #root: string
  readonly #tablesDir: string
  readonly #states = new Map<string, PartitionState>()
  #queue: Promise<unknown> = Promise.resolve()

  constructor(root: string) {
    this.#root = join(root, 'clickhouse')
    this.#tablesDir = join(this.#root, 'tables', TABLE)
  }

  get directory(): string {
    return this.#root
  }

  async init(): Promise<void> {
    await mkdir(this.#tablesDir, { recursive: true })
    for (const name of await readdir(this.#tablesDir)) {
      if (!/^\d{8}$/.test(name)) continue
      await this.#state(name)
    }
  }

  /**
   * Appends rows to the current day partition. Writes are serialized so two
   * concurrent checks cannot interleave offsets in the same column file.
   */
  append(events: MonitorEvent[]): Promise<number> {
    if (events.length === 0) return Promise.resolve(0)

    const run = this.#queue.then(() => this.#append(events))
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async #state(partition: string): Promise<PartitionState> {
    const cached = this.#states.get(partition)
    if (cached) return cached

    const dir = join(this.#tablesDir, partition)
    const count = Math.floor((await fileSize(join(dir, 'timestamp.bin'))) / FIXED_WIDTH.float64)
    const ends = new Map<string, number>()
    let initialized = true

    for (const [name, type] of Object.entries(COLUMNS)) {
      if (type !== 'string') continue

      ends.set(name, await fileSize(join(dir, `${name}.bin`)))

      const offsets = await fileSize(join(dir, `${name}.off`))
      if (offsets === 0) {
        if (count > 0) {
          throw new Error(`corrupt partition ${partition}: ${name}.off is missing while rows exist`)
        }
        initialized = false
      } else if (offsets !== (count + 1) * 4) {
        throw new Error(`corrupt partition ${partition}: ${name}.off has ${offsets} bytes for ${count} rows`)
      }
    }

    const state: PartitionState = { count, ends, initialized }
    this.#states.set(partition, state)
    return state
  }

  async #append(events: MonitorEvent[]): Promise<number> {
    const groups = new Map<string, MonitorEvent[]>()

    for (const event of events) {
      const partition = partitionOf(event.timestamp)
      const bucket = groups.get(partition)
      if (bucket) bucket.push(event)
      else groups.set(partition, [event])
    }

    for (const [partition, rows] of groups) {
      const dir = join(this.#tablesDir, partition)
      await mkdir(dir, { recursive: true })

      const state = await this.#state(partition)

      for (const [column, type] of Object.entries(COLUMNS)) {
        const values = rows.map((row) => columnValue(row, column))

        if (type === 'string') {
          const chunks = (values as string[]).map((value) => Buffer.from(value, 'utf8'))
          const offsets: number[] = []
          let cursor = state.ends.get(column) ?? 0

          for (const chunk of chunks) {
            cursor += chunk.length
            offsets.push(cursor)
          }

          if (!state.initialized) {
            await appendFile(join(dir, `${column}.off`), Buffer.alloc(4))
          }

          if (chunks.length > 0) {
            await appendFile(join(dir, `${column}.bin`), Buffer.concat(chunks))

            const encoded = Buffer.alloc(offsets.length * 4)
            offsets.forEach((offset, index) => encoded.writeUInt32LE(offset, index * 4))
            await appendFile(join(dir, `${column}.off`), encoded)
          }

          state.ends.set(column, cursor)
          continue
        }

        const width = FIXED_WIDTH[type]
        const buffer = Buffer.alloc(rows.length * width)

        values.forEach((value, index) => {
          const at = index * width
          if (type === 'float64') buffer.writeDoubleLE(Number(value), at)
          else if (type === 'int32') buffer.writeInt32LE(Number(value), at)
          else buffer.writeUInt8(Number(value) ? 1 : 0, at)
        })

        await appendFile(join(dir, `${column}.bin`), buffer)
      }

      state.initialized = true
      state.count += rows.length
    }

    return events.length
  }

  async #loadColumns(partition: string, columns: string[]): Promise<ColumnSet> {
    const dir = join(this.#tablesDir, partition)
    const set: ColumnSet = { count: 0, numbers: {}, strings: {} }

    set.count = Math.floor((await fileSize(join(dir, 'timestamp.bin'))) / FIXED_WIDTH.float64)
    if (set.count === 0) return set

    for (const name of columns) {
      const type = COLUMNS[name]
      if (!type) throw new Error(`monitor_events has no column ${name}`)

      if (type === 'string') {
        const [data, offsets] = await Promise.all([
          readOrEmpty(join(dir, `${name}.bin`)),
          readOrEmpty(join(dir, `${name}.off`)),
        ])

        if (offsets.length !== (set.count + 1) * 4) {
          throw new Error(`corrupt partition ${partition}: ${name}.off does not match its row count`)
        }

        const values: string[] = []
        for (let index = 0; index < set.count; index += 1) {
          const start = offsets.readUInt32LE(index * 4)
          const end = offsets.readUInt32LE((index + 1) * 4)
          values.push(data.toString('utf8', start, end))
        }
        set.strings[name] = values
        continue
      }

      const raw = await readOrEmpty(join(dir, `${name}.bin`))
      const width = FIXED_WIDTH[type]
      const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
      const values: number[] = []

      for (let index = 0; index < set.count; index += 1) {
        const at = index * width
        if (type === 'float64') values.push(view.getFloat64(at, true))
        else if (type === 'int32') values.push(view.getInt32(at, true))
        else values.push(view.getUint8(at))
      }

      set.numbers[name] = values
    }

    return set
  }

  async #partitions(from: number, to: number): Promise<string[]> {
    const names = (await readdir(this.#tablesDir)).filter((name) => /^\d{8}$/.test(name)).sort()
    const first = Number.isFinite(from) ? partitionOf(from) : ''
    const last = Number.isFinite(to) ? partitionOf(to) : '99999999'
    return names.filter((name) => name >= first && name <= last)
  }

  async query(options: EventQuery = {}): Promise<MonitorEvent[]> {
    const from = options.from ?? Number.NEGATIVE_INFINITY
    const to = options.to ?? Number.POSITIVE_INFINITY
    const wanted = new Set(options.monitorIds ?? [])
    const rows: MonitorEvent[] = []

    const columns = ['timestamp', 'monitor_id', 'success', 'response_code', 'response_time_ms', 'error_message']

    for (const partition of await this.#partitions(from, to)) {
      const set = await this.#loadColumns(partition, columns)

      for (let index = 0; index < set.count; index += 1) {
        const event = fromColumns(set, index)
        if (event.timestamp < from || event.timestamp > to) continue
        if (wanted.size > 0 && !wanted.has(event.monitorId)) continue
        rows.push(event)
      }
    }

    rows.sort((left, right) => left.timestamp - right.timestamp)
    if (options.order === 'desc') rows.reverse()

    // `null` reaches here from the SQL path when a SELECT has no LIMIT;
    // `slice(0, null)` would silently return nothing, so only a real number
    // is treated as a limit.
    if (typeof options.limit !== 'number') return rows
    return rows.slice(0, Math.max(0, options.limit))
  }

  async summary(options: EventQuery = {}): Promise<EventSummary> {
    return summarize(await this.query({ ...options, limit: undefined }))
  }

  /** Aggregates into fixed-width buckets, the shape a status chart needs. */
  async buckets(options: EventQuery & { bucketMs: number }): Promise<EventBucket[]> {
    const rows = await this.query({ ...options, limit: undefined })
    if (rows.length === 0) return []

    const buckets = new Map<number, MonitorEvent[]>()

    for (const row of rows) {
      const start = Math.floor(row.timestamp / options.bucketMs) * options.bucketMs
      const bucket = buckets.get(start)
      if (bucket) bucket.push(row)
      else buckets.set(start, [row])
    }

    return [...buckets.entries()]
      .sort(([left], [right]) => left - right)
      .map(([start, bucketRows]) => ({ start, ...summarize(bucketRows) }))
  }

  async stats(): Promise<StoreStats> {
    const names = (await readdir(this.#tablesDir)).filter((name) => /^\d{8}$/.test(name)).sort()

    let events = 0
    let bytes = 0

    for (const name of names) {
      const dir = join(this.#tablesDir, name)
      const state = await this.#state(name)
      events += state.count

      for (const file of await readdir(dir)) {
        bytes += await fileSize(join(dir, file))
      }
    }

    return {
      partitions: names.length,
      events,
      bytes,
      range: { from: names[0] ?? null, to: names[names.length - 1] ?? null },
    }
  }

  /**
   * Runs the ClickHouse SQL subset the migrated app exposes. It deliberately
   * supports only what this app needs; anything else is rejected instead of
   * being silently misread.
   *
   * Supported:
   *   INSERT INTO monitor_events (cols...) VALUES (...), (...)
   *   SELECT count(), avg(response_time_ms) AS rt, ... FROM monitor_events
   *     [WHERE ...] [LIMIT n]
   */
  async sql(statement: string): Promise<ClickHouseResult> {
    const parsed = parseStatement(statement)

    if (parsed.kind === 'insert') {
      const events = parsed.rows.map((row) => toEvent(parsed.columns, row))
      await this.append(events)
      return { meta: [], data: [], rows: events.length }
    }

    const { from, to, monitorIds } = parseWhere(parsed.where)
    const rows = await this.query({ from, to, monitorIds, limit: parsed.limit ?? undefined })
    return selectRows(rows, parsed.expressions)
  }
}

function toEvent(columns: string[], row: unknown[]): MonitorEvent {
  if (row.length !== columns.length) {
    throw new Error(`INSERT has ${row.length} values for ${columns.length} columns`)
  }

  const values = new Map<string, unknown>()
  columns.forEach((column, index) => {
    if (!COLUMNS[column]) throw new Error(`monitor_events has no column ${column}`)
    values.set(column, row[index])
  })

  const number = (name: string, fallback: number): number => {
    const value = values.get(name)
    if (value === undefined || value === null) return fallback
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) throw new Error(`${name} must be a number`)
    return parsed
  }

  const text = (name: string): string => {
    const value = values.get(name)
    return value === undefined || value === null ? '' : String(value)
  }

  const timestamp = number('timestamp', Date.now())

  return {
    timestamp,
    monitorId: text('monitor_id'),
    success: number('success', 0) === 1,
    responseCode: number('response_code', 0),
    responseTimeMs: number('response_time_ms', 0),
    errorMessage: text('error_message'),
  }
}

function selectRows(rows: MonitorEvent[], expressions: SelectExpression[]): ClickHouseResult {
  const stars = expressions.length === 1 && expressions[0]!.raw.trim() === '*'

  if (stars) {
    return {
      meta: Object.keys(COLUMNS).map((name) => ({ name, type: CLICKHOUSE_TYPES[name] as string })),
      data: rows.map((row) => ({
        timestamp: new Date(row.timestamp).toISOString(),
        monitor_id: row.monitorId,
        success: row.success ? 1 : 0,
        response_code: row.responseCode,
        response_time_ms: row.responseTimeMs,
        error_message: row.errorMessage,
      })),
      rows: rows.length,
    }
  }

  const meta = expressions.map((expression) => ({
    name: expression.alias,
    type: expression.raw.startsWith('count') ? 'UInt64' : 'Float64',
  }))

  const compute = (expression: string): number => {
    const text = expression.replace(/\s+/g, ' ').trim().toLowerCase()

    if (text === 'count()') return rows.length
    if (text === 'countif(success = 1)') return rows.filter((row) => row.success).length
    if (text === 'countif(success = 0)') return rows.filter((row) => !row.success).length

    const aggregate = /^(avg|sum|min|max)\(\s*([a-z_]+)\s*\)$/.exec(text)
    if (!aggregate) throw new Error(`unsupported SELECT expression: ${expression}`)

    const fn = aggregate[1] as 'avg' | 'sum' | 'min' | 'max'
    const column = aggregate[2] as string
    if (column !== 'response_time_ms' && column !== 'response_code') {
      throw new Error(`unsupported aggregate column: ${column}`)
    }

    if (rows.length === 0) return 0

    const values = rows.map((row) => (column === 'response_time_ms' ? row.responseTimeMs : row.responseCode))

    if (fn === 'sum') return values.reduce((total, value) => total + value, 0)

    let result = values[0] as number
    for (const value of values) {
      if (fn === 'min' ? value < result : value > result) result = value
    }
    if (fn === 'min' || fn === 'max') return result

    return Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(4))
  }

  return {
    meta,
    data: [Object.fromEntries(expressions.map((expression) => [expression.alias, compute(expression.raw)]))],
    rows: 1,
  }
}

function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = []
  let current = ''
  let depth = 0
  let quoted: string | null = null

  for (const char of text) {
    if (quoted) {
      current += char
      if (char === quoted) quoted = null
      continue
    }

    if (char === "'" || char === '"') {
      quoted = char
      current += char
      continue
    }

    if (char === '(') depth += 1
    if (char === ')') depth -= 1

    if (char === separator && depth === 0) {
      parts.push(current)
      current = ''
      continue
    }

    current += char
  }

  if (current.trim() !== '') parts.push(current)
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

function literal(text: string): unknown {
  const trimmed = text.trim()
  if (trimmed === '') throw new Error('empty value in INSERT')

  if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }

  if (trimmed.toUpperCase() === 'NULL') return null

  const number = Number(trimmed)
  if (!Number.isFinite(number)) throw new Error(`unsupported literal: ${trimmed}`)
  return number
}

function normalizeTable(name: string): string {
  const normalized = name.trim().toLowerCase()
  if (normalized === TABLE || normalized === 'monitorevent') return TABLE
  throw new Error(`unknown table: ${name}`)
}

function parseStatement(statement: string): Statement {
  const text = statement.trim().replace(/;\s*$/, '')
  if (text === '') throw new Error('empty statement')

  if (/^insert\s+into\s+/i.test(text)) {
    const match = /^insert\s+into\s+([A-Za-z_]+)\s*\(([^)]+)\)\s*values\s*([\s\S]+)$/i.exec(text)
    if (!match) throw new Error('supported form: INSERT INTO monitor_events (cols) VALUES (...)')

    const table = normalizeTable(match[1] as string)
    const columns = (match[2] as string).split(',').map((column) => column.trim().toLowerCase())

    for (const column of columns) {
      if (!COLUMNS[column]) throw new Error(`monitor_events has no column ${column}`)
    }

    const tuples = splitTopLevel(match[3] as string, ',')
    const rows: unknown[][] = []

    for (const tuple of tuples) {
      const trimmed = tuple.trim()
      if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) {
        throw new Error('every VALUES entry must be a parenthesised tuple')
      }
      rows.push(splitTopLevel(trimmed.slice(1, -1), ',').map(literal))
    }

    if (rows.length === 0) throw new Error('INSERT needs at least one row')
    return { kind: 'insert', table, columns, rows }
  }

  if (/^select\s+/i.test(text)) {
    const match = /^select\s+([\s\S]+?)\s+from\s+([A-Za-z_]+)(?:\s+where\s+([\s\S]+?))?(?:\s+limit\s+(\d+))?$/i.exec(
      text,
    )
    if (!match) throw new Error('supported form: SELECT exprs FROM monitor_events [WHERE ...] [LIMIT n]')

    const table = normalizeTable(match[2] as string)
    const expressions = splitTopLevel(match[1] as string, ',').map((raw): SelectExpression => {
      const aliased = /^([\s\S]+?)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/i.exec(raw)
      if (aliased) return { raw: aliased[1] as string, alias: aliased[2] as string }

      const trimmed = raw.trim()
      const alias = /^count\(\s*\)$/i.test(trimmed)
        ? 'count()'
        : /^([a-z_]+)\(/i.exec(trimmed)?.[1] ?? trimmed.replace(/[^A-Za-z0-9_]/g, '_')

      return { raw: trimmed, alias }
    })

    const limit = match[4] === undefined ? null : Number(match[4])
    if (limit !== null && (!Number.isInteger(limit) || limit < 0)) throw new Error('LIMIT must be a non-negative integer')

    return { kind: 'select', table, expressions, where: match[3]?.trim() ?? null, limit }
  }

  throw new Error(`unsupported statement: ${text.split(/\s+/)[0] ?? ''}`)
}

function parseWhere(where: string | null): { from?: number; to?: number; monitorIds?: string[] } {
  if (!where) return {}

  const result: { from?: number; to?: number; monitorIds?: string[] } = {}
  const clauses = where.split(/\s+and\s+/i)

  for (const clause of clauses) {
    const text = clause.trim()

    const monitorList = /^monitor_id\s+in\s*\(([^)]*)\)$/i.exec(text)
    if (monitorList) {
      result.monitorIds = splitTopLevel(monitorList[1] as string, ',').map((value) => String(literal(value)))
      continue
    }

    const monitorEquals = /^monitor_id\s*=\s*(.+)$/i.exec(text)
    if (monitorEquals) {
      result.monitorIds = [String(literal(monitorEquals[1] as string))]
      continue
    }

    const relative = /^timestamp\s*(>=|>)\s*now\(\)\s*-\s*interval\s+(\d+)\s+(second|minute|hour|day)s?$/i.exec(text)
    if (relative) {
      const amount = Number(relative[2])
      const unit = (relative[3] as string).toLowerCase()
      const unitMs = unit === 'second' ? 1000 : unit === 'minute' ? 60_000 : unit === 'hour' ? 3_600_000 : 86_400_000
      result.from = Date.now() - amount * unitMs
      continue
    }

    const absolute = /^timestamp\s*(>=|<=|>|<)\s*(\d+)$/.exec(text)
    if (absolute) {
      const operator = absolute[1]
      const value = Number(absolute[2])
      if (operator === '>=' || operator === '>') result.from = value
      else result.to = value
      continue
    }

    throw new Error(`unsupported WHERE clause: ${text}`)
  }

  return result
}

export { COLUMNS as MONITOR_EVENT_COLUMNS, CLICKHOUSE_TYPES as MONITOR_EVENT_TYPES }
