// IOSeeds GATEWAY - bridges the IoSeedsMesh radio network and the MQTT broker.
//
//   mesh -> server : every message addressed to the gateway is published as JSON on
//                    irrigation/<farm>/<field>/mesh/up
//   server -> mesh : JSON commands read on irrigation/<farm>/<field>/mesh/down are sent
//                    into the mesh (the server owns retries: no ACK, send it again)
//
// The gateway must be joined to the farm Wi-Fi FIRST: the mesh then runs on the
// router's channel and the nodes find it themselves.
//
// It is also an MCU row on the server (isGateway = true). Pairing is field-wide: the
// server opens one window, the gateway only announces it in its beacon, and any MCU
// of the field that sends PAIR_REQ during the window binds its MAC.
//
// Libraries: PubSubClient, ArduinoJson (v6), IoSeedsMesh

#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <IoSeedsMesh.h>
#include <mbedtls/base64.h>

// ── Wi-Fi / MQTT ──────────────────────────────────────────────────
const char* WIFI_SSID     = "IdoomFibre_Bh";
const char* WIFI_PASSWORD = "tMtkKH96";
const char* MQTT_BROKER   = "192.168.100.35";
const int   MQTT_PORT     = 28883;
const char* MQTT_USER     = "admin";
const char* MQTT_PASS     = "ioseeds2026";
const char* MQTT_CLIENT   = "ioseeds-gateway";

const char* FARM_ID  = "cmuzxl6ym0012u8bi1wb492yk";
const char* FIELD_ID = "cmuzxl6yx0013u8bi9qfvg25u";

// The gateway's OWN API key (printed once by the app for this MCU). It authenticates
// the MQTT session and signs the gateway's beacons. Each node has its own key and
// signs its own frames; the gateway only forwards those tags untouched.
const char* API_KEY  = "PASTE_THE_GATEWAY_MCUS_API_KEY_HERE";

char TOPIC_UP[96], TOPIC_DOWN[96];

WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);

// Network settings announced to the nodes in the beacon (changed by the server).
uint8_t  maxHops      = 4;
bool     pairingOpen  = false;
uint32_t pairingUntil = 0;

// ── Thresholds pushed by the server (evaluated on the gateway) ──
#define MAX_THR 8
#define MAX_THR_SENSORS 5
#define MAX_THR_ACTUATORS 4
struct ThrSensor {
  uint16_t nodeId;
  uint8_t  sensorId;
  bool     convert;     // apply the analog calibration below
  float    aMin, aMax;  // raw ADC range
  float    vMin, vMax;  // physical range
};
struct ThrActuator { uint16_t nodeId; uint8_t actuatorId; uint8_t state; };
struct Thr {
  char id[32];          // DB threshold id, echoed in the report's `thr` edges
  bool used;
  uint8_t agg;          // 0 NONE 1 AVG 2 MIN 3 MAX 4 SUM
  float divisor;
  float minV, maxV;
  bool hasMin, hasMax;
  bool minAction, maxAction;
  uint8_t nSens;
  ThrSensor sens[MAX_THR_SENSORS];
  uint8_t nAct;
  ThrActuator acts[MAX_THR_ACTUATORS];
  int8_t lastDir;       // -1 idle, 0 last fired on min, 1 last fired on max
};
static Thr thrList[MAX_THR];
static uint8_t thrCount = 0;

// Latest reported value per (node, sensor) for threshold evaluation.
struct Val { uint16_t nodeId; uint8_t sensorId; float value; uint32_t at; bool valid; };
static Val valCache[32];
static uint8_t valCount = 0;

static Val *valSlot(uint16_t nodeId, uint8_t sensorId) {
  for (uint8_t i = 0; i < valCount; i++)
    if (valCache[i].nodeId == nodeId && valCache[i].sensorId == sensorId) return &valCache[i];
  if (valCount < 32) { valCache[valCount].nodeId = nodeId; valCache[valCount].sensorId = sensorId; valCache[valCount].valid = false; return &valCache[valCount++]; }
  return nullptr;
}

// An ANALOG report carries raw ADC only; the calibration lives in the app, so
// the server sends it with the thresholds. Apply the same linear mapping the
// worker uses on ingest. Returns false when no threshold references the sensor.
static bool convertForThreshold(uint16_t nodeId, uint8_t sensorId, float raw, float *out) {
  for (uint8_t ti = 0; ti < thrCount; ti++) {
    for (uint8_t si = 0; si < thrList[ti].nSens; si++) {
      const ThrSensor &s = thrList[ti].sens[si];
      if (s.nodeId != nodeId || s.sensorId != sensorId) continue;
      if (s.convert && s.aMax > s.aMin) {
        float clamped = raw < s.aMin ? s.aMin : (raw > s.aMax ? s.aMax : raw);
        *out = s.vMin + (clamped - s.aMin) * (s.vMax - s.vMin) / (s.aMax - s.aMin);
      } else {
        *out = raw;
      }
      return true;
    }
  }
  return false;
}

// MQTT reconnect / serial diagnostics timers.
uint32_t nextMqttTry = 0, lastDiag = 0;

// ── Small helpers ─────────────────────────────────────────────────
void macToStr(const uint8_t *m, char *out) {               // out needs 18 bytes
  snprintf(out, 18, "%02X:%02X:%02X:%02X:%02X:%02X", m[0], m[1], m[2], m[3], m[4], m[5]);
}

void parseMac(const char *s, uint8_t *m) {
  unsigned v[6] = {0};
  sscanf(s, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]);
  for (uint8_t i = 0; i < 6; i++) m[i] = (uint8_t)v[i];
}

// The server recomputes the HMAC over the exact signed bytes, so forward them as-is:
//  - hdr  : the 11-byte prefix (version,type,src,dst,counter,len), hex
//  - auth : the 8-byte tag, hex
//  - raw  : the payload bytes, base64
void hexEncode(const uint8_t *in, uint8_t n, char *out) {
  static const char *H = "0123456789abcdef";
  for (uint8_t i = 0; i < n; i++) {
    out[i * 2]     = H[in[i] >> 4];
    out[i * 2 + 1] = H[in[i] & 0x0F];
  }
  out[n * 2] = 0;
}

void base64Encode(const uint8_t *in, uint8_t n, char *out, size_t outSize) {
  size_t olen = 0;
  out[0] = 0;
  if (n == 0) return;
  if (mbedtls_base64_encode((unsigned char *)out, outSize, &olen, in, n) != 0) out[0] = 0;
}

// JSON: {"version":3,"intervalSec":10,
//        "sensors":[{"id":1,"driver":1,"pin":32},{"id":2,"driver":2,"pin":22}]}
// The gateway does not interpret the sensor list: it forwards it verbatim into CONFIG.
void readConfig(JsonObject o, Mesh::ConfigPayload *c) {
  memset(c, 0, sizeof(*c));
  c->version     = o["version"] | 1;
  c->intervalSec = o["intervalSec"] | 5;

  uint8_t n = 0;
  for (JsonVariant v : o["sensors"].as<JsonArray>()) {
    if (n >= Mesh::MAX_SENSORS) break;                     // more than the node can hold
    JsonObject s = v.as<JsonObject>();
    uint8_t id = s["id"] | 0;
    if (id == 0) continue;                                 // empty slot: skip, do not count
    c->sensors[n].id     = id;
    c->sensors[n].driver = s["driver"] | (uint8_t)Mesh::DRIVER_ANALOG;
    c->sensors[n].pin    = s["pin"] | 0;
    n++;
  }
  c->sensorCount = n;

  // Actuators: short wire ID + GPIO pin. Forwarded verbatim into CONFIG.
  uint8_t a = 0;
  for (JsonVariant v : o["actuators"].as<JsonArray>()) {
    if (a >= Mesh::MAX_SENSORS) break;
    JsonObject act = v.as<JsonObject>();
    uint8_t id = act["id"] | 0;
    if (id == 0) continue;
    c->actuators[a].id  = id;
    c->actuators[a].pin = act["pin"] | 0;
    a++;
  }
  c->actuatorCount = a;
}

// ── MESH -> SERVER ────────────────────────────────────────────────
// Called by Mesh::loop() once per message addressed to the gateway.
void onMeshMessage(const Mesh::Message &m) {
  DynamicJsonDocument doc(2048);                           // data + threshold edges (heap)
  doc["apiKey"]   = API_KEY;
  doc["deviceId"] = m.h.src;
  doc["counter"]  = m.h.counter;
  doc["hops"]     = m.h.hops;                              // repeats needed (helps tune maxHops)
  doc["ttl"]      = m.h.ttl;

  // Signed envelope: the server verifies `auth` over (hdr || raw) using the key of
  // the MCU named by `deviceId`. The gateway never recomputes it.
  {
    uint8_t prefix[11];
    char hdrHex[23], authHex[17], rawB64[140];
    Mesh::authPrefix(m, prefix);
    hexEncode(prefix, (uint8_t)sizeof(prefix), hdrHex);
    hexEncode(m.h.auth, (uint8_t)sizeof(m.h.auth), authHex);
    base64Encode(m.payload, m.h.len, rawB64, sizeof(rawB64));
    doc["hdr"]  = hdrHex;
    doc["auth"] = authHex;
    if (m.h.len) doc["raw"] = rawB64;
  }

  switch (m.h.type) {
    case Mesh::MSG_REPORT: {
      if (m.h.len < sizeof(Mesh::ReportPayload)) return;
      const Mesh::ReportPayload *p = (const Mesh::ReportPayload *)m.payload;
      doc["type"]       = "report";
      doc["cfgVersion"] = p->cfgVersion;

      // One entry per configured sensor. The server resolves each sensorId on this MCU;
      // it applies the calibration it already stores, so this layer stays type-agnostic.
      JsonArray data = doc.createNestedArray("data");
      uint8_t count = p->count > Mesh::MAX_SENSORS ? Mesh::MAX_SENSORS : p->count;
      for (uint8_t i = 0; i < count; i++) {
        const Mesh::ReportItem &it = p->items[i];
        if (it.flags == 0) continue;
        JsonObject e = data.createNestedObject();
        e["sensorId"] = it.id;
        if (it.flags & Mesh::RF_VALUE) e["value"]    = it.value / 100.0f;
        if (it.flags & Mesh::RF_RAW)   e["rawValue"] = it.raw;
      }
      // Refresh the cached physical value used for threshold evaluation.
      // ANALOG nodes send raw ADC only; convertForThreshold applies the
      // calibration carried in the threshold config, so thresholds compare
      // physical values exactly like the worker does on ingest.
      for (uint8_t i = 0; i < count; i++) {
        const Mesh::ReportItem &it = p->items[i];
        if (it.flags == 0) continue;
        float phys;
        bool have = false;
        if (it.flags & Mesh::RF_VALUE) {
          phys = it.value / 100.0f;
          have = true;
        } else if (it.flags & Mesh::RF_RAW) {
          have = convertForThreshold(m.h.src, it.id, (float)it.raw, &phys);
        }
        if (!have) continue;
        Val *v = valSlot(m.h.src, it.id);
        if (v) { v->value = phys; v->at = millis(); v->valid = true; }
      }

      // Evaluate thresholds locally. Edge-triggered: report each transition so
      // the server can notify, and re-arm when the value returns to normal.
      JsonArray thr = doc.createNestedArray("thr");
      for (uint8_t ti = 0; ti < thrCount; ti++) {
        Thr &th = thrList[ti];
        if (!th.used || th.nSens == 0) continue;
        float vals[MAX_THR_SENSORS];
        uint8_t nv = 0;
        bool ok = true;
        for (uint8_t si = 0; si < th.nSens; si++) {
          Val *v = valSlot(th.sens[si].nodeId, th.sens[si].sensorId);
          if (!v || !v->valid) { ok = false; break; }
          vals[nv++] = v->value;
        }
        if (!ok) continue;
        float agg = vals[0];
        if (th.agg == 1) { float s = 0; for (uint8_t i = 0; i < nv; i++) s += vals[i]; agg = s / nv; }
        else if (th.agg == 2) { agg = vals[0]; for (uint8_t i = 1; i < nv; i++) if (vals[i] < agg) agg = vals[i]; }
        else if (th.agg == 3) { agg = vals[0]; for (uint8_t i = 1; i < nv; i++) if (vals[i] > agg) agg = vals[i]; }
        else if (th.agg == 4) { float s = 0; for (uint8_t i = 0; i < nv; i++) s += vals[i]; agg = s; }
        float res = agg / th.divisor;
        bool below = th.hasMin && res < th.minV;
        bool above = th.hasMax && res > th.maxV;
        if (!below && !above) { th.lastDir = -1; continue; }   // back to normal: re-arm
        int8_t dir = below ? 0 : 1;
        if (dir == th.lastDir) continue;                       // already acted on this edge
        th.lastDir = dir;

        // Tell the server which threshold fired and at what value.
        if (th.id[0]) {
          JsonObject ev = thr.createNestedObject();
          ev["id"]    = th.id;
          ev["dir"]   = (uint8_t)dir;                          // 0 = min, 1 = max
          ev["value"] = res;
        }

        bool state = below ? th.minAction : th.maxAction;
        for (uint8_t ai = 0; ai < th.nAct; ai++) {
          Mesh::CommandPayload cp;
          cp.cmdId = (uint16_t)(millis() & 0xFFFF);
          cp.actuatorId = th.acts[ai].actuatorId;
          cp.action = state ? 1 : 0;
          if (th.acts[ai].nodeId == Mesh::GATEWAY_ID) continue;
          Mesh::sendMessage(Mesh::MSG_COMMAND, th.acts[ai].nodeId, &cp, sizeof(cp));
          Serial.printf("[THR] triggered: node %u actuator %u -> %s\n", th.acts[ai].nodeId, th.acts[ai].actuatorId, state ? "ON" : "OFF");
        }
      }
      break;
    }
    case Mesh::MSG_HELLO:
    case Mesh::MSG_PAIR_REQ: {                             // both carry the node's MAC
      if (m.h.len < sizeof(Mesh::HelloPayload)) return;
      const Mesh::HelloPayload *p = (const Mesh::HelloPayload *)m.payload;
      char mac[18];
      macToStr(p->mac, mac);
      doc["type"]       = (m.h.type == Mesh::MSG_HELLO) ? "hello" : "pair_req";
      doc["mac"]        = mac;
      doc["cfgVersion"] = p->cfgVersion;
      break;
    }
    case Mesh::MSG_ACK: {
      if (m.h.len < sizeof(Mesh::AckPayload)) return;
      const Mesh::AckPayload *p = (const Mesh::AckPayload *)m.payload;

      // Numeric frame types stay inside the radio; the server only sees explicit names.
      const char *forName = "unknown";
      if (p->forType == Mesh::MSG_PAIR_OK)      forName = "pair_ok";
      else if (p->forType == Mesh::MSG_CONFIG)  forName = "config";
      else if (p->forType == Mesh::MSG_COMMAND) forName = "command";

      doc["type"]    = "ack";
      doc["forType"] = forName;
      doc["refId"]   = p->refId;                           // cmdId or config version
      doc["result"]  = p->result;
      break;
    }
    default:
      return;                                              // beacons etc. never reach here
  }

  char buf[2048];
  size_t len = serializeJson(doc, buf, sizeof(buf));
  bool ok = mqtt.publish(TOPIC_UP, (const uint8_t *)buf, len);
  Serial.printf("[UP] %s -> MQTT %s\n", buf, ok ? "OK" : "FAILED");
}

// ── SERVER -> MESH ────────────────────────────────────────────────
// Examples (topic .../mesh/down):
//  {"cmd":"network","maxHops":4}
//  {"cmd":"pairing","open":true,"seconds":600}
//  {"cmd":"pair_ok","id":1,"mac":"B0:B2:1C:44:7D:8C","cfg":{"version":1,"intervalSec":5,"sensors":[...]}}
//  {"cmd":"config","id":1,"cfg":{"version":2,"intervalSec":10,"sensors":[...]}}
//  {"cmd":"command","id":1,"actuatorId":2,"cmdId":17,"action":1}
void onMqtt(char *topic, byte *payload, unsigned int length) {
  DynamicJsonDocument doc(8192);                           // thresholds for a whole field
  if (deserializeJson(doc, payload, length)) { Serial.println("[DOWN] bad JSON"); return; }

  const char *cmd = doc["cmd"] | "";
  uint16_t id = doc["id"] | 0;

  if (!strcmp(cmd, "network")) {                           // hop limit comes from the server
    maxHops = doc["maxHops"] | 4;
    Mesh::setBeacon(maxHops, pairingOpen);
    Serial.printf("[DOWN] maxHops = %u\n", maxHops);

  } else if (!strcmp(cmd, "pairing")) {                    // open/close the pairing window
    pairingOpen = doc["open"] | false;
    if (pairingOpen) {
      pairingUntil = millis() + (uint32_t)(doc["seconds"] | 600) * 1000UL;
    }
    Mesh::setBeacon(maxHops, pairingOpen);
    Serial.printf("[DOWN] pairing window %s\n", pairingOpen ? "OPEN" : "closed");

  } else if (
      (!strcmp(cmd, "pair_ok") || !strcmp(cmd, "config") || !strcmp(cmd, "command")) &&
      (id == Mesh::GATEWAY_ID || id == Mesh::BROADCAST_ID)) {
    // Only node-addressed downlinks are refused. Field-wide commands such as
    // "thresholds" carry no id (so it defaults to 0 = GATEWAY_ID) and must pass.
    Serial.println("[DOWN] refused: downlinks must target a node ID");
    return;

  } else if (!strcmp(cmd, "pair_ok")) {                    // accept the node that asked
    Mesh::PairOkPayload p;
    memset(&p, 0, sizeof(p));
    parseMac(doc["mac"] | "", p.mac);
    readConfig(doc["cfg"].as<JsonObject>(), &p.cfg);
    Mesh::sendMessage(Mesh::MSG_PAIR_OK, id, &p, sizeof(p));
    Serial.printf("[DOWN] pair_ok -> node %u (%u sensors)\n", id, p.cfg.sensorCount);

  } else if (!strcmp(cmd, "config")) {
    Mesh::ConfigPayload cfg;
    readConfig(doc["cfg"].as<JsonObject>(), &cfg);
    Mesh::sendMessage(Mesh::MSG_CONFIG, id, &cfg, sizeof(cfg));
    Serial.printf("[DOWN] config v%u (%u sensors) -> node %u\n",
                  cfg.version, cfg.sensorCount, id);

  } else if (!strcmp(cmd, "command")) {
    Mesh::CommandPayload p;
    p.cmdId      = doc["cmdId"] | 0;
    p.actuatorId = doc["actuatorId"] | 0;
    p.action     = doc["action"] | 0;
    Mesh::sendMessage(Mesh::MSG_COMMAND, id, &p, sizeof(p));
    Serial.printf("[DOWN] command %u (actuator %u, action %u) -> node %u\n",
                  p.cmdId, p.actuatorId, p.action, id);

  } else if (!strcmp(cmd, "thresholds")) {
    thrCount = 0;
    for (JsonVariant v : doc["thresholds"].as<JsonArray>()) {
      if (thrCount >= MAX_THR) break;
      JsonObject t = v.as<JsonObject>();
      Thr &th = thrList[thrCount++];
      // Preserve the edge state when the same threshold is re-sent (retained
      // message on MQTT reconnect), so an unchanged alarm does not re-fire.
      int8_t keepDir = th.lastDir;
      char   keepId[sizeof(th.id)];
      strncpy(keepId, th.id, sizeof(keepId) - 1);
      keepId[sizeof(keepId) - 1] = 0;
      memset(&th, 0, sizeof(th));
      th.used = true;
      th.lastDir = -1;
      // DB id echoed back with each fired edge so the server can notify.
      strncpy(th.id, t["id"] | "", sizeof(th.id) - 1);
      th.id[sizeof(th.id) - 1] = 0;
      if (keepId[0] && !strcmp(keepId, th.id)) th.lastDir = keepDir;
      th.divisor = t["divisor"] | 1.0f;
      if (th.divisor == 0) th.divisor = 1;
      const char *agg = t["aggregation"] | "NONE";
      if (!strcmp(agg, "AVG")) th.agg = 1;
      else if (!strcmp(agg, "MIN")) th.agg = 2;
      else if (!strcmp(agg, "MAX")) th.agg = 3;
      else if (!strcmp(agg, "SUM")) th.agg = 4;
      else th.agg = 0;
      if (t.containsKey("minValue")) { th.hasMin = true; th.minV = t["minValue"]; }
      if (t.containsKey("maxValue")) { th.hasMax = true; th.maxV = t["maxValue"]; }
      th.minAction = t["minValueAction"] | false;
      th.maxAction = t["maxValueAction"] | false;
      for (JsonVariant sv : t["sensors"].as<JsonArray>()) {
        if (th.nSens >= MAX_THR_SENSORS) break;
        JsonObject s = sv.as<JsonObject>();
        ThrSensor &ts = th.sens[th.nSens];
        ts.nodeId   = s["nodeId"]   | 0;
        ts.sensorId = s["sensorId"] | 0;
        // Analog calibration, used to turn a raw ADC report into a physical value.
        ts.convert  = s["convert"]  | false;
        ts.aMin     = s["aMin"]     | 0.0f;
        ts.aMax     = s["aMax"]     | 0.0f;
        ts.vMin     = s["vMin"]     | 0.0f;
        ts.vMax     = s["vMax"]     | 0.0f;
        th.nSens++;
      }
      for (JsonVariant av : t["actuators"].as<JsonArray>()) {
        if (th.nAct >= MAX_THR_ACTUATORS) break;
        JsonObject a = av.as<JsonObject>();
        th.acts[th.nAct].nodeId = a["nodeId"] | 0;
        th.acts[th.nAct].actuatorId = a["actuatorId"] | 0;
        th.acts[th.nAct].state = a["state"] | 0;
        th.nAct++;
      }
    }
    Serial.printf("[DOWN] thresholds: %u loaded\n", thrCount);

  } else {
    Serial.printf("[DOWN] unknown cmd '%s'\n", cmd);
  }
}

// ── Connections (never block: the mesh must keep running) ─────────
void ensureWifi(uint32_t now) {
  static uint32_t nextTry = 0;
  if (WiFi.status() == WL_CONNECTED) return;
  if ((int32_t)(now - nextTry) < 0) return;               // retry every 5 s, never block
  nextTry = now + 5000;
  Serial.println("[WIFI] lost, reconnecting");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
}

void ensureMqtt(uint32_t now) {
  if (mqtt.connected() || (int32_t)(now - nextMqttTry) < 0) return;
  nextMqttTry = now + 5000;
  Serial.print("[MQTT] connecting... ");
  if (mqtt.connect(MQTT_CLIENT, MQTT_USER, MQTT_PASS)) {
    Serial.println("connected");
    mqtt.subscribe(TOPIC_DOWN, 1);
    // Re-announce the current settings in case the server changed them while we were away.
    Mesh::setBeacon(maxHops, pairingOpen);
  } else {
    Serial.printf("failed rc=%d\n", mqtt.state());
  }
}

// ── Arduino entry points ──────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  snprintf(TOPIC_UP,   sizeof(TOPIC_UP),   "irrigation/%s/%s/mesh/up",   FARM_ID, FIELD_ID);
  snprintf(TOPIC_DOWN, sizeof(TOPIC_DOWN), "irrigation/%s/%s/mesh/down", FARM_ID, FIELD_ID);

  // 1) Join the router first: the mesh then uses the router's channel.
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("[WIFI] connecting");
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.println();
  Serial.println("[WIFI] IP " + WiFi.localIP().toString() + "  channel " + String(WiFi.channel()));
  Serial.println("[WIFI] gateway MAC " + WiFi.macAddress());

  // 2) Start the mesh as the gateway. It consumes broadcasts for ID 0 and sends beacons.
  Mesh::setDeviceKey(API_KEY);
  Mesh::beginGateway(onMeshMessage);
  Mesh::setBeacon(maxHops, false);

  // 3) MQTT: reports carry every sensor of a node, and the server may push a
  //    field-wide threshold set, so leave room in both directions.
  mqtt.setBufferSize(8192);
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(onMqtt);
}

void loop() {
  uint32_t now = millis();

  ensureWifi(now);
  ensureMqtt(now);
  mqtt.loop();
  Mesh::loop();                                            // receive, repeat, beacon, transmit

  // Close the pairing window when its time is up.
  if (pairingOpen && (int32_t)(now - pairingUntil) >= 0) {
    pairingOpen = false;
    Mesh::setBeacon(maxHops, false);
    Serial.println("[PAIR] window closed (time is up)");
  }

  if (now - lastDiag >= 10000) {
    lastDiag = now;
    Serial.printf("[STATUS] wifi=%d mqtt=%d channel=%u maxHops=%u pairing=%s\n",
                  WiFi.status() == WL_CONNECTED, mqtt.connected(), Mesh::channel(),
                  Mesh::maxHops(), pairingOpen ? "OPEN" : "closed");
  }
}
