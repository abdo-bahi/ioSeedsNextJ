-- Least-privilege database role for the MQTT worker.
--
-- The worker parses untrusted MQTT payloads, so it must never run as the application
-- role. This role can read device metadata, append telemetry / logs, and update only
-- the columns the worker actually maintains. It cannot read or write auth tables,
-- audit logs, users' credentials, or run DDL.
--
-- Normally you do NOT run this by hand: the `db-worker-init` compose service
-- runs it automatically after Postgres is healthy, using WORKER_DB_USER and
-- WORKER_DB_PASSWORD from .env. To run it manually, as the database owner:
--   psql "$DATABASE_URL" -v worker_user=ioseeds_worker -v worker_password="change-me" \
--     -f docker/postgres/worker-role.sql
--
-- Then set in .env (and nowhere in git):
--   WORKER_DB_USER=ioseeds_worker
--   WORKER_DB_PASSWORD=change-me
-- The worker derives WORKER_DATABASE_URL from them, or you can set it explicitly:
--   WORKER_DATABASE_URL=postgresql://ioseeds_worker:change-me@localhost:5432/<db>?schema=public
--
-- Re-running is safe: grants are idempotent.

\set ON_ERROR_STOP on

-- Default the role name when the caller did not pass -v worker_user=...
\if :{?worker_user}
\else
  \set worker_user ioseeds_worker
\endif

-- Create the role if it does not exist.
SELECT format('CREATE ROLE %I LOGIN', :'worker_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'worker_user')
\gexec

ALTER ROLE :"worker_user" LOGIN PASSWORD :'worker_password';

-- Connect to this database only.
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), :'worker_user')
\gexec

GRANT USAGE ON SCHEMA public TO :"worker_user";

-- ── Read: device metadata needed to route a frame / send a notification ──
-- NOTE: Prisma returns the written row (`INSERT/UPDATE ... RETURNING`), which
-- requires SELECT on the returned columns too. So tables the worker only
-- appends to are listed here as well; they hold no credentials.
GRANT SELECT ON
  "MCU",
  "Sensor",
  "SensorType",
  "Actuator",
  "ActuatorType",
  "IrrigationField",
  "FarmingUnit",
  "MeshPairingWindow",
  "Actions",
  "RoleMember",
  "NotificationPreference",
  "Notification",
  "DeviceConnectionLog",
  "EnvironmentData",
  "Threshold",
  "Schedule"
TO :"worker_user";

-- Only the two columns notify() needs from a user (never the password/session fields).
GRANT SELECT (id, email) ON "user" TO :"worker_user";

-- ── Append: telemetry, connectivity log, notifications ──
GRANT INSERT ON
  "EnvironmentData",
  "DeviceConnectionLog",
  "Notification",
  "NotificationPreference",
  "Actions"
TO :"worker_user";

-- ── Update: only the columns the worker owns ──
GRANT UPDATE (
  status,
  "lastSeenAt",
  "batteryPercent",
  "macAddress",
  "configVersion",
  "reportedConfigVersion",
  "reportedMetaVersion",
  "updatedAt"
) ON "MCU" TO :"worker_user";

GRANT UPDATE ("lastSeenAt", "batteryPercent") ON "Sensor" TO :"worker_user";

GRANT UPDATE (
  "targetState",
  "toggleStartedAt",
  "lastSeenAt",
  "batteryPercent"
) ON "Actuator" TO :"worker_user";

GRANT UPDATE ("cmdStatus", "ackedAt", "meshAttempts", "sentAt") ON "Actions" TO :"worker_user";

GRANT UPDATE ("pairedAt", "pairedMac", "pairedMcuId") ON "MeshPairingWindow" TO :"worker_user";

-- Make the intended boundary explicit.
REVOKE ALL ON "AuditLog" FROM :"worker_user";
REVOKE ALL ON "session" FROM :"worker_user";
REVOKE ALL ON "account" FROM :"worker_user";
REVOKE ALL ON "verification" FROM :"worker_user";
