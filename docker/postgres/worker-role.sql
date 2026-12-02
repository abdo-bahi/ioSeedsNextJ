-- Least-privilege database role for the MQTT worker.
--
-- The worker parses untrusted MQTT payloads, so it must never run as the application
-- role. This role can read device metadata, append telemetry / logs, and update only
-- the columns the worker actually maintains. It cannot read or write auth tables,
-- audit logs, users' credentials, or run DDL.
--
-- Run once, as the database owner:
--   psql "$DATABASE_URL" -v worker_password="'change-me'" -f docker/postgres/worker-role.sql
--
-- Then set in .env (and nowhere in git):
--   WORKER_DATABASE_URL=postgresql://ioseeds_worker:change-me@localhost:5432/<db>?schema=public
--
-- Re-running is safe: grants are idempotent.

\set ON_ERROR_STOP on

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ioseeds_worker') THEN
    CREATE ROLE ioseeds_worker LOGIN;
  END IF;
END
$$;

ALTER ROLE ioseeds_worker LOGIN PASSWORD :'worker_password';

-- Connect to this database only.
SELECT format('GRANT CONNECT ON DATABASE %I TO ioseeds_worker', current_database())
\gexec

GRANT USAGE ON SCHEMA public TO ioseeds_worker;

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
  "EnvironmentData"
TO ioseeds_worker;

-- Only the two columns notify() needs from a user (never the password/session fields).
GRANT SELECT (id, email) ON "user" TO ioseeds_worker;

-- ── Append: telemetry, connectivity log, notifications ──
GRANT INSERT ON
  "EnvironmentData",
  "DeviceConnectionLog",
  "Notification",
  "NotificationPreference",
  "Actions"
TO ioseeds_worker;

-- ── Update: only the columns the worker owns ──
GRANT UPDATE (
  status,
  "lastSeenAt",
  "batteryPercent",
  "macAddress",
  "configVersion",
  "reportedConfigVersion",
  "updatedAt"
) ON "MCU" TO ioseeds_worker;

GRANT UPDATE ("lastSeenAt", "batteryPercent") ON "Sensor" TO ioseeds_worker;

GRANT UPDATE (
  "targetState",
  "toggleStartedAt",
  "lastSeenAt",
  "batteryPercent"
) ON "Actuator" TO ioseeds_worker;

GRANT UPDATE ("cmdStatus", "ackedAt", "meshAttempts", "sentAt") ON "Actions" TO ioseeds_worker;

GRANT UPDATE ("pairedAt", "pairedMac", "pairedMcuId") ON "MeshPairingWindow" TO ioseeds_worker;

-- Make the intended boundary explicit.
REVOKE ALL ON "AuditLog" FROM ioseeds_worker;
REVOKE ALL ON "session" FROM ioseeds_worker;
REVOKE ALL ON "account" FROM ioseeds_worker;
REVOKE ALL ON "verification" FROM ioseeds_worker;
REVOKE ALL ON "Threshold" FROM ioseeds_worker;
