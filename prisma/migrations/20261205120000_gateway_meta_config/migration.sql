-- Gateway meta config pushed encrypted over MQTT.
--
-- Wi-Fi is per board; the broker address/credentials come from the server env
-- (same for all gateways) and are not stored here. `wifiPassword` is write-only
-- in the API and never returned to clients.
ALTER TABLE "MCU"
  ADD COLUMN "wifiSsid"            TEXT,
  ADD COLUMN "wifiPassword"        TEXT,
  ADD COLUMN "metaVersion"         INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "reportedMetaVersion" INTEGER;
