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

// One shared API key for every node during v1. The server still checks that the
// deviceId it receives belongs to this field; per-device keys come with the
// security phase.
const char* API_KEY  = "61f361be19768ed0d66da9ab2c31c12d4bd3167cfb7c4f960c4791b674aefb7a";

char TOPIC_UP[96], TOPIC_DOWN[96];

WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);

// Network settings announced to the nodes in the beacon (changed by the server).
uint8_t  maxHops      = 4;
bool     pairingOpen  = false;
uint32_t pairingUntil = 0;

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
  StaticJsonDocument<1536> doc;
  doc["apiKey"]   = API_KEY;
  doc["deviceId"] = m.h.src;
  doc["counter"]  = m.h.counter;
  doc["hops"]     = m.h.hops;                              // repeats needed (helps tune maxHops)
  doc["ttl"]      = m.h.ttl;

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

  char buf[1536];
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
//  {"cmd":"command","id":1,"cmdId":17,"action":1}
void onMqtt(char *topic, byte *payload, unsigned int length) {
  StaticJsonDocument<1536> doc;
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

  } else if (id == Mesh::GATEWAY_ID || id == Mesh::BROADCAST_ID) {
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
    p.cmdId  = doc["cmdId"] | 0;
    p.action = doc["action"] | 0;
    Mesh::sendMessage(Mesh::MSG_COMMAND, id, &p, sizeof(p));
    Serial.printf("[DOWN] command %u (action %u) -> node %u\n", p.cmdId, p.action, id);

  } else {
    Serial.println("[DOWN] unknown cmd");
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
  Mesh::beginGateway(onMeshMessage);
  Mesh::setBeacon(maxHops, false);

  // 3) MQTT: a report frame can carry every sensor of a node, so leave room.
  mqtt.setBufferSize(2048);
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
