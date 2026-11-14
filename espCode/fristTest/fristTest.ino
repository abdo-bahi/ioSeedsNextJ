// IOSeeds sensor NODE - reads sensors, sends them to the gateway over ESP-NOW (native esp_now.h)
// No Wi-Fi network and no MQTT on this board.

#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <esp_idf_version.h>
#include <DHT.h>
#include "battery.h"

// ── Radio ─────────────────────────────────────────────────────────
const uint8_t GATEWAY_MAC[6] = {0x08, 0xB6, 0x1F, 0xBA, 0x00, 0xB0};
const uint8_t CHANNEL = 8;   // MUST equal your router's channel (the gateway prints it at boot)

// ── IOSeeds IDs of THIS node (sent inside every packet) ──────────
const char* MCU_ID         = "cmuzxl6zi0016u8bixk8c69xi";
const char* SENSOR_ID      = "cmuzxl7020019u8biaynmuxoi"; // Sensor-A1-Moisture
const char* SENSOR_ID_TEMP = "cmuzxl709001au8bizrytcdun"; // Sensor-A1-Temp

// ── Pins ──────────────────────────────────────────────────────────
#define DHT_PIN    22
#define SOIL_PIN   32
#define LED_STATUS 16   // blue: blinks (fast = problem)
#define LED_1      33   // red : DHT error / low battery / last send failed
#define DHT_TYPE   DHT11
DHT dht(DHT_PIN, DHT_TYPE);

// ── Timing ────────────────────────────────────────────────────────
const unsigned long READ_INTERVAL = 5000;
const long BLINK_NORMAL = 1000, BLINK_ERROR = 200;

// ── Packet: MUST be identical in the gateway ─────────────────────
struct __attribute__((packed)) Packet {
  char     mcuId[26];     // 25-char cuid + '\0'
  char     soilId[26];
  char     tempId[26];
  uint32_t seq;           // sequence number
  uint32_t uptimeMs;      // used as "timestamp", like your original sketch
  int16_t  tempX10;       // tenths of °C (265 = 26.5); INT16_MIN = DHT error
  uint16_t soilRaw;       // raw ADC
  uint8_t  battPct;       // 0..100
  uint16_t battMv;        // battery millivolts
};
static_assert(sizeof(Packet) == 93, "Packet size differs from the gateway");

BatteryReading batt = {0, 0, 0};
uint32_t seq = 0;
unsigned long lastRead = 0, lastBlink = 0;
bool ledState = false, dhtError = false, battLow = false;
volatile bool sendFailed = false;

// Wi-Fi task: just record the result. (Callback signature changed in ESP-IDF 5.5.)
#if ESP_IDF_VERSION >= ESP_IDF_VERSION_VAL(5, 5, 0)
void onSent(const esp_now_send_info_t *info, esp_now_send_status_t status) {
#else
void onSent(const uint8_t *mac, esp_now_send_status_t status) {
#endif
  sendFailed = (status != ESP_NOW_SEND_SUCCESS);
}

void setup() {
  Serial.begin(115200);
  pinMode(LED_STATUS, OUTPUT);
  pinMode(LED_1, OUTPUT);
  dht.begin();
  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_PIN, ADC_11db);
  batteryBegin();

  WiFi.mode(WIFI_STA);
  WiFi.setChannel(CHANNEL);
  while (!WiFi.STA.started()) delay(10);
  Serial.println("Node MAC: " + WiFi.macAddress());

  if (esp_now_init() != ESP_OK) { Serial.println("esp_now_init failed"); while (true) delay(1000); }
  esp_now_register_send_cb(onSent);

  esp_now_peer_info_t peer = {};
  memcpy(peer.peer_addr, GATEWAY_MAC, 6);
  peer.channel = CHANNEL;
  peer.ifidx   = WIFI_IF_STA;
  peer.encrypt = false;
  if (esp_now_add_peer(&peer) != ESP_OK) { Serial.println("add_peer failed"); while (true) delay(1000); }
}

void loop() {
  unsigned long now = millis();

  if (now - lastRead >= READ_INTERVAL) {
    lastRead = now;

    batt    = readBattery();
    battLow = batt.percent < 20.0;

    float t = dht.readTemperature();
    float h = dht.readHumidity();
    dhtError = isnan(t) || isnan(h);

    Packet p = {};
    strlcpy(p.mcuId,  MCU_ID,         sizeof(p.mcuId));
    strlcpy(p.soilId, SENSOR_ID,      sizeof(p.soilId));
    strlcpy(p.tempId, SENSOR_ID_TEMP, sizeof(p.tempId));
    p.seq      = seq++;
    p.uptimeMs = now;
    p.tempX10  = dhtError ? INT16_MIN : (int16_t)lroundf(t * 10);
    p.soilRaw  = analogRead(SOIL_PIN);
    p.battPct  = (uint8_t)constrain(lroundf(batt.percent), 0, 100);
    p.battMv   = (uint16_t)lroundf(batt.voltage * 1000);

    esp_err_t err = esp_now_send(GATEWAY_MAC, (const uint8_t *)&p, sizeof(p));
    Serial.printf("[TX] #%lu soil=%u temp=%s batt=%u%% -> %s\n", (unsigned long)p.seq, p.soilRaw,
                  dhtError ? "ERR" : String(t, 1).c_str(), p.battPct, err == ESP_OK ? "queued" : "queue error");
  }

  // LEDs (non-blocking)
  digitalWrite(LED_1, (dhtError || battLow || sendFailed) ? HIGH : LOW);
  long interval = (dhtError || sendFailed) ? BLINK_ERROR : BLINK_NORMAL;
  if (now - lastBlink >= (unsigned long)interval) {
    lastBlink = now;
    ledState = !ledState;
    digitalWrite(LED_STATUS, ledState);
  }
}
