-- Persistent replay cache for mesh frames (survives worker restarts).
-- Detects duplicate ESP-NOW frames even after worker restart or MQTT redelivery.
-- Keyed by (fieldId, mcuId, counter) where mcuId is the meshId as string.
CREATE TABLE "MeshFrameReplay" (
  "id"        TEXT NOT NULL,
  "fieldId"   TEXT NOT NULL,
  "mcuId"     TEXT NOT NULL,
  "counter"   INTEGER NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT "MeshFrameReplay_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MeshFrameReplay_fieldId_mcuId_counter_key"
  ON "MeshFrameReplay"("fieldId", "mcuId", "counter");

CREATE INDEX "MeshFrameReplay_createdAt_idx"
  ON "MeshFrameReplay"("createdAt");