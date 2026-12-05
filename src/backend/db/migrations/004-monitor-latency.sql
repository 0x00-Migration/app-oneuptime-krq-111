-- Optional response-time ceiling for HTTP monitors. Upstream OneUptime
-- reports a check's response time but only ever fails the check on the
-- status code or a transport error (a slow answer is retried, not marked
-- down); its SLO latency thresholds are rolling-window attainment metrics
-- layered on top, not a per-check verdict. This column lets a monitor fail
-- the check outright when the answer is slower than the ceiling, so a
-- "still 200 but crawling" service produces an incident like any other.
-- NULL means no ceiling, which keeps every existing monitor unchanged.

alter table "Monitor" add column if not exists "maxResponseTimeMs" integer;

alter table "Monitor" add constraint "Monitor_maxResponseTime"
  check ("maxResponseTimeMs" is null or "maxResponseTimeMs" between 1 and 60000);
