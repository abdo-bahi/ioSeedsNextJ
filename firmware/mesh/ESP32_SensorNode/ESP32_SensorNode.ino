// IOSeeds SENSOR NODE - reads the sensors configured for this MCU and reports them to the
// gateway through the IoSeedsMesh library.
//
// All radio work (channel search, repeating, counters) lives in the library. This sketch
// only decides WHAT to send and what to do with what it receives.
//
// Sensor list: the server sends it in CONFIG / PAIR_OK. Each entry has a short wire ID,
// a driver (ANALOG, DHT_TEMP, DHT_HUMIDITY) and the GPIO pin. Nothing is hardcoded here;
// DEFAULT_SENSORS is only used until the first config arrives.
//
// Flashed with a numeric NODE_ID and this board's own API key; the field-wide pairing
// window binds its MAC to that
// ID on the server. Until then it sends PAIR_REQ roughly every 5 s (only while a window is open).
//
// Libraries: IoSeedsMesh, DHT (Adafruit)

#include <Arduino.h>
#include <IoSeedsMesh.h>
#include <DHT.h>

// ── Node settings ─────────────────────────────────────────────────
const uint16_t NODE_ID         = 1;    // the server's mesh ID for this MCU (typed in "Add MCU")
const uint8_t  DEFAULT_CHANNEL = 8;    // first channel to try; the node finds the right one
const bool     SKIP_PAIRING    = true; // true: start ACTIVE without pairing (first tests); false: test pairing

// The API key the app printed ONCE for THIS MCU (64 hex chars). Each board has its
// own key: it signs every frame (HMAC), so this node cannot impersonate another one.
// The gateway forwards the tag; the server checks it against this MCU's hash.
const char* DEVICE_API_KEY = "PASTE_THIS_MCUS_API_KEY_HERE";

#define DHT_TYPE   DHT11
#define LED_STATUS 16   // blue: searching = very fast, waiting to pair = fast, read error = fast, normal = slow
#define LED_1      33   // red : a sensor read failed

// Fallback wiring used until the server's CONFIG arrives. Match the IDs the app assigned
// to this MCU (Sensor.meshSensorId). ANALOG = analogRead(pin), DHT_* = shared data pin.
const Mesh::SensorDef DEFAULT_SENSORS[] = {
  {1, Mesh::DRIVER_ANALOG,   32},   // soil moisture
  {2, Mesh::DRIVER_DHT_TEMP, 22},   // DHT temperature (humidity would be a third entry)
};
const uint8_t DEFAULT_SENSOR_COUNT = sizeof(DEFAULT_SENSORS) / sizeof(DEFAULT_SENSORS[0]);

// ── State ─────────────────────────────────────────────────────────
enum NodeState : uint8_t { UNPAIRED, ACTIVE };
NodeState state = UNPAIRED;

Mesh::ConfigPayload cfg;            // current settings + sensor list (from the server; saved in flash)
uint8_t  myMac[6];
bool     wasSynced = false, helloPending = false, readError = false, ledState = false;
int32_t  lastCmdId = -1;            // last command seen (only to avoid log spam on retries)
uint32_t nextReport = 0, nextPairReq = 0, lastBlink = 0, lastStatus = 0;

// ── DHT readers ───────────────────────────────────────────────────
// A node may have temperature and humidity on the same data pin. Read that pin once
// per report cycle (DHT11 needs ~1 s between reads) and cache both values.
#define DHT_SLOTS 2
struct DhtSlot {
  bool     used;
  uint8_t  pin;
  DHT     *sensor;
  uint32_t at;
  float    t, h;
};
DhtSlot dhtSlots[DHT_SLOTS];
const uint32_t DHT_CACHE_MS = 2000;

DhtSlot *dhtSlotFor(uint8_t pin) {
  for (uint8_t i = 0; i < DHT_SLOTS; i++)
    if (dhtSlots[i].used && dhtSlots[i].pin == pin) return &dhtSlots[i];
  for (uint8_t i = 0; i < DHT_SLOTS; i++) {
    if (!dhtSlots[i].used) {
      dhtSlots[i].used   = true;
      dhtSlots[i].pin    = pin;
      dhtSlots[i].sensor = new DHT(pin, DHT_TYPE);
      dhtSlots[i].sensor->begin();
      dhtSlots[i].at     = 0;
      dhtSlots[i].t      = NAN;
      dhtSlots[i].h      = NAN;
      return &dhtSlots[i];
    }
  }
  return nullptr;
}

bool dhtRead(uint8_t pin, float *t, float *h) {
  DhtSlot *s = dhtSlotFor(pin);
  if (!s) return false;
  uint32_t now = millis();
  if (s->at == 0 || (uint32_t)(now - s->at) >= DHT_CACHE_MS) {
    s->t  = s->sensor->readTemperature();
    s->h  = s->sensor->readHumidity();
    s->at = now ? now : 1;
  }
  if (t) *t = s->t;
  if (h) *h = s->h;
  return !isnan(s->t) && !isnan(s->h);
}

// ── Settings ──────────────────────────────────────────────────────
void defaultConfig() {              // used until the server sends a real config
  memset(&cfg, 0, sizeof(cfg));
  cfg.version     = 0;
  cfg.intervalSec = 5;
  cfg.sensorCount = DEFAULT_SENSOR_COUNT;
  for (uint8_t i = 0; i < DEFAULT_SENSOR_COUNT; i++) cfg.sensors[i] = DEFAULT_SENSORS[i];
}

// Clamp what the server sent. Every node repeats; there is no role to apply.
void useConfig(const Mesh::ConfigPayload &c) {
  cfg = c;
  if (cfg.intervalSec < 2) cfg.intervalSec = 2;
  if (cfg.sensorCount > Mesh::MAX_SENSORS) cfg.sensorCount = Mesh::MAX_SENSORS;
  for (uint8_t i = 0; i < cfg.sensorCount; i++)
    if (cfg.sensors[i].driver == Mesh::DRIVER_ANALOG)
      analogSetPinAttenuation(cfg.sensors[i].pin, ADC_11db);
}

void applyConfig(const Mesh::ConfigPayload &c) {
  useConfig(c);
  Mesh::saveConfig(cfg);                                   // keep it across reboots
  Serial.printf("[CFG] version %u, report every %u s, %u sensor(s)\n",
                cfg.version, cfg.intervalSec, cfg.sensorCount);
  for (uint8_t i = 0; i < cfg.sensorCount; i++)
    Serial.printf("      sensor id=%u driver=%u pin=%u\n",
                  cfg.sensors[i].id, cfg.sensors[i].driver, cfg.sensors[i].pin);
}

// ── Sending ───────────────────────────────────────────────────────
void sendAck(uint8_t forType, uint16_t refId, uint8_t result) {
  Mesh::AckPayload a = {forType, refId, result};
  Mesh::sendMessage(Mesh::MSG_ACK, Mesh::GATEWAY_ID, &a, sizeof(a));
}

// HELLO (boot announcement) and PAIR_REQ carry the same data: who I am and my MAC.
void sendHello(uint8_t type) {
  Mesh::HelloPayload h;
  memset(&h, 0, sizeof(h));
  memcpy(h.mac, myMac, 6);
  h.cfgVersion = cfg.version;
  Mesh::sendMessage(type, Mesh::GATEWAY_ID, &h, sizeof(h));
}

// Read every configured sensor and send one report frame.
void sendReport() {
  Mesh::ReportPayload r;
  memset(&r, 0, sizeof(r));
  r.cfgVersion = cfg.version;
  r.count      = 0;
  readError    = false;

  for (uint8_t i = 0; i < cfg.sensorCount && r.count < Mesh::MAX_SENSORS; i++) {
    const Mesh::SensorDef &s = cfg.sensors[i];
    Mesh::ReportItem item;
    memset(&item, 0, sizeof(item));
    item.id = s.id;

    if (s.driver == Mesh::DRIVER_ANALOG) {
      item.raw    = (uint16_t)analogRead(s.pin);
      item.flags |= Mesh::RF_RAW;
    } else if (s.driver == Mesh::DRIVER_DHT_TEMP || s.driver == Mesh::DRIVER_DHT_HUMIDITY) {
      float t, h;
      bool ok = dhtRead(s.pin, &t, &h);
      float v = (s.driver == Mesh::DRIVER_DHT_TEMP) ? t : h;
      if (ok && !isnan(v)) {
        item.value  = (int16_t)lroundf(v * 100.0f);
        item.flags |= Mesh::RF_VALUE;
      } else {
        readError = true;
      }
    }

    if (item.flags != 0) r.items[r.count++] = item;
  }

  bool queued = Mesh::sendMessage(Mesh::MSG_REPORT, Mesh::GATEWAY_ID, &r, sizeof(r));
  Serial.printf("[REPORT] v%u: %u reading(s) -> %s\n", r.cfgVersion, r.count,
                queued ? "queued" : "not queued");
  for (uint8_t i = 0; i < r.count; i++)
    Serial.printf("         id=%u valueX100=%d raw=%u flags=%u\n",
                  r.items[i].id, r.items[i].value, r.items[i].raw, r.items[i].flags);
}

// ── Receiving: called by the library for messages addressed to this node ──
void onMeshMessage(const Mesh::Message &m) {
  switch (m.h.type) {

    case Mesh::MSG_PAIR_OK: {                              // the server accepted our pairing request
      if (state != UNPAIRED || m.h.len < sizeof(Mesh::PairOkPayload)) return;
      const Mesh::PairOkPayload *p = (const Mesh::PairOkPayload *)m.payload;
      if (memcmp(p->mac, myMac, 6) != 0) return;           // the MAC inside must be ours
      Mesh::ConfigPayload c = p->cfg;                      // copy out of the packed payload
      applyConfig(c);
      Mesh::setPaired(true);                               // saved in flash; also lets us repeat for others
      state = ACTIVE;
      nextReport = millis() + 1000;
      Serial.println("[PAIR] paired");
      sendAck(Mesh::MSG_PAIR_OK, c.version, 0);
      break;
    }

    case Mesh::MSG_CONFIG: {                               // new settings from the server
      if (state != ACTIVE || m.h.len < sizeof(Mesh::ConfigPayload)) return;
      Mesh::ConfigPayload c = *(const Mesh::ConfigPayload *)m.payload;
      if (c.version > cfg.version) applyConfig(c);         // only newer versions are applied
      sendAck(Mesh::MSG_CONFIG, c.version, 0);             // ...but every copy is acknowledged
      break;
    }

    case Mesh::MSG_COMMAND: {                              // this board has no actuator
      if (state != ACTIVE || m.h.len < sizeof(Mesh::CommandPayload)) return;
      Mesh::CommandPayload c = *(const Mesh::CommandPayload *)m.payload;
      if ((int32_t)c.cmdId != lastCmdId) {
        lastCmdId = c.cmdId;
        Serial.printf("[CMD] %u ignored: no actuator on this node\n", c.cmdId);
      }
      sendAck(Mesh::MSG_COMMAND, c.cmdId, 1);              // result 1 = not supported here
      break;
    }

    case Mesh::MSG_SCHEDULES: {                            // schedule list from the server
      if (state != ACTIVE || m.h.len < sizeof(Mesh::SchedulePayload)) return;
      Mesh::SchedulePayload sp = *(const Mesh::SchedulePayload *)m.payload;
      Serial.printf("[SCHED] received %u schedule(s)\n", sp.count);
      for (uint8_t i = 0; i < sp.count && i < Mesh::MAX_SCHEDULES; i++) {
        const Mesh::ScheduleEntry &e = sp.entries[i];
        Serial.printf("  [%u] actuator=%u duration=%umin start=%02u:%02u weekDays=0x%02X repeat=%u flags=0x%02X\n",
                      e.scheduleId, e.actuatorId, e.duration, e.startHour, e.startMin,
                      e.weekDays, e.repeatEveryDays, e.flags);
      }
      // TODO: Store schedules in flash and implement local scheduling logic
      // For now, just acknowledge receipt
      sendAck(Mesh::MSG_SCHEDULES, sp.count, 0);           // result 0 = ok
      break;
    }

    default:
      break;
  }
}

// ── LEDs (non-blocking) ───────────────────────────────────────────
void updateLeds(uint32_t now) {
  digitalWrite(LED_1, readError ? HIGH : LOW);
  long interval = !Mesh::synced() ? 100 : (state == UNPAIRED ? 300 : (readError ? 200 : 1000));
  if (now - lastBlink >= (unsigned long)interval) {
    lastBlink = now;
    ledState = !ledState;
    digitalWrite(LED_STATUS, ledState);
  }
}

// ── Arduino entry points ──────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  pinMode(LED_STATUS, OUTPUT);
  pinMode(LED_1, OUTPUT);
  analogReadResolution(12);

  Mesh::setDeviceKey(DEVICE_API_KEY);                      // sign every frame with this board's key
  Mesh::beginNode(NODE_ID, DEFAULT_CHANNEL, onMeshMessage);
  Mesh::mac(myMac);
  Serial.printf("[BOOT] node %u, MAC %02X:%02X:%02X:%02X:%02X:%02X\n", NODE_ID,
                myMac[0], myMac[1], myMac[2], myMac[3], myMac[4], myMac[5]);

  defaultConfig();
  if (SKIP_PAIRING) Mesh::setPaired(true);
  if (Mesh::paired()) {                                    // paired before (or pairing skipped)
    state = ACTIVE;
    Mesh::loadConfig(cfg);                                 // keeps the defaults if nothing is saved
    useConfig(cfg);                                        // clamp + apply saved wiring
  }
  nextReport = millis() + random(0, 2000);                 // spread nodes in time
}

void loop() {
  Mesh::loop();                                            // radio: receive, repeat, search, transmit
  uint32_t now = millis();

  // (Re)joined the mesh: announce ourselves so the server can compare config versions.
  bool nowSynced = Mesh::synced();
  if (nowSynced && !wasSynced) helloPending = true;
  wasSynced = nowSynced;

  if (nowSynced) {
    if (state == UNPAIRED) {
      // Only while the gateway says the pairing window is open: send our MAC every ~5 s.
      if (Mesh::pairingOpen() && (int32_t)(now - nextPairReq) >= 0) {
        sendHello(Mesh::MSG_PAIR_REQ);
        Serial.println("[PAIR] request sent");
        nextPairReq = now + 5000 + random(0, 1500);
      }
    } else {
      if (helloPending) { sendHello(Mesh::MSG_HELLO); helloPending = false; }
      if ((int32_t)(now - nextReport) >= 0) {
        nextReport = now + cfg.intervalSec * 1000UL;
        sendReport();
      }
    }
  }

  updateLeds(now);

  if (now - lastStatus >= 10000) {                         // a status line every 10 s
    lastStatus = now;
    Serial.printf("[STATUS] synced=%d channel=%u hopsToGateway=%u maxHops=%u state=%s sensors=%u\n",
                  Mesh::synced(), Mesh::channel(), Mesh::hops(), Mesh::maxHops(),
                  state == ACTIVE ? "ACTIVE" : "UNPAIRED", cfg.sensorCount);
  }
}
