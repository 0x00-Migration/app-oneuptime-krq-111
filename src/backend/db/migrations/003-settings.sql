-- Project settings. Upstream keeps these on the project's own row plus a
-- separate "ProjectSetting" table; a key/value table is enough here and keeps
-- every new preference a one-line change instead of a migration.

create table if not exists "ProjectSetting" (
  "_id" uuid primary key default gen_random_uuid(),
  "projectId" uuid not null references "Project" ("_id") on delete cascade,
  "key" text not null,
  "value" jsonb not null,
  "updatedAt" timestamptz not null default now(),
  constraint "ProjectSetting_unique" unique ("projectId", "key")
);
