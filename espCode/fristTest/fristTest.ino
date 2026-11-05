#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include "battery.h"

// ── WiFi ──────────────────────────────────────────────────────────
const char* WIFI_SSID     = "IdoomFibre_Bh";
const char* WIFI_PASSWORD = "tMtkKH96";

// ── MQTT broker ───────────────────────────────────────────────────
const char* MQTT_BROKER = "192.168.100.35";
const int   MQTT_PORT   = 28883;
const char* MQTT_USER   = "admin";
const char* MQTT_PASS   = "ioseeds2026";

// ── IOSeeds IDs ───────────────────────────────────────────────────
const char* FARM_ID        = "cmuzxl6ym0012u8bi1wb492yk";
const char* FIELD_ID       = "cmuzxl6yx0013u8bi9qfvg25u";
const char* MCU_ID         = "cmuzxl6zi0016u8bixk8c69xi";
const char* SENSOR_ID      = "cmuzxl7020019u8biaynmuxoi"; // Sensor-A1-Moisture
const char* SENSOR_ID_TEMP = "cmuzxl709001au8bizrytcdun"; // Sensor-A1-Temp
const char* ACTUATOR_ID    = "cmuzxl70t001du8bifgcscybc";
const char* API_KEY        = "61f361be19768ed0d66da9ab2c31c12d4bd3167cfb7c4f960c4791b674aefb7a";

// ── Pins (battery pin is defined in battery.h) ────────────────────
#define DHT_PIN     22   // DHT11 data pin
#define SOIL_PIN    32   // Capacitive soil sensor (ADC)
#define LED_STATUS  16   // blue status LED
#define LED_1       33   // red LED
#define DHT_TYPE    DHT11

DHT dht(DHT_PIN, DHT_TYPE);

// ── Timing ────────────────────────────────────────────────────────
const unsigned long READ_INTERVAL   = 5000;   // read + publish every 5 s
const unsigned long STATUS_INTERVAL = 60000;  // MCU status every 60 s
const long          BLINK_NORMAL    = 1000;
const long          BLINK_ERROR     = 200;

unsigned long lastBlink  = 0;
unsigned long lastRead   = 0;
unsigned long lastStatus = 0;
bool          ledState   = false;
bool          dhtError   = false;

// ── Battery (latest reading, shared by every message) ─────────────
BatteryReading batt = {0, 0, 0};

void updateBattery() {
  batt = readBattery();
}

// ── Clients ───────────────────────────────────────────────────────
WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);

// PubSubClient only stores POINTERS to the will topic/payload,
// so they must live as globals.
char willTopic[256];
char willBuf[200];
char statusBuf[512];

// ── Topics ────────────────────────────────────────────────────────
String baseTopic() {
  return String("irrigation/") + FARM_ID + "/" + FIELD_ID + "/" + MCU_ID;
}
String statusTopic()   { return baseTopic() + "/status"; }
String ackTopic()      { return baseTopic() + "/ack"; }
String soilTopic()     { return baseTopic() + "/sensor/" + SENSOR_ID + "/data"; }
String tempTopic()     { return baseTopic() + "/sensor/" + SENSOR_ID_TEMP + "/data"; }
String actuatorTopic() { return baseTopic() + "/actuator/" + ACTUATOR_ID + "/state"; }

// ── Presence (MCU status + battery) ───────────────────────────────
void publishStatus(const char* status, const char* source) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]         = API_KEY;
  doc["status"]         = status;
  doc["source"]         = source;
  doc["batteryPercent"] = batt.percent;
  doc["batteryVoltage"] = batt.voltage;

  serializeJson(doc, statusBuf);

  String topic = statusTopic();
  bool ok = mqtt.publish(topic.c_str(), statusBuf, true); // retained
  Serial.printf("📡 Status %s (%s) → %s\n", status, source, ok ? "✅" : "❌ FAILED");
}

// ── Command acknowledgements ──────────────────────────────────────
// status: "delivered" | "executed" | "failed"
void publishAck(const char* commandId, const char* status, const char* message) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]    = API_KEY;
  doc["commandId"] = commandId;
  doc["status"]    = status;
  if (strlen(message) > 0) doc["message"] = message;

  char buf[256];
  serializeJson(doc, buf);

  bool ok = mqtt.publish(ackTopic().c_str(), buf);
  Serial.printf("📨 Ack %s → %s (%s) %s\n", commandId, status, message, ok ? "✅" : "❌ FAILED");
}

// ── Actuator ──────────────────────────────────────────────────────
bool executeActuator(bool targetState) {
  // TODO(real hardware): drive the relay/pin and verify the actuator.
  Serial.println(targetState ? "🔓 OPEN (relay ON)" : "🔒 CLOSED (relay OFF)");
  return true;
}

void reportActuatorState(bool state) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]         = API_KEY;
  doc["state"]          = state;
  doc["batteryPercent"] = batt.percent;

  char buf[256];
  serializeJson(doc, buf);

  bool ok = mqtt.publish(actuatorTopic().c_str(), buf);
  Serial.printf("🔁 Actuator %s (batt %.0f%%) — %s\n",
                state ? "OPEN" : "CLOSED", batt.percent, ok ? "✅" : "❌ FAILED");
}

// ── MQTT callback ─────────────────────────────────────────────────
void onMessage(char* topic, byte* payload, unsigned int length) {
  Serial.println("\n📥 Message received: " + String(topic));

  // Config topics (actuators / sensors / ...) — just log them.
  if (!String(topic).endsWith("/cmd")) {
    Serial.print("   ⚙️ Config payload: ");
    Serial.write(payload, length);
    Serial.println();
    return;
  }

  StaticJsonDocument<512> doc;
  DeserializationError err = deserializeJson(doc, payload, length);
  if (err) {
    Serial.println("❌ JSON parse error: " + String(err.c_str()));
    return;
  }

  bool        targetState = doc["targetState"] | false;
  const char* commandId   = doc["commandId"] | "unknown";

  // 1) Confirm receipt
  publishAck(commandId, "delivered", "cmd_received");

  // 2) Execute and report
  if (executeActuator(targetState)) {
    publishAck(commandId, "executed", targetState ? "opened" : "closed");
    reportActuatorState(targetState);
  } else {
    publishAck(commandId, "failed", "actuator_unreachable");
  }
}

// ── Sensor publications (each carries the battery percentage) ─────
// Soil: only the RAW ADC value is sent; the app converts it to %.
void sendSoilMoistureData(int rawSoil) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]         = API_KEY;
  doc["sensorId"]       = SENSOR_ID;
  doc["rawValue"]       = rawSoil;
  doc["unit"]           = "%";
  doc["timestamp"]      = millis();
  doc["batteryPercent"] = batt.percent;
  doc["batteryVoltage"] = batt.voltage;

  char buf[256];
  serializeJson(doc, buf);

  bool ok = mqtt.publish(soilTopic().c_str(), buf);
  Serial.printf("💧 Soil raw %d | batt %.0f%% %.2fV — %s\n",
                rawSoil, batt.percent, batt.voltage, ok ? "✅" : "❌ FAILED");
}

void sendTemperatureData(float temperature) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]         = API_KEY;
  doc["sensorId"]       = SENSOR_ID_TEMP;
  doc["value"]          = temperature;
  doc["unit"]           = "°C";
  doc["timestamp"]      = millis();
  doc["batteryPercent"] = batt.percent;
  doc["batteryVoltage"] = batt.voltage;

  char buf[256];
  serializeJson(doc, buf);

  bool ok = mqtt.publish(tempTopic().c_str(), buf);
  Serial.printf("🌡️  Temp %.1f°C — %s\n", temperature, ok ? "✅" : "❌ FAILED");
}

// ── Connections ───────────────────────────────────────────────────
void connectWifi() {
  Serial.print("📶 Connecting to WiFi");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  while (WiFi.status() != WL_CONNECTED) {
    delay(1000);
    Serial.print(".");
  }
  Serial.println("\n✅ WiFi connected — IP: " + WiFi.localIP().toString());
}

void connectMQTT() {
  while (!mqtt.connected()) {
    Serial.print("🔌 Connecting to MQTT...");

    // Last Will: broker publishes OFFLINE if we drop without a clean DISCONNECT.
    StaticJsonDocument<256> willDoc;
    willDoc["apiKey"] = API_KEY;
    willDoc["status"] = "OFFLINE";
    willDoc["source"] = "will";
    serializeJson(willDoc, willBuf);
    statusTopic().toCharArray(willTopic, sizeof(willTopic));

    if (mqtt.connect("esp32-ioseeds", MQTT_USER, MQTT_PASS,
                     willTopic, 1, true, willBuf)) {
      Serial.println(" ✅ Connected!");

      // ONLINE overrides the retained will, with the current battery.
      publishStatus("ONLINE", "connect");

      String cmdTopic       = baseTopic() + "/actuator/" + ACTUATOR_ID + "/cmd";
      String actuatorsTopic = baseTopic() + "/actuators";
      String sensorsTopic   = baseTopic() + "/sensors";
      mqtt.subscribe(cmdTopic.c_str(), 1);
      mqtt.subscribe(actuatorsTopic.c_str(), 1);
      mqtt.subscribe(sensorsTopic.c_str(), 1);

      reportActuatorState(false);
    } else {
      Serial.printf(" ❌ Failed rc=%d — retry in 5s\n", mqtt.state());
      delay(5000);
    }
  }
}

// ── Setup ─────────────────────────────────────────────────────────
void setup() {
  Serial.begin(9600);
  delay(1000);

  pinMode(LED_STATUS, OUTPUT);
  pinMode(LED_1,      OUTPUT);
  digitalWrite(LED_STATUS, LOW);
  digitalWrite(LED_1,      LOW);

  dht.begin();

  // Soil probe: 12-bit, full 0-3.3 V range
  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_PIN, ADC_11db);

  // Battery pin: narrow range (set up inside battery.h)
  batteryBegin();

  Serial.println("\n🌱 IOSeeds ESP32 starting...");

  // Read the battery before connecting so the first ONLINE carries it.
  updateBattery();
  Serial.printf("🔋 Battery %.2f V (%.0f %%)\n", batt.voltage, batt.percent);

  connectWifi();

  mqtt.setBufferSize(2048);
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(onMessage);
}

// ── Loop ──────────────────────────────────────────────────────────
void loop() {
  if (!mqtt.connected()) {
    publishStatus("OFFLINE", "disconnect");
    connectMQTT();
  }
  mqtt.loop();

  unsigned long now = millis();

  // ── Read sensors + publish every READ_INTERVAL ──────────────────
  if (now - lastRead >= READ_INTERVAL) {
    lastRead = now;

    // 1) Battery: read voltage → calibrate → percentage
    updateBattery();
    bool battLow = batt.percent < 20.0;

    // 2) Sensors
    float temperature = dht.readTemperature();
    float humidity    = dht.readHumidity();
    dhtError          = isnan(temperature) || isnan(humidity);
    int   rawSoil     = analogRead(SOIL_PIN);

    // 3) Publish (each message carries the battery percentage)
    sendSoilMoistureData(rawSoil);
    if (!isnan(temperature)) sendTemperatureData(temperature);

    // Red LED = sensor error or low battery
    digitalWrite(LED_1, (dhtError || battLow) ? HIGH : LOW);

    Serial.println("------------------------------");
    if (dhtError) Serial.println("DHT11 ERROR - check GPIO22 wiring");
    else          Serial.printf("Temp %.1f C | Humidity %.1f %%\n", temperature, humidity);
    Serial.printf("Soil raw %d\n", rawSoil);
    Serial.printf("Battery pin %.0f mV → %.2f V (%.0f %%)%s\n",
                  batt.pinMv, batt.voltage, batt.percent, battLow ? "  ⚠️ LOW" : "");
    Serial.println("------------------------------\n");
  }

  // ── Periodic MCU status (keeps the MCU battery current) ─────────
  if (now - lastStatus >= STATUS_INTERVAL) {
    lastStatus = now;
    publishStatus("ONLINE", "status");
  }

  // ── Blue status LED blink (non-blocking) ────────────────────────
  long blinkInterval = dhtError ? BLINK_ERROR : BLINK_NORMAL;
  if (now - lastBlink >= (unsigned long)blinkInterval) {
    lastBlink = now;
    ledState  = !ledState;
    digitalWrite(LED_STATUS, ledState ? HIGH : LOW);
  }
}