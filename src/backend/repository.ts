import type { Database } from './db'

export interface UserRecord {
  id: string
  email: string
  name: string
  isRoot: boolean
  createdAt: string
  lastLoginAt: string | null
}

export interface ProjectRecord {
  id: string
  name: string
  createdAt: string
}

export interface MonitorRecord {
  id: string
  projectId: string
  name: string
  description: string
  monitorType: string
  url: string
  method: string
  timeoutMs: number
  intervalSeconds: number
  failureThreshold: number
  expectedStatusCode: number
  /** Optional per-check ceiling; slower answers fail the check. Null = off. */
  maxResponseTimeMs: number | null
  isActive: boolean
  currentStatus: 'pending' | 'online' | 'offline' | 'paused'
  consecutiveFailures: number
  nextCheckAt: string
  lastCheckedAt: string | null
  lastResponseTimeMs: number | null
  createdAt: string
  updatedAt: string
}

export interface MonitorStatusRecord {
  id: string
  monitorId: string
  status: 'online' | 'offline'
  responseCode: number | null
  responseTimeMs: number | null
  errorMessage: string | null
  checkedAt: string
}

export interface IncidentRecord {
  id: string
  projectId: string
  monitorId: string | null
  title: string
  description: string
  incidentType: string
  severity: string
  currentState: 'Created' | 'Acknowledged' | 'Resolved'
  autoCreated: boolean
  createdAt: string
  acknowledgedAt: string | null
  resolvedAt: string | null
}

export interface StatusPageRecord {
  id: string
  projectId: string
  name: string
  slug: string
  description: string
  isPublic: boolean
  createdAt: string
  updatedAt: string
  monitors: Array<{ id: string; displayName: string }>
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString()
}

function mapUser(row: Record<string, unknown>): UserRecord {
  return {
    id: String(row._id),
    email: String(row.email),
    name: String(row.name),
    isRoot: Boolean(row.isRoot),
    createdAt: iso(row.createdAt) as string,
    lastLoginAt: iso(row.lastLoginAt),
  }
}

function mapMonitor(row: Record<string, unknown>): MonitorRecord {
  return {
    id: String(row._id),
    projectId: String(row.projectId),
    name: String(row.name),
    description: String(row.description ?? ''),
    monitorType: String(row.monitorType),
    url: String(row.url),
    method: String(row.method),
    timeoutMs: Number(row.timeoutMs),
    intervalSeconds: Number(row.intervalSeconds),
    failureThreshold: Number(row.failureThreshold),
    expectedStatusCode: Number(row.expectedStatusCode),
    maxResponseTimeMs: row.maxResponseTimeMs === null || row.maxResponseTimeMs === undefined ? null : Number(row.maxResponseTimeMs),
    isActive: Boolean(row.isActive),
    currentStatus: row.currentStatus as MonitorRecord['currentStatus'],
    consecutiveFailures: Number(row.consecutiveFailures),
    nextCheckAt: iso(row.nextCheckAt) as string,
    lastCheckedAt: iso(row.lastCheckedAt),
    lastResponseTimeMs: row.lastResponseTimeMs === null ? null : Number(row.lastResponseTimeMs),
    createdAt: iso(row.createdAt) as string,
    updatedAt: iso(row.updatedAt) as string,
  }
}

function mapIncident(row: Record<string, unknown>): IncidentRecord {
  return {
    id: String(row._id),
    projectId: String(row.projectId),
    monitorId: row.monitorId === null ? null : String(row.monitorId),
    title: String(row.title),
    description: String(row.description ?? ''),
    incidentType: String(row.incidentType),
    severity: String(row.severity),
    currentState: row.currentState as IncidentRecord['currentState'],
    autoCreated: Boolean(row.autoCreated),
    createdAt: iso(row.createdAt) as string,
    acknowledgedAt: iso(row.acknowledgedAt),
    resolvedAt: iso(row.resolvedAt),
  }
}

export async function createUser(
  database: Database,
  input: { email: string; name: string; passwordHash: string },
): Promise<UserRecord> {
  const result = await database.query('insert into "User" ("email", "name", "passwordHash", "isRoot") values ($1, $2, $3, true) returning *', [
    input.email,
    input.name,
    input.passwordHash,
  ])

  return mapUser(result.rows[0] as Record<string, unknown>)
}

export async function findUserByEmail(
  database: Database,
  email: string,
): Promise<(UserRecord & { passwordHash: string }) | null> {
  const result = await database.query('select * from "User" where "email" = $1', [email])
  const row = result.rows[0] as Record<string, unknown> | undefined
  if (!row) return null

  return { ...mapUser(row), passwordHash: String(row.passwordHash) }
}

export async function touchLastLogin(database: Database, userId: string): Promise<void> {
  await database.query('update "User" set "lastLoginAt" = now() where "_id" = $1', [userId])
}

export async function createSession(
  database: Database,
  input: { userId: string; tokenHash: string; expiresAt: Date },
): Promise<void> {
  await database.query('insert into "Session" ("userId", "tokenHash", "expiresAt") values ($1, $2, $3)', [
    input.userId,
    input.tokenHash,
    input.expiresAt.toISOString(),
  ])
}

export async function findUserBySession(database: Database, tokenHash: string): Promise<UserRecord | null> {
  const result = await database.query(
    `select u.* from "Session" s
       join "User" u on u."_id" = s."userId"
      where s."tokenHash" = $1 and s."expiresAt" > now()`,
    [tokenHash],
  )

  const row = result.rows[0] as Record<string, unknown> | undefined
  return row ? mapUser(row) : null
}

export async function deleteSession(database: Database, tokenHash: string): Promise<void> {
  await database.query('delete from "Session" where "tokenHash" = $1', [tokenHash])
}

export async function purgeExpiredSessions(database: Database): Promise<void> {
  await database.query('delete from "Session" where "expiresAt" <= now()')
}

export async function createProject(database: Database, ownerId: string, name: string): Promise<ProjectRecord> {
  const result = await database.query('insert into "Project" ("name", "ownerId") values ($1, $2) returning *', [
    name,
    ownerId,
  ])

  const row = result.rows[0] as Record<string, unknown>
  return { id: String(row._id), name: String(row.name), createdAt: iso(row.createdAt) as string }
}

export async function firstProjectOf(database: Database, ownerId: string): Promise<ProjectRecord | null> {
  const result = await database.query('select * from "Project" where "ownerId" = $1 order by "createdAt" limit 1', [
    ownerId,
  ])

  const row = result.rows[0] as Record<string, unknown> | undefined
  if (!row) return null

  return { id: String(row._id), name: String(row.name), createdAt: iso(row.createdAt) as string }
}

export async function listMonitors(database: Database, projectId: string): Promise<MonitorRecord[]> {
  const result = await database.query('select * from "Monitor" where "projectId" = $1 order by "createdAt"', [
    projectId,
  ])
  return result.rows.map((row) => mapMonitor(row as Record<string, unknown>))
}

export async function getMonitor(database: Database, monitorId: string): Promise<MonitorRecord | null> {
  const result = await database.query('select * from "Monitor" where "_id" = $1', [monitorId])
  const row = result.rows[0] as Record<string, unknown> | undefined
  return row ? mapMonitor(row) : null
}

export async function createMonitor(
  database: Database,
  input: {
    projectId: string
    name: string
    description: string
    url: string
    method: string
    timeoutMs: number
    intervalSeconds: number
    failureThreshold: number
    expectedStatusCode: number
    maxResponseTimeMs: number | null
  },
): Promise<MonitorRecord> {
  const result = await database.query(
    `insert into "Monitor"
       ("projectId", "name", "description", "url", "method", "timeoutMs", "intervalSeconds",
        "failureThreshold", "expectedStatusCode", "maxResponseTimeMs", "currentStatus", "nextCheckAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', now())
     returning *`,
    [
      input.projectId,
      input.name,
      input.description,
      input.url,
      input.method,
      input.timeoutMs,
      input.intervalSeconds,
      input.failureThreshold,
      input.expectedStatusCode,
      input.maxResponseTimeMs,
    ],
  )

  return mapMonitor(result.rows[0] as Record<string, unknown>)
}

export async function updateMonitor(
  database: Database,
  monitorId: string,
  patch: Partial<{
    name: string
    description: string
    url: string
    method: string
    timeoutMs: number
    intervalSeconds: number
    failureThreshold: number
    expectedStatusCode: number
    maxResponseTimeMs: number | null
    isActive: boolean
  }>,
): Promise<MonitorRecord | null> {
  const columns: Record<string, string> = {
    name: 'name',
    description: 'description',
    url: 'url',
    method: 'method',
    timeoutMs: 'timeoutMs',
    intervalSeconds: 'intervalSeconds',
    failureThreshold: 'failureThreshold',
    expectedStatusCode: 'expectedStatusCode',
    maxResponseTimeMs: 'maxResponseTimeMs',
  }

  const assignments: string[] = []
  const values: unknown[] = []

  for (const [key, column] of Object.entries(columns)) {
    if (!(key in patch)) continue
    values.push((patch as Record<string, unknown>)[key])
    assignments.push(`"${column}" = $${values.length}`)
  }

  // Pausing keeps the last verdict; resuming clears it, because the monitor has
  // not been checked while paused and its next result decides the state again.
  if ('isActive' in patch) {
    values.push(Boolean(patch.isActive))
    const index = values.length
    assignments.push(`"isActive" = $${index}`)
    assignments.push(`"nextCheckAt" = now()`)
    assignments.push(
      `"currentStatus" = case when $${index} then (case when "currentStatus" = 'paused' then 'pending' else "currentStatus" end) else 'paused' end`,
    )
  }

  if (assignments.length === 0) return getMonitor(database, monitorId)

  if ('intervalSeconds' in patch) assignments.push(`"nextCheckAt" = now()`)
  assignments.push('"updatedAt" = now()')

  values.push(monitorId)
  const result = await database.query(
    `update "Monitor" set ${assignments.join(', ')} where "_id" = $${values.length} returning *`,
    values,
  )

  const row = result.rows[0] as Record<string, unknown> | undefined
  return row ? mapMonitor(row) : null
}

export async function deleteMonitor(database: Database, monitorId: string): Promise<void> {
  await database.query('delete from "Monitor" where "_id" = $1', [monitorId])
}

export async function dueMonitors(database: Database, limit: number): Promise<MonitorRecord[]> {
  const result = await database.query(
    `select * from "Monitor"
      where "isActive" and "nextCheckAt" <= now()
      order by "nextCheckAt"
      limit $1`,
    [limit],
  )

  return result.rows.map((row) => mapMonitor(row as Record<string, unknown>))
}

export async function recentStatuses(
  database: Database,
  monitorId: string,
  limit: number,
): Promise<MonitorStatusRecord[]> {
  const result = await database.query(
    'select * from "MonitorStatus" where "monitorId" = $1 order by "checkedAt" desc limit $2',
    [monitorId, limit],
  )

  return result.rows.map((row) => {
    const record = row as Record<string, unknown>
    return {
      id: String(record._id),
      monitorId: String(record.monitorId),
      status: record.status as MonitorStatusRecord['status'],
      responseCode: record.responseCode === null ? null : Number(record.responseCode),
      responseTimeMs: record.responseTimeMs === null ? null : Number(record.responseTimeMs),
      errorMessage: record.errorMessage === null ? null : String(record.errorMessage),
      checkedAt: iso(record.checkedAt) as string,
    }
  })
}

export async function listIncidents(
  database: Database,
  projectId: string,
  limit = 50,
): Promise<IncidentRecord[]> {
  const result = await database.query(
    'select * from "Incident" where "projectId" = $1 order by "createdAt" desc limit $2',
    [projectId, limit],
  )

  return result.rows.map((row) => mapIncident(row as Record<string, unknown>))
}

export async function openIncidentFor(
  database: Database,
  monitorId: string,
): Promise<IncidentRecord | null> {
  const result = await database.query(
    `select * from "Incident"
      where "monitorId" = $1 and "currentState" <> 'Resolved'
      order by "createdAt" desc limit 1`,
    [monitorId],
  )

  const row = result.rows[0] as Record<string, unknown> | undefined
  return row ? mapIncident(row) : null
}

export async function createMonitorDownIncident(
  database: Database,
  monitor: MonitorRecord,
  failures: number,
): Promise<IncidentRecord> {
  const result = await database.query(
    `insert into "Incident"
       ("projectId", "monitorId", "title", "description", "incidentType", "severity", "currentState", "autoCreated")
     values ($1, $2, $3, $4, 'Monitor Down', 'Critical', 'Created', true)
     returning *`,
    [
      monitor.projectId,
      monitor.id,
      `${monitor.name} is down`,
      `${monitor.url} failed ${failures} consecutive checks (threshold ${monitor.failureThreshold}).`,
    ],
  )

  return mapIncident(result.rows[0] as Record<string, unknown>)
}

export async function resolveOpenIncidentFor(database: Database, monitorId: string): Promise<IncidentRecord | null> {
  const result = await database.query(
    `update "Incident"
        set "currentState" = 'Resolved', "resolvedAt" = now()
      where "monitorId" = $1 and "currentState" <> 'Resolved'
      returning *`,
    [monitorId],
  )

  const row = result.rows[0] as Record<string, unknown> | undefined
  return row ? mapIncident(row) : null
}

export async function setIncidentState(
  database: Database,
  incidentId: string,
  projectId: string,
  state: 'Acknowledged' | 'Resolved',
): Promise<IncidentRecord | null> {
  const result = await database.query(
    `update "Incident"
        set "currentState" = $1,
            "acknowledgedAt" = case when $1 = 'Acknowledged' then now() else "acknowledgedAt" end,
            "resolvedAt" = case when $1 = 'Resolved' then now() else "resolvedAt" end
      where "_id" = $2 and "projectId" = $3
      returning *`,
    [state, incidentId, projectId],
  )

  const row = result.rows[0] as Record<string, unknown> | undefined
  return row ? mapIncident(row) : null
}

export async function listStatusPages(database: Database, projectId: string): Promise<StatusPageRecord[]> {
  const pages = await database.query('select * from "StatusPage" where "projectId" = $1 order by "createdAt"', [
    projectId,
  ])

  const records: StatusPageRecord[] = []

  for (const page of pages.rows as Record<string, unknown>[]) {
    const members = await database.query(
      `select m."_id", coalesce(nullif(spm."displayName", ''), m."name") as label
         from "StatusPageMonitor" spm
         join "Monitor" m on m."_id" = spm."monitorId"
        where spm."statusPageId" = $1
        order by spm."sortOrder", m."createdAt"`,
      [String(page._id)],
    )

    records.push({
      id: String(page._id),
      projectId: String(page.projectId),
      name: String(page.name),
      slug: String(page.slug),
      description: String(page.description ?? ''),
      isPublic: Boolean(page.isPublic),
      createdAt: iso(page.createdAt) as string,
      updatedAt: iso(page.updatedAt) as string,
      monitors: (members.rows as Record<string, unknown>[]).map((row) => ({
        id: String(row._id),
        displayName: String(row.label),
      })),
    })
  }

  return records
}

export async function createStatusPage(
  database: Database,
  input: { projectId: string; name: string; slug: string; description: string; isPublic: boolean },
): Promise<StatusPageRecord> {
  const result = await database.query(
    `insert into "StatusPage" ("projectId", "name", "slug", "description", "isPublic")
     values ($1, $2, $3, $4, $5) returning *`,
    [input.projectId, input.name, input.slug, input.description, input.isPublic],
  )

  const row = result.rows[0] as Record<string, unknown>
  return {
    id: String(row._id),
    projectId: String(row.projectId),
    name: String(row.name),
    slug: String(row.slug),
    description: String(row.description ?? ''),
    isPublic: Boolean(row.isPublic),
    createdAt: iso(row.createdAt) as string,
    updatedAt: iso(row.updatedAt) as string,
    monitors: [],
  }
}

export async function deleteStatusPage(
  database: Database,
  statusPageId: string,
  projectId: string,
): Promise<void> {
  await database.query('delete from "StatusPage" where "_id" = $1 and "projectId" = $2', [
    statusPageId,
    projectId,
  ])
}

export async function setStatusPageMonitors(
  database: Database,
  statusPageId: string,
  projectId: string,
  monitorIds: string[],
): Promise<boolean> {
  const owned = await database.query('select "_id" from "StatusPage" where "_id" = $1 and "projectId" = $2', [
    statusPageId,
    projectId,
  ])

  if (owned.rows.length === 0) return false

  await database.transaction(async (transaction) => {
    await transaction.query('delete from "StatusPageMonitor" where "statusPageId" = $1', [statusPageId])

    for (const [index, monitorId] of monitorIds.entries()) {
      await transaction.query(
        `insert into "StatusPageMonitor" ("statusPageId", "monitorId", "sortOrder")
         select $1, m."_id", $3 from "Monitor" m
          where m."_id" = $2 and m."projectId" = $4
         on conflict do nothing`,
        [statusPageId, monitorId, index, projectId],
      )
    }

    await transaction.query('update "StatusPage" set "updatedAt" = now() where "_id" = $1', [statusPageId])
  })

  return true
}

export async function publicStatusPage(
  database: Database,
  slug: string,
): Promise<{ page: StatusPageRecord; monitors: MonitorRecord[] } | null> {
  const result = await database.query('select * from "StatusPage" where "slug" = $1 and "isPublic"', [slug])
  const page = result.rows[0] as Record<string, unknown> | undefined
  if (!page) return null

  const members = await database.query(
    `select m.*, spm."sortOrder"
       from "StatusPageMonitor" spm
       join "Monitor" m on m."_id" = spm."monitorId"
      where spm."statusPageId" = $1
      order by spm."sortOrder", m."createdAt"`,
    [String(page._id)],
  )

  return {
    page: {
      id: String(page._id),
      projectId: String(page.projectId),
      name: String(page.name),
      slug: String(page.slug),
      description: String(page.description ?? ''),
      isPublic: Boolean(page.isPublic),
      createdAt: iso(page.createdAt) as string,
      updatedAt: iso(page.updatedAt) as string,
      monitors: [],
    },
    monitors: (members.rows as Record<string, unknown>[]).map(mapMonitor),
  }
}

/* --------------------------------------------------------------- settings */

/**
 * Preferences the app remembers per project. They are ordinary rows, so they
 * survive a restart the same way monitors do, and every default that a monitor
 * form shows comes from here rather than from a hard-coded literal.
 */
export interface SettingsRecord {
  timeZone: string
  defaultIntervalSeconds: number
  defaultFailureThreshold: number
  statusPageShowTrend: boolean
}

export const DEFAULT_SETTINGS: SettingsRecord = {
  timeZone: 'Asia/Shanghai',
  defaultIntervalSeconds: 60,
  defaultFailureThreshold: 3,
  statusPageShowTrend: true,
}

export const SETTINGS_KEYS = Object.keys(DEFAULT_SETTINGS) as (keyof SettingsRecord)[]

export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    return true
  } catch {
    return false
  }
}

export async function getSettings(database: Database, projectId: string): Promise<SettingsRecord> {
  const result = await database.query<{ key: string; value: unknown }>(
    'select "key", "value" from "ProjectSetting" where "projectId" = $1',
    [projectId],
  )

  const settings: SettingsRecord = { ...DEFAULT_SETTINGS }

  for (const row of result.rows) {
    const key = row.key as keyof SettingsRecord
    if (!(key in DEFAULT_SETTINGS)) continue

    // jsonb arrives already decoded: a JSON string becomes a JS string, numbers
    // and booleans keep their type. Comparing against the default's type is
    // enough to reject a row that no longer matches the setting's shape.
    if (typeof row.value !== typeof DEFAULT_SETTINGS[key]) continue

    Object.assign(settings, { [key]: row.value })
  }

  return settings
}

export async function updateSettings(
  database: Database,
  projectId: string,
  patch: Partial<SettingsRecord>,
): Promise<SettingsRecord> {
  for (const [key, value] of Object.entries(patch)) {
    if (!(key in DEFAULT_SETTINGS) || value === undefined) continue

    await database.query(
      `insert into "ProjectSetting" ("projectId", "key", "value")
       values ($1, $2, $3::jsonb)
       on conflict ("projectId", "key") do update
         set "value" = excluded."value", "updatedAt" = now()`,
      [projectId, key, JSON.stringify(value)],
    )
  }

  return getSettings(database, projectId)
}

export async function countRows(database: Database): Promise<Record<string, number>> {
  const tables = ['User', 'Project', 'Monitor', 'MonitorStatus', 'Incident', 'StatusPage']
  const counts: Record<string, number> = {}

  for (const table of tables) {
    const result = await database.query<{ n: number }>(`select count(*)::int as n from "${table}"`)
    counts[table] = result.rows[0]?.n ?? 0
  }

  return counts
}
