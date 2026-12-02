# IOSeeds field mesh — firmware + server wiring

ESP-NOW managed flooding between field nodes and one gateway, bridged to MQTT.
This folder holds the three sketches; the shared library is in `library/IoSeedsMesh`.

> **Not compiled here.** There is no `arduino-cli` or Arduino IDE in this
> environment, so the sketches have been reviewed by hand only. The TypeScript
> side passes `tsc --noEmit`, the Prisma schema validates and the client was
> regenerated, but the migration has not been applied to a database (Docker was
> not running).

## Layout

```
firmware/mesh/
  library/IoSeedsMesh/          shared mesh layer (also copied to Documents/Arduino/libraries)
  ESP32_Gateway/ESP32_Gateway.ino
  ESP32_SensorNode/ESP32_SensorNode.ino
  ESP32_ActuatorNode/ESP32_ActuatorNode.ino
```

The library was already copied to
`C:\Users\pc.custom\Documents\Arduino\libraries\IoSeedsMesh`.
If you edit the repo copy, copy it again (or edit the installed copy).

## Model (v2)

- **One `MCU` row = one radio node.** The field gateway is an MCU with
  `isGateway = true` and no `meshId`. Sensors and actuators are logical children
  of an MCU.
- **Every paired node repeats.** There is no RELAY/LEAF role any more and no
  `setRole()`; a sleeping node simply does nothing while asleep.
- **Pairing is field-wide.** One `MeshPairingWindow` covers the whole field and
  is shared by gateways, sensor nodes and actuator nodes. Any active MCU of the
  field that sends `PAIR_REQ` inside the window binds its MAC. Replacing a board
  needs `replace: true` on the window.
- **Limits**: hop limit is `MCU.maxHops` on the gateway (1..8); the maximum
  pairing duration is `IrrigationField.pairingMaxSeconds` (60..1800 s).
- **Sensors are data, not names.** `SensorType.meshDriver` is `ANALOG`,
  `DHT_TEMP` or `DHT_HUMIDITY`; `Sensor.meshSensorId` (1..255, unique per MCU)
  is the wire ID and `Sensor.meshPin` the GPIO. CONFIG tells the node what to
  read; REPORT sends one item per sensor. The worker resolves each ID and applies
  the calibration stored on the sensor row.

## Library changes in v0.3.0

| Change | Why |
|---|---|
| `beginGateway(onMessage)` / `beginNode(id, ch, onMessage)` | the two roles are structurally different; no runtime role switching |
| removed `Role`, `ROLE_RELAY`, `ROLE_LEAF`, `setRole()` | every paired node repeats |
| `ConfigPayload` carries `{version, sensorCount, intervalSec, sensors[{id,driver,pin}]}` | one CONFIG describes a whole MCU |
| `ReportPayload` carries `{cfgVersion, count, items[{id,flags,value,raw}]}` | generic, no hardcoded soil/temperature |
| `HelloPayload` drops `role` | nothing to negotiate |
| `WiFi.STA.started()` → `WiFi.disconnect(false)` + delay | `started()` does not exist in core 3.3.12 |
| `esp_wifi_set_ps(WIFI_PS_NONE)`; nodes drop stored AP credentials | modem sleep/auto-join would miss frames or change channel |

Frames are small and fixed: `Header` 14 B, `ConfigPayload` 28 B,
`PairOkPayload` 34 B, `ReportPayload` 50 B (max 8 sensors per node).

## Before flashing

Each node needs a numeric ID **and its own API key**; everything else comes from
the server. The key is shown once when the MCU is created (or regenerated) in the
app — copy it before closing the dialog.

| Sketch | Setting | Notes |
|---|---|---|
| all nodes | `NODE_ID` | 1..65534, unique in the field, must equal `MCU.meshId` in the DB |
| all nodes | `DEVICE_API_KEY` | **that MCU's** 64-hex key; signs every frame (HMAC) |
| all nodes | `DEFAULT_CHANNEL` | first channel to try; the node finds the gateway itself |
| all nodes | `SKIP_PAIRING` | `true` for first bench tests, `false` for real pairing |
| sensor | `DEFAULT_SENSORS` | fallback until CONFIG arrives: `{id, driver, pin}` entries |
| actuator | `RELAY_PIN`, `RELAY_ACTIVE_LOW` | match your relay wiring |
| gateway | Wi-Fi + MQTT + `FARM_ID` / `FIELD_ID` | must be the field that owns the nodes |
| gateway | `API_KEY` | the **gateway MCU's** own key (also authenticates the MQTT bridge) |

Arduino IDE: ESP32 Dev Module, 4 MB. Libraries needed: `IoSeedsMesh`,
`ArduinoJson` (v6), `PubSubClient`, `DHT sensor library` (Adafruit).

In the app, set each sensor's **wire ID** and **GPIO pin** (Sensors table). The
default sensor node sketch uses id `1` = analog pin `32`, id `2` = DHT
temperature pin `22`; match those to the rows you created, or send a CONFIG from
the app to change them.

## Bring-up order

1. **Gateway alone**, no nodes. Serial should show Wi-Fi joined, `[MESH] started:
   id=0 gateway=1`, and an MQTT connection. `.../mesh/up` stays quiet.
2. **One sensor node** with `SKIP_PAIRING = true`. It finds the channel
   (`[MESH] channel N confirmed`), sends `hello` then `report` every
   `reportIntervalSec`. Check `lastSeenAt` and readings in the UI.
3. **A second node** farther away. Look at `hops` in the gateway's
   `.../mesh/up` JSON: `0` = direct, `1+` = repeated. If a node never arrives,
   raise `maxHops` on the gateway row (1..8) or place a node in between.
4. **Pairing** (real flow):
   - Erase the node flash (the paired flag survives a normal reflash).
   - Set `SKIP_PAIRING = false`, flash.
   - In the app: create the MCU (gateway or node), then press the header
     **"Pair device"** button. That opens one field-wide window (10 min by
     default, capped by the field setting).
   - Power the node. Serial shows `[PAIR] request sent` every ~5 s, then
     `[PAIR] paired`; the gateway prints `[UP] ... pair_req` then
     `[DOWN] pair_ok`.
   - Watch `MCU.macAddress` fill in and `reportedConfigVersion` reach
     `configVersion` (green dot in the table).
5. **Actuator node**: same pairing, then add an actuator row to that MCU and
   toggle it. `Actions.cmdStatus` should go `WAITING → EXECUTED`; if no ACK
   arrives the server retries the same `meshCmdId` (3 transmissions) and marks it
   `FAILED` after roughly 40 s.

## Server side

Apply the migrations, then run the app + worker:

```powershell
npx prisma migrate deploy     # or: npx prisma migrate dev
npx prisma generate           # already run in this workspace
npm run worker                # MQTT worker
npm run dev                   # Next.js
```

Two migrations are involved, in order:

1. `20261123120000_add_mesh_network` — original mesh tables/columns.
2. `20261127120000_mesh_v2_field_pairing` — drops `MeshRole`/`meshRole`/
   `meshMaxHops`, adds `MCU.isGateway/maxHops`,
   `IrrigationField.pairingMaxSeconds`, `MeshPairingWindow.allowReplace/
   pairedMcuId`, `SensorType.meshDriver`, `Sensor.meshSensorId/meshPin`, and
   backfills existing sensors (wire IDs 1..n per MCU, pin 22 for DHT types,
   32 for the rest).

## Topics and payloads

The gateway authenticates the MQTT bridge with **its own** API key. Each node
separately signs its frames with **its own** key, so one node cannot impersonate
another:

```
irrigation/<farmId>/<fieldId>/mesh/up     gateway → server
irrigation/<farmId>/<fieldId>/mesh/down   server  → gateway
```

Every frame header carries an 8-byte tag:
`HMAC-SHA256(version,type,src,dst,counter,len || payload)[0..8]`, keyed with
`SHA256(the source node's API key)`. The server stores that SHA256 only
(`MCU.apiKeyHash`), so it can verify without keeping the raw key. Repeaters relay
the tag untouched.

Gateway → server (`deviceId` is the numeric mesh ID, `counter` is the envelope ID;
`hdr`/`auth`/`raw` are what the source node signed):

```json
{"apiKey":"<gateway key>","deviceId":3,"counter":128,"hops":1,"ttl":3,"type":"report","cfgVersion":1,
 "hdr":"0103000300…","auth":"9f12c4…","raw":"AAAA…",
 "data":[{"sensorId":1,"rawValue":2130},{"sensorId":2,"value":27.8}]}
{"apiKey":"…","deviceId":3,"counter":129,"hops":0,"ttl":4,"type":"hello","mac":"B0:B2:…","cfgVersion":1, "hdr":"…","auth":"…","raw":"…"}
{"apiKey":"…","deviceId":3,"counter":130,"hops":0,"ttl":4,"type":"pair_req","mac":"B0:B2:…","cfgVersion":0, "hdr":"…","auth":"…","raw":"…"}
{"apiKey":"…","deviceId":3,"counter":131,"hops":0,"ttl":4,"type":"ack","forType":"command","refId":17,"result":0, "hdr":"…","auth":"…","raw":"…"}
```

A `report` may also use the object-map form
`"data":{"1":{"rawValue":2130},"2":{"value":27.8}}`. `value` is a physical
value; `rawValue` is the ADC reading. The worker applies `Sensor.rowValueConversion`
when a raw value is present.

Server → gateway:

```json
{"cmd":"network","maxHops":4}
{"cmd":"pairing","open":true,"seconds":600}
{"cmd":"pair_ok","id":3,"mac":"B0:B2:…",
 "cfg":{"version":1,"intervalSec":10,"sensors":[{"id":1,"driver":1,"pin":32},{"id":2,"driver":2,"pin":22}]}}
{"cmd":"config","id":3,
 "cfg":{"version":2,"intervalSec":30,"sensors":[{"id":1,"driver":1,"pin":32}]}}
{"cmd":"command","id":3,"actuatorId":2,"cmdId":17,"action":1}
```

`driver`: `1` ANALOG, `2` DHT_TEMP, `3` DHT_HUMIDITY. `action`: `1` =
open/relay ON, `0` = close/relay OFF. `forType` is an explicit name:
`pair_ok`, `config` or `command`. `refId` is the config version (`config`) or
`cmdId` (`command`). `result` 0 = success.

`network` is published **retained** so a rebooted gateway gets the hop limit
back. Pairing and commands are **not** retained: a retained command would be
executed again after a gateway reboot.

## Reliability rules implemented

- **Message identity**: `(src, counter)`; counters persist in NVS (saved every
  64 messages and resumed after reboot).
- **No rewrites**: repeaters only decrement `ttl` and increment `hops`.
- **Reports/beacons/hellos**: best effort, no ACK.
- **COMMAND / CONFIG / PAIR_OK**: acknowledged; nodes are idempotent
  (same `cmdId`/config version is not applied twice).
- **Server retries**: commands reuse `meshCmdId`; config is re-pushed whenever a
  `hello`/`report` shows a stale `cfgVersion` (throttled to one push / 15 s).
- **Desired vs reported**: `MCU.configVersion` vs `reportedConfigVersion`; the
  table shows a green dot when the node caught up.

## Known limitations (v2)

- Frames are **authenticated** (per-device HMAC tag over header + payload) but not
  encrypted: payloads are readable by anyone in radio range, and the auth tag only
  proves origin/integrity. AEAD, per-field network keys and secure boot are the
  next security phase.
- **Only uplinks are verified by the server.** Nodes do not verify server→node
  frames (that needs a network key), so an in-range attacker could still inject a
  COMMAND/CONFIG addressed to a node. Use the pairing window only when needed and
  keep `maxHops` low until AEAD lands.
- `PAIR_REQ` is accepted only for an existing, active MCU of that field, only
  inside an open window, **and only if it carries a valid per-device signature**;
  a different MAC on a bound MCU requires the "replace" path
  (`mesh.openPairing({ replace: true })`).
- The pairing window lives in the gateway's RAM: a gateway reboot mid-window
  forgets it (re-open it from the app).
- Sleepy nodes, listen windows, battery reporting over the mesh, NEIGHBORS/
  topology and unicast routing are not built.
- One gateway per field (the downlink topic is per field, not per node).
- Regenerating an MCU's API key breaks that board until the sketch is reflashed
  with the new key. Regenerating the **gateway's** key breaks the whole field's
  MQTT bridge until the gateway is reflashed.
- Replay protection is in-memory in the worker (bounded `(mcu, counter)` set); a
  worker restart forgets it. Durable replay protection belongs with the AEAD phase.
- Erasing a board's flash resets its counter. If NVS is wiped (not a normal sketch
  upload), re-pair that board: pairing clears its old counter entries in the
  worker's replay cache.
- A node can report at most 8 sensors (`Mesh::MAX_SENSORS`); extra rows are
  ignored by the firmware and rejected by the payload size.
