-- Status pages: an owner-visible page that groups monitors and a public view
-- anyone with the link can open, the two halves of OneUptime's StatusPage and
-- StatusPageGroup entities that the core flow needs.

create table if not exists "StatusPage" (
  "_id" uuid primary key default gen_random_uuid(),
  "projectId" uuid not null references "Project" ("_id") on delete cascade,
  "name" text not null,
  "slug" text not null unique,
  "description" text not null default '',
  "isPublic" boolean not null default true,
  "createdAt" timestamptz not null default now(),
  "updatedAt" timestamptz not null default now(),
  constraint "StatusPage_slug" check ("slug" ~ '^[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?$')
);

create table if not exists "StatusPageMonitor" (
  "_id" uuid primary key default gen_random_uuid(),
  "statusPageId" uuid not null references "StatusPage" ("_id") on delete cascade,
  "monitorId" uuid not null references "Monitor" ("_id") on delete cascade,
  "displayName" text not null default '',
  "sortOrder" integer not null default 0,
  constraint "StatusPageMonitor_unique" unique ("statusPageId", "monitorId")
);

create index if not exists "StatusPageMonitor_page" on "StatusPageMonitor" ("statusPageId", "sortOrder");
