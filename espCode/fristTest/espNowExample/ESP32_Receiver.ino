// IOSeeds GATEWAY - receives node packets over ESP-NOW (native esp_now.h)
// and publishes them to the MQTT broker through the router's Wi-Fi.
// Libraries: PubSubClient, ArduinoJson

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

// ── IOSeeds IDs shared by all nodes behind this gateway ──────────
const char* FARM_ID  = "cmuzxl6ym0012u8bi1wb492yk";
const char* FIELD_ID = "cmuzxl6yx0013u8bi9qfvg25u";
const char* API_KEY  = "61f361be19768ed0d66da9ab2c31c12d4bd3167cfb7c4f960c4791b674aefb7a";

// Each MCU has its own apiKey in your database. For now every node uses the
// same key; later, look it up here by mcuId so keys never travel over the air.
const char* apiKeyFor(const char* mcuId) { return API_KEY; }

// ── Packet: MUST be identical in the node ────────────────────────
struct __attribute__((packed)) Packet {
  char     mcuId[26];
  char     soilId[26];
  char     tempId[26];
  uint32_t seq;
  uint32_t uptimeMs;
  int16_t  tempX10;       // INT16_MIN = DHT error
  uint16_t soilRaw;
  uint8_t  battPct;
  uint16_t battMv;
};
static_assert(sizeof(Packet) == 93, "Packet size differs from the node");

// Packet being processed. It is a global so that no function signature
// needs the Packet type (the Arduino IDE auto-generates prototypes ABOVE
// this struct, which is what caused the "does not name a type" error).
Packet cur;

// ── Ring buffer: ESP-NOW callback (producer) -> loop() (consumer) ─
const uint8_t RING = 8;
Packet ring[RING];
volatile uint8_t head = 0, tail = 0;

// Wi-Fi task: check size, copy, return. Never publish from here.
void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len != sizeof(Packet)) return;
  uint8_t h = head, n = (h + 1) % RING;
  if (n == tail) return;                 // full: drop
  memcpy(&ring[h], data, len);
  __sync_synchronize();                  // data visible before the index moves
  head = n;
}

WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);

// One MQTT message per sensor, same topics and JSON as the original sketch.
void publishSensor(const char *sensorId, bool isSoil) {
  const Packet &p = cur;
  StaticJsonDocument<256> doc;
  doc["apiKey"]   = apiKeyFor(p.mcuId);
  doc["sensorId"] = sensorId;
  if (isSoil) { doc["rawValue"] = p.soilRaw;          doc["unit"] = "%"; }
  else        { doc["value"]    = p.tempX10 / 10.0f;  doc["unit"] = "°C"; }
  doc["timestamp"]      = p.uptimeMs;
  doc["batteryPercent"] = p.battPct;
  doc["batteryVoltage"] = p.battMv / 1000.0f;

  char buf[320];
  serializeJson(doc, buf);

  char topic[160];
  snprintf(topic, sizeof(topic), "irrigation/%s/%s/%s/sensor/%s/data",
           FARM_ID, FIELD_ID, p.mcuId, sensorId);

  bool ok = mqtt.publish(topic, buf);
  Serial.printf("  %s -> %s\n", isSoil ? "soil" : "temp", ok ? "OK" : "FAILED");
}

void handlePacket() {
  Packet &p = cur;
  // Frames come from the air: force string ends so we never read past them.
  p.mcuId[25] = p.soilId[25] = p.tempId[25] = '\0';
  Serial.printf("[RX] node %s #%lu soil=%u temp=%d batt=%u%%\n", p.mcuId, (unsigned long)p.seq,
                p.soilRaw, p.tempX10, p.battPct);

  publishSensor(p.soilId, true);
  if (p.tempX10 != INT16_MIN) publishSensor(p.tempId, false);   // skip temp on DHT error
}

void connectMQTT() {
  while (!mqtt.connected()) {
    Serial.print("Connecting to MQTT...");
    if (mqtt.connect("ioseeds-gateway", MQTT_USER, MQTT_PASS)) Serial.println(" connected");
    else { Serial.printf(" failed rc=%d, retry in 5s\n", mqtt.state()); delay(5000); }
  }
}

void setup() {
  Serial.begin(115200);

  // 1) Join the router. ESP-NOW then automatically uses the router's channel.
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);                  // modem sleep can make ESP-NOW miss frames
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting to Wi-Fi");
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.println("\nIP: " + WiFi.localIP().toString());
  Serial.println("Gateway MAC: " + WiFi.macAddress());
  Serial.printf(">>> Wi-Fi CHANNEL = %d  (set CHANNEL to this in the node)\n", WiFi.channel());

  // 2) ESP-NOW: only a receive callback is needed, no peers on this side.
  if (esp_now_init() != ESP_OK) { Serial.println("esp_now_init failed"); while (true) delay(1000); }
  esp_now_register_recv_cb(onRecv);

  // 3) MQTT
  mqtt.setBufferSize(512);
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
}

void loop() {
  if (!mqtt.connected()) connectMQTT();
  mqtt.loop();

  while (tail != head) {                 // drain packets queued by the callback
    cur = ring[tail];
    __sync_synchronize();
    tail = (tail + 1) % RING;
    handlePacket();
  }
}
