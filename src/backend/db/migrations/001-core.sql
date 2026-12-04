-- Core schema, mirroring the entities of OneUptime 18.3.0 that the four core
-- flows touch: User, Project, Monitor, MonitorStatus, Incident and Session.
-- Table and column names keep OneUptime's PascalCase convention so that the
-- upstream API payloads map one to one.

create table if not exists "User" (
  "_id" uuid primary key default gen_random_uuid(),
  "email" text not null unique,
  "name" text not null,
  "passwordHash" text not null,
  "isRoot" boolean not null default false,
  "createdAt" timestamptz not null default now(),
  "lastLoginAt" timestamptz
);

create table if not exists "Session" (
  "_id" uuid primary key default gen_random_uuid(),
  "tokenHash" text not null unique,
  "userId" uuid not null references "User" ("_id") on delete cascade,
  "createdAt" timestamptz not null default now(),
  "expiresAt" timestamptz not null
);

create index if not exists "Session_userId" on "Session" ("userId");

create table if not exists "Project" (
  "_id" uuid primary key default gen_random_uuid(),
  "name" text not null,
  "ownerId" uuid not null references "User" ("_id") on delete cascade,
  "createdAt" timestamptz not null default now()
);

create index if not exists "Project_ownerId" on "Project" ("ownerId");

create table if not exists "Monitor" (
  "_id" uuid primary key default gen_random_uuid(),
  "projectId" uuid not null references "Project" ("_id") on delete cascade,
  "name" text not null,
  "description" text not null default '',
  "monitorType" text not null default 'HTTP',
  "url" text not null,
  "method" text not null default 'GET',
  "timeoutMs" integer not null default 10000,
  "intervalSeconds" integer not null default 60,
  "failureThreshold" integer not null default 3,
  "expectedStatusCode" integer not null default 200,
  "isActive" boolean not null default true,
  "currentStatus" text not null default 'pending',
  "consecutiveFailures" integer not null default 0,
  "nextCheckAt" timestamptz not null default now(),
  "lastCheckedAt" timestamptz,
  "lastResponseTimeMs" integer,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "Monitor_monitorType" check ("monitorType" in ('HTTP')),
  constraint "Monitor_currentStatus" check ("currentStatus" in ('pending', 'online', 'offline', 'paused')),
  constraint "Monitor_interval" check ("intervalSeconds" between 15 and 86400),
  constraint "Monitor_timeout" check ("timeoutMs" between 1000 and 60000),
  constraint "Monitor_failureThreshold" check ("failureThreshold" between 1 and 20)
);

create index if not exists "Monitor_projectId" on "Monitor" ("projectId");
create index if not exists "Monitor_due" on "Monitor" ("nextCheckAt") where "isActive";

create table if not exists "MonitorStatus" (
  "_id" uuid primary key default gen_random_uuid(),
  "monitorId" uuid not null references "Monitor" ("_id") on delete cascade,
  "status" text not null,
  "responseCode" integer,
  "responseTimeMs" integer,
  "errorMessage" text,
  "checkedAt" timestamptz not null default now(),
  constraint "MonitorStatus_status" check ("status" in ('online', 'offline'))
);

create index if not exists "MonitorStatus_monitorId_checkedAt"
  on "MonitorStatus" ("monitorId", "checkedAt" desc);

create table if not exists "Incident" (
  "_id" uuid primary key default gen_random_uuid(),
  "projectId" uuid not null references "Project" ("_id") on delete cascade,
  "monitorId" uuid references "Monitor" ("_id") on delete set null,
  "title" text not null,
  "description" text not null default '',
  "incidentType" text not null default 'Monitor Down',
  "severity" text not null default 'Critical',
  "currentState" text not null default 'Created',
  "autoCreated" boolean not null default true,
  "createdAt" timestamptz not null default now(),
  "acknowledgedAt" timestamptz,
  "resolvedAt" timestamptz,
  constraint "Incident_currentState" check ("currentState" in ('Created', 'Acknowledged', 'Resolved'))
);

create index if not exists "Incident_projectId_createdAt" on "Incident" ("projectId", "createdAt" desc);

-- One open incident per monitor, which is what OneUptime's monitor-down rule
-- enforces before it creates the next one.
create unique index if not exists "Incident_one_open_per_monitor"
  on "Incident" ("monitorId") where "currentState" <> 'Resolved';
