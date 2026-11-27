-- Mesh v2:
--   * pairing is field-wide (gateway, sensor node and actuator node share it)
--   * every node repeats: the RELAY/LEAF role disappears
--   * the gateway is an MCU (isGateway) with its own hop limit
--   * sensors get a short wire ID + hardware pin; the SensorType carries the driver
--   * reports carry { sensorId, value/rawValue } instead of fixed soil/temperature

-- CreateEnum
CREATE TYPE "MeshSensorDriver" AS ENUM ('ANALOG', 'DHT_TEMP', 'DHT_HUMIDITY');

-- IrrigationField: pairing duration replaces the field-wide hop limit
ALTER TABLE "IrrigationField" ADD COLUMN     "pairingMaxSeconds" INTEGER NOT NULL DEFAULT 1800;
ALTER TABLE "IrrigationField" DROP COLUMN "meshMaxHops";

-- MCU: gateway flag + per-gateway hop limit; roles are gone
ALTER TABLE "MCU" ADD COLUMN     "isGateway" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "maxHops" INTEGER NOT NULL DEFAULT 4;
ALTER TABLE "MCU" DROP COLUMN "meshRole";
DROP TYPE "MeshRole";

-- Pairing windows are per field, not per meshId
ALTER TABLE "MeshPairingWindow" DROP COLUMN "meshId";
ALTER TABLE "MeshPairingWindow" ADD COLUMN     "allowReplace" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "pairedMcuId" TEXT;

-- SensorType: the driver is data, not a hardcoded worker/SensorType name list
ALTER TABLE "SensorType" ADD COLUMN     "meshDriver" "MeshSensorDriver" NOT NULL DEFAULT 'ANALOG';
UPDATE "SensorType" SET "meshDriver" = 'DHT_TEMP'     WHERE "name" = 'temperature';
UPDATE "SensorType" SET "meshDriver" = 'DHT_HUMIDITY' WHERE "name" = 'humidity';

-- Sensor: short wire ID + pin
ALTER TABLE "Sensor" ADD COLUMN     "meshSensorId" INTEGER,
ADD COLUMN     "meshPin" INTEGER;

-- Give existing sensors a stable slot (1..n per MCU) and the pin used by the
-- current sketches. New rows get their slot from sensor.create.
UPDATE "Sensor" AS s
SET "meshSensorId" = x.rn
FROM (
  SELECT "id", row_number() OVER (PARTITION BY "fk_mcu" ORDER BY "createdAt") AS rn
  FROM "Sensor"
  WHERE "fk_mcu" IS NOT NULL
) AS x
WHERE s."id" = x."id";

UPDATE "Sensor" SET "meshPin" = 22 WHERE "fk_sensorType" IN ('temperature', 'humidity');
UPDATE "Sensor" SET "meshPin" = 32 WHERE "meshPin" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "Sensor_fk_mcu_meshSensorId_key" ON "Sensor"("fk_mcu", "meshSensorId");

-- Actuator: short wire ID + GPIO pin (mirrors the sensor slot).
ALTER TABLE "Actuator" ADD COLUMN "meshActuatorId" INTEGER,
ADD COLUMN "meshPin" INTEGER;

UPDATE "Actuator" AS a
SET "meshActuatorId" = x.rn
FROM (
  SELECT "id", row_number() OVER (PARTITION BY "fk_mcu" ORDER BY "createdAt") AS rn
  FROM "Actuator"
  WHERE "fk_mcu" IS NOT NULL
) AS x
WHERE a."id" = x."id";

UPDATE "Actuator" SET "meshPin" = 25 WHERE "meshPin" IS NULL;

CREATE UNIQUE INDEX "Actuator_fk_mcu_meshActuatorId_key" ON "Actuator"("fk_mcu", "meshActuatorId");
