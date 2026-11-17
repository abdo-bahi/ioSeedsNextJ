// IOSeeds MESH GATEWAY - ESP-NOW <-> MQTT (native esp_now.h)
//   UP   : publishes every new (deviceId, mac, data) entry heard from the mesh to MQTT
//   DOWN : turns a JSON list received from MQTT into an ESP-NOW broadcast to the mesh
// Libraries: PubSubClient, ArduinoJson
//
// NOTE: functions only use simple types in their signatures and work on the globals
// rxf/txf (the Arduino IDE generates prototypes above the struct definitions).

#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>

// ── Wi-Fi / MQTT ──────────────────────────────────────────────────
const char* WIFI_SSID     = "IdoomFibre_Bh";
const char* WIFI_PASSWORD = "tMtkKH96";
const char* MQTT_BROKER   = "192.168.100.35";
const int   MQTT_PORT     = 28883;
const char* MQTT_USER     = "admin";
const char* MQTT_PASS     = "ioseeds2026";

const char* FARM_ID  = "cmuzxl6ym0012u8bi1wb492yk";
const char* FIELD_ID = "cmuzxl6yx0013u8bi9qfvg25u";
const char* API_KEY  = "61f361be19768ed0d66da9ab2c31c12d4bd3167cfb7c4f960c4791b674aefb7a";

const uint16_t GW_ID     = 0;   // reserved ID of the gateway (nodes use 1, 2, 3, ...)
const uint8_t  TTL_START = 3;

char TOPIC_UP[96], TOPIC_DOWN[96];

// ── Frame format: MUST be identical in the nodes ──────────────────
const uint8_t MAGIC = 0xA7;
const uint8_t DIR_UP = 1, DIR_DOWN = 2;
const uint8_t KIND_REPORT = 1, KIND_CMD = 2, KIND_CONFIG = 3;
const uint8_t MAX_ENTRIES = 12;
const uint8_t HDR_LEN = 6;

struct __attribute__((packed)) Entry {   // 16 bytes
  uint16_t id;
  uint8_t  mac[6];
  uint8_t  seq;
  uint8_t  kind;
  uint8_t  data[6];   // REPORT: soilRaw u16, tempX10 i16 (INT16_MIN=error), battery u8, actuatorOpen u8
                      // CMD   : data[0] = 1 open / 0 close
                      // CONFIG: data[0..1] = report interval in seconds (u16)
};
struct __attribute__((packed)) Frame {
  uint8_t  magic;
  uint8_t  dir;
  uint16_t sender;
  uint8_t  ttl;
  uint8_t  count;
  Entry    e[MAX_ENTRIES];
};
static_assert(sizeof(Entry) == 16, "Entry size");
static_assert(offsetof(Frame, e) == HDR_LEN, "Frame header size");

// ── State ─────────────────────────────────────────────────────────
const uint8_t BCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
Frame   rxf, txf;
uint8_t cmdSeq = 0;
volatile uint32_t rxFrames = 0;

struct RxItem { uint8_t len; Frame f; };
const uint8_t RING = 8;
RxItem ring[RING];
volatile uint8_t head = 0, tail = 0;

const uint8_t SEEN_MAX = 32;
struct SeenSlot { uint16_t id; uint8_t dir, seq; };
SeenSlot seen[SEEN_MAX];
uint8_t seenUsed = 0, seenNext = 0;

WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);

// ── ESP-NOW receive: validate size, copy, return ──────────────────
void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  rxFrames++;
  if (len < HDR_LEN || len > (int)sizeof(Frame)) return;
  uint8_t h = head, n = (h + 1) % RING;
  if (n == tail) return;
  memcpy(&ring[h].f, data, len);
  ring[h].len = len;
  __sync_synchronize();
  head = n;
}

bool isNew(uint16_t id, uint8_t dir, uint8_t seq) {
  for (uint8_t i = 0; i < seenUsed; i++) {
    if (seen[i].id == id && seen[i].dir == dir) {
      if (seen[i].seq == seq) return false;
      seen[i].seq = seq;
      return true;
    }
  }
  uint8_t i = (seenUsed < SEEN_MAX) ? seenUsed++ : (seenNext++ % SEEN_MAX);
  seen[i] = {id, dir, seq};
  return true;
}

// Commands matter, so the gateway sends each DOWN frame twice (nodes drop the duplicate)
void sendDown() {
  size_t len = HDR_LEN + txf.count * sizeof(Entry);
  esp_now_send(BCAST, (const uint8_t *)&txf, len);
  delay(40);
  esp_now_send(BCAST, (const uint8_t *)&txf, len);
  Serial.printf("[DOWN] sent %u entries\n", txf.count);
}

// ── UP: one MQTT message per new entry: (deviceId, mac, data) ─────
void publishEntry(uint8_t i) {
  const Entry *e = &rxf.e[i];
  if (e->kind != KIND_REPORT) return;

  uint16_t soil; int16_t t10;
  memcpy(&soil, e->data, 2);
  memcpy(&t10, e->data + 2, 2);

  char mac[18];
  snprintf(mac, sizeof(mac), "%02X:%02X:%02X:%02X:%02X:%02X",
           e->mac[0], e->mac[1], e->mac[2], e->mac[3], e->mac[4], e->mac[5]);

  StaticJsonDocument<384> doc;
  doc["apiKey"]   = API_KEY;
  doc["deviceId"] = e->id;
  doc["mac"]      = mac;
  doc["seq"]      = e->seq;
  doc["kind"]     = "report";
  doc["soilRaw"]  = soil;
  if (t10 != INT16_MIN) doc["temperature"] = t10 / 10.0f;
  doc["batteryPercent"] = e->data[4];
  doc["actuatorOpen"]   = e->data[5] != 0;

  char buf[300];
  serializeJson(doc, buf);
  bool ok = mqtt.publish(TOPIC_UP, buf);
  Serial.printf("[UP] device %u (%s) #%u soil=%u -> MQTT %s\n", e->id, mac, e->seq, soil, ok ? "OK" : "FAILED");
}

void handleRx() {
  if (rxf.dir != DIR_UP) return;               // the gateway ignores DOWN frames relayed by nodes
  for (uint8_t i = 0; i < rxf.count; i++)
    if (isNew(rxf.e[i].id, DIR_UP, rxf.e[i].seq)) publishEntry(i);
}

// ── DOWN: JSON list from MQTT -> ESP-NOW broadcast ────────────────
// {"items":[{"id":1,"mac":"B0:B2:1C:44:7D:8C","kind":"config","interval":10},
//           {"id":2,"mac":"AA:BB:CC:DD:EE:01","kind":"cmd","state":0}]}
void parseMac(const char *s, uint8_t *m) {
  unsigned v[6] = {0};
  sscanf(s, "%x:%x:%x:%x:%x:%x", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5]);
  for (uint8_t i = 0; i < 6; i++) m[i] = v[i];
}

void onMessage(char *topic, byte *payload, unsigned int length) {
  StaticJsonDocument<1536> doc;
  if (deserializeJson(doc, payload, length)) { Serial.println("[DOWN] bad JSON"); return; }

  txf.magic = MAGIC; txf.dir = DIR_DOWN; txf.sender = GW_ID; txf.ttl = TTL_START; txf.count = 0;

  JsonArray items = doc["items"];
  for (JsonObject it : items) {
    Entry *e = &txf.e[txf.count];              // build the entry in place
    memset(e, 0, sizeof(Entry));
    e->id = it["id"] | 0;
    parseMac(it["mac"] | "", e->mac);
    e->seq = ++cmdSeq;

    const char *kind = it["kind"] | "";
    if (!strcmp(kind, "cmd")) {
      e->kind = KIND_CMD;
      e->data[0] = (it["state"] | 0) ? 1 : 0;
    } else if (!strcmp(kind, "config")) {
      e->kind = KIND_CONFIG;
      uint16_t s = it["interval"] | 5;
      memcpy(e->data, &s, 2);
    } else continue;

    if (e->id == GW_ID) {                      // entry for the gateway itself: consume it
      Serial.println("[DOWN] config for the gateway itself (nothing to apply yet)");
      continue;
    }
    if (++txf.count == MAX_ENTRIES) { sendDown(); txf.count = 0; }   // frame full: send, start next
  }
  if (txf.count) sendDown();
}

void connectMQTT() {
  while (!mqtt.connected()) {
    Serial.print("Connecting to MQTT...");
    if (mqtt.connect("ioseeds-gateway", MQTT_USER, MQTT_PASS)) {
      Serial.println(" connected");
      mqtt.subscribe(TOPIC_DOWN, 1);
    } else {
      Serial.printf(" failed rc=%d, retry in 5s\n", mqtt.state());
      delay(5000);
    }
  }
}

void setup() {
  Serial.begin(115200);
  snprintf(TOPIC_UP,   sizeof(TOPIC_UP),   "irrigation/%s/%s/mesh/up",   FARM_ID, FIELD_ID);
  snprintf(TOPIC_DOWN, sizeof(TOPIC_DOWN), "irrigation/%s/%s/mesh/down", FARM_ID, FIELD_ID);

  // 1) join the router: ESP-NOW then uses the router's channel
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                        // modem sleep can make ESP-NOW miss frames
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting to Wi-Fi");
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.println("\nIP: " + WiFi.localIP().toString());
  Serial.println("Gateway MAC: " + WiFi.macAddress());
  Serial.printf(">>> Wi-Fi CHANNEL = %d  (set CHANNEL to this in every node)\n", WiFi.channel());

  // 2) ESP-NOW: receive callback + the broadcast peer (needed to send)
  if (esp_now_init() != ESP_OK) { Serial.println("esp_now_init failed"); while (true) delay(1000); }
  esp_now_register_recv_cb(onRecv);
  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, BCAST, 6);
  peer.channel = 0;                            // 0 = current (router) channel
  peer.ifidx   = WIFI_IF_STA;
  peer.encrypt = false;
  if (esp_now_add_peer(&peer) != ESP_OK) { Serial.println("add_peer failed"); while (true) delay(1000); }

  cmdSeq = esp_random() & 0xFF;                // random start, so nodes' duplicate filter can't match

  // 3) MQTT
  mqtt.setBufferSize(1024);
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(onMessage);
}

void loop() {
  if (!mqtt.connected()) connectMQTT();
  mqtt.loop();

  static unsigned long lastDiag = 0;           // every 10 s: channel + frames heard
  if (millis() - lastDiag >= 10000) {
    lastDiag = millis();
    Serial.printf("[diag] channel=%d, ESP-NOW frames heard=%lu\n", WiFi.channel(), (unsigned long)rxFrames);
  }

  while (tail != head) {                       // drain frames queued by the callback
    uint8_t len = ring[tail].len;
    memcpy(&rxf, &ring[tail].f, len);
    __sync_synchronize();
    tail = (tail + 1) % RING;
    if (rxf.magic != MAGIC || rxf.count > MAX_ENTRIES || len != HDR_LEN + rxf.count * sizeof(Entry)) continue;
    handleRx();
  }
}
