-- Move gateway meta config from MCU to IrrigationField (per field, not per MCU)
-- Add gatewayMcu relation to IrrigationField

-- 1. Add new columns to IrrigationField
ALTER TABLE "IrrigationField"
  ADD COLUMN "gatewayWifiSsid"             TEXT,
  ADD COLUMN "gatewayWifiPassword"         TEXT,
  ADD COLUMN "gatewayMetaVersion"          INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "gatewayReportedMetaVersion"  INTEGER,
  ADD COLUMN "gatewayMcuId"                TEXT;

-- 2. Migrate data: for each field, copy meta from its gateway MCU (isGateway=true)
UPDATE "IrrigationField" f
SET
  "gatewayWifiSsid"            = m."wifiSsid",
  "gatewayWifiPassword"        = m."wifiPassword",
  "gatewayMetaVersion"         = m."metaVersion",
  "gatewayReportedMetaVersion" = m."reportedMetaVersion",
  "gatewayMcuId"               = m."id"
FROM "MCU" m
WHERE m."fk_irrigationField" = f."id"
  AND m."isGateway" = true
  AND m."isActive" = true;

-- 3. Add unique index on gatewayMcuId (one gateway per field, one field per gateway)
CREATE UNIQUE INDEX "IrrigationField_gatewayMcuId_key"
  ON "IrrigationField"("gatewayMcuId")
  WHERE "gatewayMcuId" IS NOT NULL;

-- 4. Add foreign key for gatewayMcuId
ALTER TABLE "IrrigationField"
  ADD CONSTRAINT "IrrigationField_gatewayMcuId_fkey"
  FOREIGN KEY ("gatewayMcuId") REFERENCES "MCU"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- 5. Remove old meta columns from MCU
ALTER TABLE "MCU"
  DROP COLUMN "wifiSsid",
  DROP COLUMN "wifiPassword",
  DROP COLUMN "metaVersion",
  DROP COLUMN "reportedMetaVersion";