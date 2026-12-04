-- Turn EnvironmentData into a TimescaleDB hypertable.
--
-- Hypertables partition on a time column. TimescaleDB requires every unique
-- constraint/index to include that column, so the primary key becomes
-- (id, createdAt). The application never looks a reading up by `id` alone, so
-- this does not change any query.
CREATE EXTENSION IF NOT EXISTS timescaledb;

ALTER TABLE "EnvironmentData" DROP CONSTRAINT "EnvironmentData_pkey";
ALTER TABLE "EnvironmentData"
  ADD CONSTRAINT "EnvironmentData_pkey" PRIMARY KEY ("id", "createdAt");

-- Existing rows are migrated into 7-day chunks.
SELECT create_hypertable(
  '"EnvironmentData"',
  'createdAt',
  chunk_time_interval => INTERVAL '7 days',
  migrate_data        => true
);

-- Per-sensor history / last-reading queries.
CREATE INDEX "EnvironmentData_fk_sensor_createdAt_idx"
  ON "EnvironmentData" ("fk_sensor", "createdAt");

-- Keep one year of raw readings. Change or drop this policy if you need more:
--   SELECT alter_retention_policy('"EnvironmentData"', INTERVAL '730 days');
--   SELECT remove_retention_policy('"EnvironmentData"');
SELECT add_retention_policy('"EnvironmentData"', INTERVAL '365 days');
