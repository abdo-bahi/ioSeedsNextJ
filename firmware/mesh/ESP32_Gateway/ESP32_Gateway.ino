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
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <IoSeedsMesh.h>
#include <mbedtls/base64.h>
#include <mbedtls/gcm.h>
#include <mbedtls/md.h>
#include <time.h>
#include <sys/time.h>
#include <esp_task_wdt.h>
#include <esp_idf_version.h>

// ── Compiled bootstrap defaults ───────────────────────────────────
// Used only until the first encrypted meta config arrives. The app then pushes
// Wi-Fi + broker settings, which are stored in NVS and override these values.
// The API key is the only secret that must stay in the sketch.
const char* WIFI_SSID_DEFAULT     = "IdoomFibre_Bh";
const char* WIFI_PASSWORD_DEFAULT = "tMtkKH96";
const char* MQTT_HOST_DEFAULT     = "192.168.100.35";
const uint16_t MQTT_PORT_DEFAULT  = 8883;   // MQTTS (TLS) listener
const char* MQTT_USER_DEFAULT     = "admin";
const char* MQTT_PASS_DEFAULT     = "ioseeds2026";
const char* FARM_ID_DEFAULT       = "cmuzxl6ym0012u8bi1wb492yk";
const char* FIELD_ID_DEFAULT      = "cmuzxl6yx0013u8bi9qfvg25u";

// ── Runtime config (NVS-backed) ───────────────────────────────────
char     wifiSsid[33];
char     wifiPass[65];
char     mqttHost[64];
uint16_t mqttPort = MQTT_PORT_DEFAULT;
char     mqttUser[33];
char     mqttPass[65];
char     farmId[40];
char     fieldId[40];
char     mqttClientId[32];
uint32_t metaVersion = 0;

// Private CA that signed the broker certificate. Paste the contents of
// docker/certs/ca.crt between the BEGIN/END lines. The gateway pins this CA,
// so the broker certificate does not need a public CA. While the placeholder
// is still present the TLS handshake fails: that is expected until you paste
// the real certificate.
static const char MQTT_CA_CERT[] PROGMEM = R"EOF(
-----BEGIN CERTIFICATE-----
PASTE docker/certs/ca.crt CONTENTS HERE
-----END CERTIFICATE-----
)EOF";

// NTP servers used to get a valid clock before the TLS handshake.
const char* NTP_SERVER_1 = "pool.ntp.org";
const char* NTP_SERVER_2 = "time.google.com";

// The gateway's OWN API key (printed once by the app for this MCU). It authenticates
// the MQTT session and signs the gateway's beacons. Each node has its own key and
// signs its own frames; the gateway only forwards those tags untouched.
const char* API_KEY  = "PASTE_THE_GATEWAY_MCUS_API_KEY_HERE";

char TOPIC_UP[128], TOPIC_DOWN[128];

// ── Encrypted meta config state ───────────────────────────────────
// The MQTT callback only decrypts and queues; the loop applies, because changing
// Wi-Fi/MQTT inside the callback would be unsafe.
bool     metaPending    = false;
uint32_t pendingVersion = 0;
char     pendingSsid[33];
char     pendingPass[65];
char     pendingHost[64];
uint16_t pendingPort    = MQTT_PORT_DEFAULT;
char     pendingUser[33];
char     pendingPassMqtt[65];
char     pendingFarm[40];
char     pendingField[40];

// Trial/rollback: if the new settings cannot reconnect within this window, the
// previous settings are restored automatically. `metaBackup` is also written to
// NVS so a power loss mid-trial still rolls back on the next boot.
#define META_TRIAL_MS 60000UL
#define NVS_NAMESPACE "ioseeds"
bool   metaTrial      = false;
uint32_t metaTrialStart = 0;
String metaBackup;


WiFiClientSecure wifiClient;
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

// ── Non-blocking WiFi / SNTP state machine ────────────────────────────
enum class NetState : uint8_t {
  IDLE,
  WIFI_CONNECTING,
  WIFI_WAIT_IP,
  SNTP_STARTED,
  SNTP_WAIT,
  SNTP_FALLBACK,
  NET_READY,
};
NetState netState = NetState::IDLE;
uint32_t netStateStart = 0;
const uint32_t WIFI_TIMEOUT_MS = 30000;    // give up after 30s
const uint32_t SNTP_TIMEOUT_MS = 20000;    // wait up to 20s for NTP
const uint32_t WIFI_RETRY_MS = 10000;      // retry WiFi every 10s if disconnected

// Task watchdog timeout (seconds)
const uint32_t TASK_WDT_TIMEOUT_S = 30;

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
      else if (p->forType == Mesh::MSG_SCHEDULES) forName = "schedules";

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

// ── Persistent meta config (NVS) ──────────────────────────────────
uint32_t metaFailVersion = 0;   // set after a rollback; ACKed once MQTT is back

static void buildTopics() {
  snprintf(TOPIC_UP,   sizeof(TOPIC_UP),   "irrigation/%s/%s/mesh/up",   farmId, fieldId);
  snprintf(TOPIC_DOWN, sizeof(TOPIC_DOWN), "irrigation/%s/%s/mesh/down", farmId, fieldId);
}

static String snapshotJson() {
  StaticJsonDocument<1024> d;
  d["ssid"]  = wifiSsid;
  d["pass"]  = wifiPass;
  d["mhost"] = mqttHost;
  d["mport"] = mqttPort;
  d["muser"] = mqttUser;
  d["mpass"] = mqttPass;
  d["farm"]  = farmId;
  d["field"] = fieldId;
  d["ver"]   = metaVersion;
  String out;
  serializeJson(d, out);
  return out;
}

static bool restoreSnapshot(const String &json) {
  StaticJsonDocument<1024> d;
  if (deserializeJson(d, json)) return false;
  strlcpy(wifiSsid, d["ssid"]  | WIFI_SSID_DEFAULT,     sizeof(wifiSsid));
  strlcpy(wifiPass, d["pass"]  | WIFI_PASSWORD_DEFAULT, sizeof(wifiPass));
  strlcpy(mqttHost, d["mhost"] | MQTT_HOST_DEFAULT,     sizeof(mqttHost));
  mqttPort = d["mport"] | MQTT_PORT_DEFAULT;
  strlcpy(mqttUser, d["muser"] | MQTT_USER_DEFAULT,     sizeof(mqttUser));
  strlcpy(mqttPass, d["mpass"] | MQTT_PASS_DEFAULT,     sizeof(mqttPass));
  strlcpy(farmId,   d["farm"]  | FARM_ID_DEFAULT,       sizeof(farmId));
  strlcpy(fieldId,  d["field"] | FIELD_ID_DEFAULT,      sizeof(fieldId));
  metaVersion = d["ver"] | 0;
  buildTopics();
  return true;
}

static void saveMeta() {
  Preferences p;
  if (!p.begin(NVS_NAMESPACE, false)) return;
  p.putString("ssid",  wifiSsid);
  p.putString("pass",  wifiPass);
  p.putString("mhost", mqttHost);
  p.putUShort("mport", mqttPort);
  p.putString("muser", mqttUser);
  p.putString("mpass", mqttPass);
  p.putString("farm",  farmId);
  p.putString("field", fieldId);
  p.putUInt("metav",   metaVersion);
  p.end();
}

static void loadMeta() {
  strlcpy(wifiSsid, WIFI_SSID_DEFAULT,     sizeof(wifiSsid));
  strlcpy(wifiPass, WIFI_PASSWORD_DEFAULT, sizeof(wifiPass));
  strlcpy(mqttHost, MQTT_HOST_DEFAULT,     sizeof(mqttHost));
  mqttPort = MQTT_PORT_DEFAULT;
  strlcpy(mqttUser, MQTT_USER_DEFAULT,     sizeof(mqttUser));
  strlcpy(mqttPass, MQTT_PASS_DEFAULT,     sizeof(mqttPass));
  strlcpy(farmId,   FARM_ID_DEFAULT,       sizeof(farmId));
  strlcpy(fieldId,  FIELD_ID_DEFAULT,      sizeof(fieldId));
  metaVersion = 0;

  Preferences p;
  if (!p.begin(NVS_NAMESPACE, true)) { buildTopics(); return; }

  // A pending "old" snapshot means a trial was interrupted by a reset: the new
  // settings were never confirmed, so revert before joining Wi-Fi.
  String old = p.getString("old", "");
  if (old.length()) {
    p.end();
    restoreSnapshot(old);
    saveMeta();
    Preferences q;
    if (q.begin(NVS_NAMESPACE, false)) { q.remove("old"); q.end(); }
    Serial.println("[META] reverted an interrupted trial from NVS");
    return;
  }

  strlcpy(wifiSsid, p.getString("ssid",  WIFI_SSID_DEFAULT).c_str(),     sizeof(wifiSsid));
  strlcpy(wifiPass, p.getString("pass",  WIFI_PASSWORD_DEFAULT).c_str(), sizeof(wifiPass));
  strlcpy(mqttHost, p.getString("mhost", MQTT_HOST_DEFAULT).c_str(),     sizeof(mqttHost));
  mqttPort = p.getUShort("mport", MQTT_PORT_DEFAULT);
  strlcpy(mqttUser, p.getString("muser", MQTT_USER_DEFAULT).c_str(),     sizeof(mqttUser));
  strlcpy(mqttPass, p.getString("mpass", MQTT_PASS_DEFAULT).c_str(),     sizeof(mqttPass));
  strlcpy(farmId,   p.getString("farm",  FARM_ID_DEFAULT).c_str(),       sizeof(farmId));
  strlcpy(fieldId,  p.getString("field", FIELD_ID_DEFAULT).c_str(),      sizeof(fieldId));
  metaVersion = p.getUInt("metav", 0);
  p.end();
  buildTopics();
}

// ── Encrypted meta config (AES-256-GCM) ───────────────────────────
// key = HKDF-SHA256(ikm = SHA256(API_KEY), salt, info, 32)
// AAD = "ioseeds-meta-v1:<version>"   ciphertext||tag are concatenated.
static bool hmacSha256(const uint8_t* key, size_t keyLen,
                       const uint8_t* data, size_t dataLen,
                       uint8_t out[32]) {
  const mbedtls_md_info_t *md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!md) return false;
  return mbedtls_md_hmac(md, key, keyLen, data, dataLen, out) == 0;
}

// HKDF-SHA256 (RFC 5869). The output is one hash block (32 bytes), so this is
// extract + a single expand block: no mbedtls_hkdf dependency needed.
static bool deriveMetaKey(uint8_t out[32]) {
  const unsigned char salt[] = "ioseeds-meta-salt";
  const unsigned char info[] = "ioseeds-config-v1";
  const mbedtls_md_info_t *md = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!md) return false;

  uint8_t ikm[32];
  if (mbedtls_md(md, (const unsigned char*)API_KEY, strlen(API_KEY), ikm) != 0)
    return false;

  uint8_t prk[32];
  if (!hmacSha256(salt, sizeof(salt) - 1, ikm, sizeof(ikm), prk)) return false;

  uint8_t block[sizeof(info) + 1];          // info || 0x01
  memcpy(block, info, sizeof(info) - 1);
  block[sizeof(info) - 1] = 0x01;
  return hmacSha256(prk, sizeof(prk), block, sizeof(block), out);
}

static bool b64decode(const char* in, uint8_t* out, size_t cap, size_t* outLen) {
  if (!in || !in[0]) return false;
  size_t olen = 0;
  if (mbedtls_base64_decode(out, cap, &olen,
                            (const unsigned char*)in, strlen(in)) != 0) return false;
  *outLen = olen;
  return true;
}

static bool decryptMeta(const char* nonceB64, const char* dataB64,
                        uint32_t version, String &plain) {
  uint8_t nonce[16];
  size_t  nonceLen = 0;
  if (!b64decode(nonceB64, nonce, sizeof(nonce), &nonceLen) || nonceLen != 12)
    return false;

  uint8_t buf[1024];
  size_t  bufLen = 0;
  if (!b64decode(dataB64, buf, sizeof(buf), &bufLen) || bufLen < 16)
    return false;
  size_t ctLen = bufLen - 16;

  uint8_t key[32];
  if (!deriveMetaKey(key)) return false;

  char aad[32];
  int aadLen = snprintf(aad, sizeof(aad), "ioseeds-meta-v1:%u", (unsigned)version);

  uint8_t out[1024];
  mbedtls_gcm_context gcm;
  mbedtls_gcm_init(&gcm);
  bool ok = false;
  if (mbedtls_gcm_setkey(&gcm, MBEDTLS_CIPHER_ID_AES, key, 256) == 0) {
    int rc = mbedtls_gcm_auth_decrypt(
        &gcm, ctLen,
        nonce, nonceLen,
        (const unsigned char*)aad, (size_t)aadLen,
        buf + ctLen, 16,
        buf, out);
    if (rc == 0) {
      plain = String((const char*)out, ctLen);
      ok = true;
    }
  }
  mbedtls_gcm_free(&gcm);
  return ok;
}

static void queueMeta(JsonObject doc) {
  uint32_t v = doc["v"] | 0;
  if (v == 0) { Serial.println("[META] missing version"); return; }
  if (v <= metaVersion) {
    Serial.printf("[META] ignoring stale v%u (have v%u)\n",
                  (unsigned)v, (unsigned)metaVersion);
    return;
  }

  String plain;
  if (!decryptMeta(doc["nonce"] | "", doc["data"] | "", v, plain)) {
    Serial.println("[META] decrypt failed (wrong key or tampered payload)");
    return;
  }

  StaticJsonDocument<1024> m;
  if (deserializeJson(m, plain)) {
    Serial.println("[META] decrypted JSON is malformed");
    return;
  }
  const char* ssid = m["wifiSsid"] | "";
  if (!ssid[0]) { Serial.println("[META] empty wifiSsid"); return; }

  strlcpy(pendingSsid,     ssid,                              sizeof(pendingSsid));
  strlcpy(pendingPass,     m["wifiPassword"] | "",            sizeof(pendingPass));
  strlcpy(pendingHost,     m["mqttHost"] | MQTT_HOST_DEFAULT, sizeof(pendingHost));
  pendingPort = m["mqttPort"] | MQTT_PORT_DEFAULT;
  strlcpy(pendingUser,     m["mqttUser"] | "",                sizeof(pendingUser));
  strlcpy(pendingPassMqtt, m["mqttPassword"] | "",            sizeof(pendingPassMqtt));
  strlcpy(pendingFarm,     m["farmId"]  | (const char*)farmId,  sizeof(pendingFarm));
  strlcpy(pendingField,    m["fieldId"] | (const char*)fieldId, sizeof(pendingField));
  pendingVersion = v;
  metaPending = true;
  Serial.printf("[META] v%u decrypted; queued for apply\n", (unsigned)v);
}

static void publishMetaAck(uint32_t v, bool ok) {
  if (!mqtt.connected()) return;
  StaticJsonDocument<160> a;
  a["type"]    = "meta_ack";
  a["apiKey"]  = API_KEY;
  a["version"] = v;
  a["ok"]      = ok;
  char buf[192];
  size_t n = serializeJson(a, buf, sizeof(buf));
  mqtt.publish(TOPIC_UP, (const uint8_t*)buf, n);
}

static void applyPendingMeta() {
  metaPending = false;

  // Save the current settings so a failed trial (or a power cut) can revert.
  metaBackup = snapshotJson();
  Preferences p;
  if (p.begin(NVS_NAMESPACE, false)) { p.putString("old", metaBackup); p.end(); }

  strlcpy(wifiSsid, pendingSsid,          sizeof(wifiSsid));
  strlcpy(wifiPass, pendingPass,          sizeof(wifiPass));
  strlcpy(mqttHost, pendingHost,          sizeof(mqttHost));
  mqttPort = pendingPort;
  strlcpy(mqttUser, pendingUser,          sizeof(mqttUser));
  strlcpy(mqttPass, pendingPassMqtt,      sizeof(mqttPass));
  strlcpy(farmId,   pendingFarm,          sizeof(farmId));
  strlcpy(fieldId,  pendingField,         sizeof(fieldId));
  metaVersion = pendingVersion;
  buildTopics();
  saveMeta();

  mqtt.disconnect();
  mqtt.setServer(mqttHost, mqttPort);
  WiFi.disconnect(true, false);
  WiFi.begin(wifiSsid, wifiPass);

  metaTrial = true;
  metaTrialStart = millis();
  Serial.printf("[META] applying v%u; trial started (%lus)\n",
                (unsigned)metaVersion, (unsigned long)(META_TRIAL_MS / 1000));
}

static void revertMeta() {
  Serial.println("[META] trial failed: restoring previous settings");
  if (restoreSnapshot(metaBackup)) {
    saveMeta();
    Preferences p;
    if (p.begin(NVS_NAMESPACE, false)) { p.remove("old"); p.end(); }

    mqtt.disconnect();
    mqtt.setServer(mqttHost, mqttPort);
    WiFi.disconnect(true, false);
    WiFi.begin(wifiSsid, wifiPass);
  }
  metaFailVersion = pendingVersion;   // ACK the failure once MQTT is back
  metaTrial = false;
}

static void commitMeta() {
  metaTrial = false;
  Preferences p;
  if (p.begin(NVS_NAMESPACE, false)) { p.remove("old"); p.end(); }
  Serial.printf("[META] v%u confirmed\n", (unsigned)metaVersion);
  publishMetaAck(metaVersion, true);
}

static void metaLoop(uint32_t now) {
  if (metaPending && !metaTrial) applyPendingMeta();
  if (!metaTrial) return;
  if (mqtt.connected()) { commitMeta(); return; }
  if ((uint32_t)(now - metaTrialStart) >= META_TRIAL_MS) revertMeta();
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

  } else if (!strcmp(cmd, "schedules")) {
    // Schedules for a specific MCU. The gateway forwards them via MSG_SCHEDULES.
    Mesh::SchedulePayload sp;
    memset(&sp, 0, sizeof(sp));
    uint8_t count = 0;
    for (JsonVariant v : doc["schedules"].as<JsonArray>()) {
      if (count >= Mesh::MAX_SCHEDULES) break;
      JsonObject s = v.as<JsonObject>();
      Mesh::ScheduleEntry &e = sp.entries[count];
      // Parse the schedule entry
      e.actuatorId = s["meshActuatorId"] | 0;
      e.duration   = s["duration"] | 0;
      // Parse startAt (ISO string "1970-01-01T06:00:00.000Z") -> hour/min
      const char *startAt = s["startAt"] | "";
      if (startAt[0]) {
        // Extract hour and minute from ISO string
        int hh = 0, mm = 0;
        if (sscanf(startAt, "1970-01-01T%02d:%02d", &hh, &mm) == 2) {
          e.startHour = hh;
          e.startMin  = mm;
        }
      }
      // Parse weekDays array -> bitmask
      e.weekDays = 0;
      for (JsonVariant wd : s["weekDays"].as<JsonArray>()) {
        const char *day = wd | "";
        if (!strcmp(day, "SUNDAY"))    e.weekDays |= (1 << 0);
        else if (!strcmp(day, "MONDAY"))    e.weekDays |= (1 << 1);
        else if (!strcmp(day, "TUESDAY"))   e.weekDays |= (1 << 2);
        else if (!strcmp(day, "WEDNESDAY")) e.weekDays |= (1 << 3);
        else if (!strcmp(day, "THURSDAY"))  e.weekDays |= (1 << 4);
        else if (!strcmp(day, "FRIDAY"))    e.weekDays |= (1 << 5);
        else if (!strcmp(day, "SATURDAY"))  e.weekDays |= (1 << 6);
      }
      e.repeatEveryDays = s["repeatEveryDays"] | 0;
      // flags: bit 0 = isActive, bit 1 = toggleAtThresholds
      e.flags = 0;
      if (s["isActive"] | false) e.flags |= 0x01;
      if (s["toggleAtThresholds"] | false) e.flags |= 0x02;
      // scheduleId: use a counter (the DB ID is a string, we use a local counter)
      e.scheduleId = count + 1;
      count++;
    }
    sp.count = count;
    Mesh::sendMessage(Mesh::MSG_SCHEDULES, id, &sp, sizeof(sp));
    Serial.printf("[DOWN] schedules: %u entries -> node %u\n", count, id);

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

  } else if (!strcmp(cmd, "meta")) {
    // Encrypted Wi-Fi/broker config. Only decrypt + queue here; the loop applies
    // it so Wi-Fi/MQTT are not torn down inside the MQTT callback.
    queueMeta(doc.as<JsonObject>());

  } else {
    Serial.printf("[DOWN] unknown cmd '%s'\n", cmd);
  }
}

// ── Connections (never block: the mesh must keep running) ─────────
// After initial connection, if WiFi drops, reset network state machine to retry.
void ensureWifi(uint32_t now) {
  static uint32_t nextTry = 0;
  if (WiFi.status() == WL_CONNECTED) return;
  if ((int32_t)(now - nextTry) < 0) return;               // retry every 10 s, never block
  nextTry = now + WIFI_RETRY_MS;
  Serial.println("[WIFI] lost, restarting network stack");
  WiFi.disconnect(true, false);
  netState = NetState::IDLE;  // triggers full reconnect + SNTP
}

void ensureMqtt(uint32_t now) {
  if (mqtt.connected() || (int32_t)(now - nextMqttTry) < 0) return;
  nextMqttTry = now + 5000;
  Serial.print("[MQTT] connecting... ");
  if (mqtt.connect(mqttClientId, mqttUser, mqttPass)) {
    Serial.println("connected");
    mqtt.subscribe(TOPIC_DOWN, 1);
    // Re-announce the current settings in case the server changed them while we were away.
    Mesh::setBeacon(maxHops, pairingOpen);
    // If a meta trial rolled back while offline, tell the server now.
    if (metaFailVersion) {
      publishMetaAck(metaFailVersion, false);
      metaFailVersion = 0;
    }
  } else {
    Serial.printf("failed rc=%d\n", mqtt.state());
  }
}

// ── Clock (TLS needs a plausible date) ───────────────────────────
// Parse __DATE__/__TIME__ ("Dec  5 2026" / "14:03:22") into a Unix timestamp
// interpreted as UTC. Used only when SNTP does not answer, so a gateway on an
// isolated network can still complete the handshake. Certs must be generated
// before the firmware is built if you rely on this fallback.
static bool isLeapYear(int y) {
  return (y % 4 == 0 && y % 100 != 0) || (y % 400 == 0);
}

static time_t compileTimeEpoch() {
  static const char months[] = "JanFebMarAprMayJunJulAugSepOctNovDec";
  static const int  mdays[]  = { 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334 };
  const char* d = __DATE__;
  const char* t = __TIME__;

  int month = 1;
  for (int i = 0; i < 12; i++) {
    if (strncmp(d, months + i * 3, 3) == 0) { month = i + 1; break; }
  }
  int day  = atoi(d + 4);
  int year = atoi(d + 7);
  int hh   = atoi(t);
  int mm   = atoi(t + 3);
  int ss   = atoi(t + 6);

  int64_t days = 0;
  for (int y = 1970; y < year; y++) days += isLeapYear(y) ? 366 : 365;
  days += mdays[month - 1];
  if (month > 2 && isLeapYear(year)) days += 1;
  days += day - 1;
  return (time_t)(days * 86400 + hh * 3600 + mm * 60 + ss);
}

// Start SNTP (non-blocking). Returns true when the system clock looks valid.
static void startSntp() {
  configTime(0, 0, NTP_SERVER_1, NTP_SERVER_2);
  netState = NetState::SNTP_STARTED;
  netStateStart = millis();
}

// Apply build-time fallback clock (used when SNTP fails or times out).
static void applyBuildTimeFallback() {
  timeval tv;
  tv.tv_sec  = compileTimeEpoch();
  tv.tv_usec = 0;
  settimeofday(&tv, nullptr);
  netState = NetState::SNTP_FALLBACK;
  Serial.println("[TIME] build-time fallback applied");
}

// Non-blocking network state machine: WiFi → SNTP → ready.
// Returns true when network is ready for MQTT.
static bool runNetStateMachine(uint32_t now) {
  switch (netState) {
    case NetState::IDLE: {
      WiFi.mode(WIFI_STA);
      WiFi.setSleep(false);
      WiFi.begin(wifiSsid, wifiPass);
      netState = NetState::WIFI_CONNECTING;
      netStateStart = now;
      Serial.print("[WIFI] connecting");
      return false;
    }

    case NetState::WIFI_CONNECTING: {
      if (WiFi.status() == WL_CONNECTED) {
        Serial.println();
        Serial.println("[WIFI] IP " + WiFi.localIP().toString() + "  channel " + String(WiFi.channel()));
        Serial.println("[WIFI] gateway MAC " + WiFi.macAddress());
        startSntp();
        return false;
      }
      if (now - netStateStart >= WIFI_TIMEOUT_MS) {
        Serial.println("\n[WIFI] timeout, retrying...");
        WiFi.disconnect(true, false);
        netState = NetState::IDLE;
        return false;
      }
      if ((now / 500) % 2 == 0) Serial.print(".");
      return false;
    }

    case NetState::SNTP_STARTED: {
      if (time(nullptr) >= 1700000000) {
        time_t nowSec = time(nullptr);
        struct tm utc;
        gmtime_r(&nowSec, &utc);
        Serial.printf("[TIME] SNTP  (%04d-%02d-%02d %02d:%02d:%02d UTC)\n",
                      utc.tm_year + 1900, utc.tm_mon + 1, utc.tm_mday,
                      utc.tm_hour, utc.tm_min, utc.tm_sec);
        netState = NetState::NET_READY;
        return true;
      }
      if (now - netStateStart >= SNTP_TIMEOUT_MS) {
        Serial.println("[TIME] SNTP timeout, using build-time fallback");
        applyBuildTimeFallback();
        netState = NetState::NET_READY;
        return true;
      }
      return false;
    }

    case NetState::SNTP_FALLBACK:
    case NetState::NET_READY:
      return true;

    default:
      return false;
  }
}

// ── Arduino entry points ──────────────────────────────────────────
void setup() {
  Serial.begin(115200);

  // Load persisted Wi-Fi/broker config (or the compiled defaults) before the
  // first join. This also rolls back an interrupted trial.
  loadMeta();

  // Initialize Task Watchdog (subscribes the idle task for system health)
  esp_task_wdt_config_t wdtConfig = {
    .timeout_ms = TASK_WDT_TIMEOUT_S * 1000,
    .idle_core_mask = (1 << portNUM_PROCESSORS) - 1,  // all cores
    .trigger_panic = true
  };
  esp_task_wdt_init(&wdtConfig);
  esp_task_wdt_add(NULL);  // subscribe current task

  // Initialize network state machine
  netState = NetState::IDLE;
}

void loop() {
  uint32_t now = millis();

  // Feed the task watchdog (must be called regularly)
  esp_task_wdt_reset();

  // Run network state machine (WiFi → SNTP → ready)
  bool netReady = runNetStateMachine(now);

  metaLoop(now);                                           // apply/commit/rollback meta config

  if (!netReady) return;  // wait for WiFi + time before starting mesh/MQTT

  // Initialize mesh and MQTT once network is ready (idempotent)
  static bool meshStarted = false;
  if (!meshStarted) {
    // Stable client id per board so two gateways never kick each other off.
    uint8_t mac[6];
    WiFi.macAddress(mac);
    snprintf(mqttClientId, sizeof(mqttClientId), "ioseeds-gw-%02X%02X%02X",
             mac[3], mac[4], mac[5]);

    // 2) Start the mesh as the gateway. It consumes broadcasts for ID 0 and sends beacons.
    Mesh::setDeviceKey(API_KEY);
    Mesh::beginGateway(onMeshMessage);
    Mesh::setBeacon(maxHops, false);

    // 3) MQTT: reports carry every sensor of a node, and the server may push a
    //    field-wide threshold set, so leave room in both directions.
    wifiClient.setCACert(MQTT_CA_CERT);   // pin the private CA
    wifiClient.setHandshakeTimeout(10);   // seconds; keep the mesh from stalling long
    mqtt.setBufferSize(8192);
    mqtt.setServer(mqttHost, mqttPort);
    mqtt.setCallback(onMqtt);

    meshStarted = true;
  }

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
