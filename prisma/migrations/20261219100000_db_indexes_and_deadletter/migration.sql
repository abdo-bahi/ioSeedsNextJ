-- Add missing indexes on hot query paths + MeshFrameDeadLetter table

-- 1. Sensor indexes for mesh lookups (already has unique indexes, adding non-unique for query planner)
CREATE INDEX IF NOT EXISTS "Sensor_fk_mcu_meshSensorId_idx" ON "Sensor"("fk_mcu", "meshSensorId");
CREATE INDEX IF NOT EXISTS "Sensor_fk_mcu_isActive_idx" ON "Sensor"("fk_mcu", "isActive");

-- 2. Actuator indexes for mesh lookups
CREATE INDEX IF NOT EXISTS "Actuator_fk_mcu_meshActuatorId_idx" ON "Actuator"("fk_mcu", "meshActuatorId");
CREATE INDEX IF NOT EXISTS "Actuator_fk_mcu_isActive_idx" ON "Actuator"("fk_mcu", "isActive");

-- 3. MeshFrameDeadLetter table for failed frame inspection/replay
CREATE TABLE "MeshFrameDeadLetter" (
  "id"           TEXT NOT NULL,
  "fieldId"      TEXT NOT NULL,
  "mcuId"        TEXT NOT NULL,
  "counter"      INTEGER NOT NULL,
  "payload"      JSONB NOT NULL,
  "error"        TEXT NOT NULL,
  "attempts"     INTEGER NOT NULL DEFAULT 0,
  "createdAt"    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  "lastAttempt"  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "MeshFrameDeadLetter_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MeshFrameDeadLetter_fieldId_mcuId_counter_idx" ON "MeshFrameDeadLetter"("fieldId", "mcuId", "counter");
CREATE INDEX "MeshFrameDeadLetter_createdAt_idx" ON "MeshFrameDeadLetter"("createdAt");
CREATE INDEX "MeshFrameDeadLetter_attempts_idx" ON "MeshFrameDeadLetter"("attempts");