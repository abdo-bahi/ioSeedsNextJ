#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>

// ── WiFi ──────────────────────────────────────────────────────────
const char* WIFI_SSID     = "IdoomFibre_Bh";
const char* WIFI_PASSWORD = "tMtkKH96";

// ── MQTT broker ───────────────────────────────────────────────────
const char* MQTT_BROKER = "192.168.100.35";
const int   MQTT_PORT   = 28883;
const char* MQTT_USER   = "admin";
const char* MQTT_PASS   = "ioseeds2026";

// ── IOSeeds IDs ───────────────────────────────────────────────────
const char* FARM_ID     = "cmuzxl6ym0012u8bi1wb492yk";
const char* FIELD_ID    = "cmuzxl6yx0013u8bi9qfvg25u";
const char* MCU_ID      = "cmuzxl6zi0016u8bixk8c69xi";
const char* SENSOR_ID   = "cmuzxl7020019u8biaynmuxoi"; // Sensor-A1-Moisture
const char* SENSOR_ID_TEMP = "cmuzxl709001au8bizrytcdun"; // Sensor-A1-Temp
const char* ACTUATOR_ID = "cmuzxl70t001du8bifgcscybc";
// The API key the app printed ONCE for this MCU. Never commit a real key.
const char* API_KEY     = "PASTE_THIS_MCUS_API_KEY_HERE";

// ── Pins ──────────────────────────────────────────────────────────
#define DHT_PIN     22   // DHT11 data pin
#define SOIL_PIN    32   // Capacitive soil sensor (ADC)
#define BATTERY_PIN 34   // Battery voltage divider
#define LED_STATUS  16   // LedLink — blue status LED
#define LED_1       33   // Led1 — red LED
#define DHT_TYPE    DHT11

DHT dht(DHT_PIN, DHT_TYPE);

// ── Timing ────────────────────────────────────────────────────────
const unsigned long READ_INTERVAL  = 5000;  // read + publish every 5s
const unsigned long STATUS_INTERVAL = 60000; // refresh MCU battery/status every 60s
const long          BLINK_NORMAL   = 1000;
const long          BLINK_ERROR    = 200;

unsigned long lastBlink  = 0;
unsigned long lastRead   = 0;
unsigned long lastStatus = 0;
bool          ledState  = false;
bool          dhtError  = false;
float         battPct   = 0;

// ── Clients ───────────────────────────────────────────────────────
WiFiClient   wifiClient;
PubSubClient mqtt(wifiClient);

// PubSubClient only stores POINTERS to the will topic/payload,
// so they must live as globals.
char willTopic[256];
char willBuf[200];
char statusBuf[512];

// ── Build stamp (shown in status + debug reports) ─────────────────
#define FW_VERSION "2026-10-31-battprobe"

// ── Forward declarations ──────────────────────────────────────────
void reportActuatorState(bool state);
void publishStatus(const char* status, const char* source);
void connectWifi();

// ── Battery probe state (radio-off open-circuit measurement) ──────
bool  battProbePending = false;  // requested, not measured yet
bool  battProbeReady   = false;  // measured, waiting for the link to come back
bool  quietReconnect   = false;  // skip the spurious OFFLINE after a probe
float probeMvOn        = 0;      // pin voltage with WiFi running
const int BATT_PROBE_N = 4;
float probeMvOff[BATT_PROBE_N];  // pin voltage with the radio off

// ── Battery ───────────────────────────────────────────────────────
// The 012592 board feeds the battery through a HIGH-RATIO onboard divider
// into GPIO34. The ratio differs between board revisions (the ESPHome
// community measured 49:1 on theirs), so it is calibrated against the
// actual pin voltage on this unit: 142 mV at ~3.69 V → ratio 26.
//
// At this ratio the pin only sees ~140 mV, deep in the ESP32 ADC's noise
// floor, so the raw count is useless. analogReadMilliVolts() uses the eFuse
// calibration data and is stable here; analogRead() collapses when sampled
// in tight loops because the divider cannot recharge the sample-and-hold.
// DIVIDER_RATIO = battery voltage / pin voltage.
#define BATTERY_DIVIDER 26.0f
#define ADC_MAX         4095.0f
#define ADC_VREF        3.3f

// 0 dB covers 0-950 mV with ~4x finer steps than 11 dB (0-3.3 V),
// which matters because the pin only carries ~140 mV.
#define BATTERY_ATTEN   ADC_0db

int   batteryPin     = BATTERY_PIN;
float batteryDivider = BATTERY_DIVIDER;

// Average 16 samples to smooth out ADC noise.
int readBatteryRaw() {
  uint32_t sum = 0;
  for (int i = 0; i < 16; i++) {
    sum += analogRead(batteryPin);
    delay(2);
  }
  return (int)(sum / 16);
}

// Calibrated pin voltage in millivolts (compensates the ADC offset).
float readBatteryMilliVolts() {
  uint32_t sum = 0;
  for (int i = 0; i < 16; i++) {
    sum += analogReadMilliVolts(batteryPin);
    delay(2);
  }
  return sum / 16.0f;
}

// Slow variant: high-ratio dividers have a high source impedance, and the
// ADC's sample-and-hold needs time to recover between conversions. Sampling
// 50 ms apart gives the divider time to recharge the pin.
float readBatteryMilliVoltsSlow() {
  uint32_t sum = 0;
  const int n = 8;
  for (int i = 0; i < n; i++) {
    delay(50);
    sum += analogReadMilliVolts(batteryPin);
  }
  return sum / (float)n;
}

// Sample the battery pin at a given attenuation (caller restores BATTERY_ATTEN).
float readBatteryMvAt(adc_attenuation_t atten) {
  analogSetPinAttenuation(batteryPin, atten);
  delay(10);
  uint32_t sum = 0;
  for (int i = 0; i < 8; i++) {
    sum += analogReadMilliVolts(batteryPin);
    delay(20);
  }
  return sum / 8.0f;
}

float batteryVoltageFromMv(float mv) {
  return (mv / 1000.0f) * batteryDivider;
}

float readBatteryVoltage() {
  return batteryVoltageFromMv(readBatteryMilliVolts());
}

// Diagnostic: show what every ADC1 pin currently reads, so we can tell
// which pin the battery divider is really wired to.
// GPIO32 is included as a sanity reference (soil sensor ≈ 2.8 V).
// GPIO33 is skipped: it is the red LED output, not usable as an input.
const int ADC_PROBE_PINS[] = { 32, 34, 35, 36, 37, 38, 39 };
const int ADC_PROBE_COUNT  = 7;

void scanBatteryPins() {
  Serial.println("ADC scan (calibrated mV):");
  for (int i = 0; i < ADC_PROBE_COUNT; i++) {
    Serial.printf("  GPIO%-2d %4d mV\n",
                  ADC_PROBE_PINS[i], analogReadMilliVolts(ADC_PROBE_PINS[i]));
  }
}

float batteryPercent(float voltage) {
  // 18650 discharge curve (low current), non-linear — a linear 3.0-4.2 V map
  // reads far too optimistic in the middle of the range.
  static const float kCurve[][2] = {
    {3.00, 0},   {3.30, 5},   {3.40, 10},  {3.50, 20},  {3.60, 30},
    {3.65, 40},  {3.70, 50},  {3.75, 60},  {3.80, 70},  {3.90, 80},
    {4.00, 90},  {4.10, 95},  {4.20, 100},
  };
  const int n = sizeof(kCurve) / sizeof(kCurve[0]);

  if (voltage <= kCurve[0][0])       return kCurve[0][1];
  if (voltage >= kCurve[n - 1][0])   return kCurve[n - 1][1];

  for (int i = 1; i < n; i++) {
    if (voltage <= kCurve[i][0]) {
      float v0 = kCurve[i - 1][0], p0 = kCurve[i - 1][1];
      float v1 = kCurve[i][0],     p1 = kCurve[i][1];
      return p0 + (voltage - v0) * (p1 - p0) / (v1 - v0);
    }
  }
  return 0;
}

// ── Topics ────────────────────────────────────────────────────────
String baseTopic() {
  return String("irrigation/") + FARM_ID + "/" + FIELD_ID + "/" + MCU_ID;
}
String statusTopic()   { return baseTopic() + "/status"; }
String ackTopic()      { return baseTopic() + "/ack"; }
String soilTopic()     { return baseTopic() + "/sensor/" + SENSOR_ID + "/data"; }
String tempTopic()     { return baseTopic() + "/sensor/" + SENSOR_ID_TEMP + "/data"; }
String actuatorTopic() { return baseTopic() + "/actuator/" + ACTUATOR_ID + "/state"; }

// ── Presence ──────────────────────────────────────────────────────
void publishStatus(const char* status, const char* source) {
  StaticJsonDocument<256> doc;
  float battVoltage     = readBatteryVoltage();
  doc["apiKey"]         = API_KEY;
  doc["status"]         = status;
  doc["source"]         = source;
  doc["batteryPercent"] = batteryPercent(battVoltage);
  doc["batteryVoltage"] = battVoltage;

  serializeJson(doc, statusBuf);

  String topic = statusTopic();
  bool ok = mqtt.publish(topic.c_str(), statusBuf, true); // retained
  Serial.printf("📡 Status %s (%s) → %s %s\n", status, source, topic.c_str(), ok ? "✅" : "❌ FAILED");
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

  String topic = ackTopic();
  bool ok = mqtt.publish(topic.c_str(), buf);
  Serial.printf("📨 Ack %s → %s (%s) %s\n", commandId, status, message, ok ? "✅" : "❌ FAILED");
}

// Physically operate the actuator. Returns false when the actuator is
// unreachable or the action could not be completed (→ "failed" ack).
bool executeActuator(bool targetState) {
  // TODO(real hardware): drive the relay/pin and verify the actuator.
  Serial.println(targetState ? "🔓 OPEN (relay ON)" : "🔒 CLOSED (relay OFF)");
  return true;
}

// ── /debug channel ────────────────────────────────────────────────
// Publish JSON to  <base>/debug  and the board answers on
// <base>/debug/report. Supported commands:
//   {"cmd":"scan"}                → read every ADC1 pin + battery details
//   {"cmd":"battery"}             → radio-off open-circuit battery probe
//   {"cmd":"batteryPin","pin":35} → switch the battery pin
//   {"cmd":"divider","divider":26} → change the divider ratio live
void publishDebugReport(const char* requestId) {
  StaticJsonDocument<1024> doc;
  doc["requestId"]  = requestId;
  doc["fw"]         = FW_VERSION;
  doc["batteryPin"] = batteryPin;
  doc["divider"]    = batteryDivider;

  JsonObject adc = doc.createNestedObject("adc");
  for (int i = 0; i < ADC_PROBE_COUNT; i++) {
    int pin = ADC_PROBE_PINS[i];
    analogSetPinAttenuation(pin, ADC_11db);   // uniform 0-3.3 V scale below
    int raw = analogRead(pin);
    char key[8];
    snprintf(key, sizeof(key), "%d", pin);
    JsonObject entry = adc.createNestedObject(key);
    entry["raw"] = raw;
    entry["v"]   = (raw / ADC_MAX) * ADC_VREF;  // voltage at the pin
  }

  // Attenuation comparison: the pin carries only ~140 mV, so 0 dB resolves
  // ~4x finer than 11 dB. Both are reported so the better one can be kept.
  float battMv0db  = readBatteryMvAt(ADC_0db);
  float battMv11db = readBatteryMvAt(ADC_11db);
  analogSetPinAttenuation(batteryPin, BATTERY_ATTEN);

  int   battRaw = readBatteryRaw();
  float battMv  = readBatteryMilliVolts();
  float battMvSlow = readBatteryMilliVoltsSlow();
  doc["batteryRaw"]     = battRaw;
  doc["batteryMv"]      = battMv;
  doc["batteryMvSlow"]  = battMvSlow;
  doc["batteryMv0db"]   = battMv0db;
  doc["batteryMv11db"]  = battMv11db;
  doc["batteryVoltage"] = batteryVoltageFromMv(battMv);
  doc["batteryPercent"] = batteryPercent(batteryVoltageFromMv(battMv));
  doc["batteryVoltageSlow"] = batteryVoltageFromMv(battMvSlow);
  doc["batteryPercentSlow"] = batteryPercent(batteryVoltageFromMv(battMvSlow));

  String payload;
  serializeJson(doc, payload);
  String topic = baseTopic() + "/debug/report";
  mqtt.publish(topic.c_str(), payload.c_str());
  Serial.println("🔧 " + payload);
}

// ── Open-circuit battery probe ────────────────────────────────────
// Turns the radio off for a moment so the cell is measured without the
// ESP32's transmit current. The difference to the loaded reading is IR
// drop: holder contact resistance, thin wiring, or a tired cell.
void runBatteryProbe() {
  battProbePending = false;

  // 1) Loaded reading, radio on (represents what the app normally sees).
  uint32_t onSum = 0;
  for (int i = 0; i < 8; i++) {
    onSum += analogReadMilliVolts(batteryPin);
    delay(50);
  }
  probeMvOn = onSum / 8.0f;

  // 2) Quiet reading: clean MQTT disconnect (no LWT), radio fully off.
  mqtt.disconnect();
  WiFi.disconnect(true);
  WiFi.mode(WIFI_OFF);
  delay(500);                     // let the ADC input settle

  for (int i = 0; i < BATT_PROBE_N; i++) {
    probeMvOff[i] = analogReadMilliVolts(batteryPin);
    delay(250);                   // 4 samples over ~1 s
  }

  // 3) Back online; the report is published from the loop.
  WiFi.mode(WIFI_STA);
  connectWifi();
  quietReconnect = true;
  battProbeReady = true;
}

void publishBatteryProbeReport() {
  StaticJsonDocument<512> doc;
  doc["requestId"]  = "battery";
  doc["fw"]         = FW_VERSION;
  doc["batteryPin"] = batteryPin;
  doc["divider"]    = batteryDivider;

  float mvOff = probeMvOff[0];
  doc["mvOn"]       = probeMvOn;
  doc["voltageOn"]  = batteryVoltageFromMv(probeMvOn);
  doc["percentOn"]  = batteryPercent(batteryVoltageFromMv(probeMvOn));
  doc["mvOff"]      = mvOff;
  doc["voltageOff"] = batteryVoltageFromMv(mvOff);
  doc["percentOff"] = batteryPercent(batteryVoltageFromMv(mvOff));

  JsonArray off = doc.createNestedArray("mvOffSeries");
  for (int i = 0; i < BATT_PROBE_N; i++) off.add(probeMvOff[i]);

  doc["sagPinMv"] = probeMvOn - mvOff;
  doc["sagCellV"] = ((probeMvOn - mvOff) / 1000.0f) * batteryDivider;

  String payload;
  serializeJson(doc, payload);
  String topic = baseTopic() + "/debug/report";
  mqtt.publish(topic.c_str(), payload.c_str());
  Serial.println("🔧 " + payload);
}

void handleDebug(byte* payload, unsigned int length) {
  StaticJsonDocument<256> doc;
  if (deserializeJson(doc, payload, length)) {
    doc.clear();  // accept a bare payload such as "scan"
  }

  const char* cmd = doc["cmd"] | "scan";

  // Radio-off measurement must not run inside the MQTT callback.
  if (strcmp(cmd, "battery") == 0) {
    battProbePending = true;
    Serial.println("🔧 battery probe queued");
    return;
  }

  if (doc.containsKey("pin")) {
    batteryPin = doc["pin"].as<int>();
    analogSetPinAttenuation(batteryPin, BATTERY_ATTEN);
  }
  if (doc.containsKey("divider")) {
    batteryDivider = doc["divider"].as<float>();
  }

  battPct = batteryPercent(readBatteryVoltage());
  Serial.printf("🔧 debug cmd=%s pin=%d divider=%.2f\n",
                cmd, batteryPin, batteryDivider);

  publishDebugReport(doc["id"] | "scan");
}

// ── MQTT callback ─────────────────────────────────────────────────
void onMessage(char* topic, byte* payload, unsigned int length) {
  Serial.println("\n📥 Message received!");
  Serial.println("   Topic: " + String(topic));

  // Hardware debug requests come back on <base>/debug/report.
  if (String(topic).endsWith("/debug")) {
    handleDebug(payload, length);
    return;
  }

  // Config topics (actuators / sensors / schedules / ...) — retained
  // full-list snapshots; just log them.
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

  // 1) Confirm receipt → dashboard command becomes "delivered".
  publishAck(commandId, "delivered", "cmd_received");
  Serial.printf("   commandId: %s\n", commandId);

  // 2) Execute and report executed / failed back to the dashboard.
  if (executeActuator(targetState)) {
    publishAck(commandId, "executed", targetState ? "opened" : "closed");
    reportActuatorState(targetState);
  } else {
    publishAck(commandId, "failed", "actuator_unreachable");
  }
}

// ── Soil moisture publication (Sensor-A1-Moisture) ─────────────────
// Only the RAW ADC value is sent. The app converts it to % using the
// sensor's configured min/max analogue + converted ranges.
void sendSoilMoistureData(int rawSoil,
                          float battVoltage, float battPctValue) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]         = API_KEY;
  doc["sensorId"]       = SENSOR_ID;
  doc["rawValue"]       = rawSoil;
  doc["unit"]           = "%";
  doc["timestamp"]      = millis();
  doc["batteryPercent"] = battPctValue;
  doc["batteryVoltage"] = battVoltage;

  char buf[256];
  serializeJson(doc, buf);

  String topic = soilTopic();
  bool ok = mqtt.publish(topic.c_str(), buf);
  Serial.printf("💧 Soil raw %d (app converts) | batt %.0f%% %.2fV — %s\n",
                rawSoil, battPctValue, battVoltage, ok ? "✅" : "❌ FAILED");
}

// ── Temperature publication (DHT11 → Sensor-A1-Temp) ──────────────
// The DHT11 already returns a calibrated temperature, so the digital
// value is sent directly (no raw ADC conversion needed).
void sendTemperatureData(float temperature,
                         float battVoltage, float battPctValue) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]         = API_KEY;
  doc["sensorId"]       = SENSOR_ID_TEMP;
  doc["value"]          = temperature;
  doc["unit"]           = "°C";
  doc["timestamp"]      = millis();
  doc["batteryPercent"] = battPctValue;
  doc["batteryVoltage"] = battVoltage;

  char buf[256];
  serializeJson(doc, buf);

  String topic = tempTopic();
  bool ok = mqtt.publish(topic.c_str(), buf);
  Serial.printf("🌡️  Temp %.1f°C — %s\n", temperature, ok ? "✅" : "❌ FAILED");
}

// ── Actuator state publication ────────────────────────────────────
void reportActuatorState(bool state) {
  StaticJsonDocument<256> doc;
  doc["apiKey"]         = API_KEY;
  doc["state"]          = state;
  doc["batteryPercent"] = battPct;

  char buf[256];
  serializeJson(doc, buf);

  String topic = actuatorTopic();
  bool ok = mqtt.publish(topic.c_str(), buf);
  Serial.printf("🔁 Actuator state %s (batt %.0f%%) — %s\n",
                state ? "OPEN" : "CLOSED", battPct, ok ? "✅" : "❌ FAILED");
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

    // LWT: broker publishes OFFLINE if we drop without a clean DISCONNECT.
    StaticJsonDocument<256> willDoc;
    willDoc["apiKey"] = API_KEY;
    willDoc["status"] = "OFFLINE";
    willDoc["source"] = "will";
    serializeJson(willDoc, willBuf);
    statusTopic().toCharArray(willTopic, sizeof(willTopic));

    if (mqtt.connect("esp32-ioseeds", MQTT_USER, MQTT_PASS,
                     willTopic, 1, true, willBuf)) {
      Serial.println(" ✅ Connected!");

      // Report ONLINE (overrides the retained will) with the current battery.
      publishStatus("ONLINE", "connect");

      String cmdTopic = baseTopic() + "/actuator/" + ACTUATOR_ID + "/cmd";
      mqtt.subscribe(cmdTopic.c_str(), 1);
      Serial.println("📡 Subscribed to: " + cmdTopic);

      String debugTopic = baseTopic() + "/debug";
      mqtt.subscribe(debugTopic.c_str(), 1);
      Serial.println("📡 Subscribed to: " + debugTopic);

      String actuatorsTopic = baseTopic() + "/actuators";
      String sensorsTopic   = baseTopic() + "/sensors";
      mqtt.subscribe(actuatorsTopic.c_str(), 1);
      mqtt.subscribe(sensorsTopic.c_str(), 1);
      Serial.println("📡 Subscribed to: " + actuatorsTopic);
      Serial.println("📡 Subscribed to: " + sensorsTopic);

      // Publish the current actuator state once we are back online.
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

  // 12-bit range; the soil probe wants the full 0-3.3 V span.
  analogReadResolution(12);
  analogSetPinAttenuation(SOIL_PIN, ADC_11db);
  for (int i = 0; i < ADC_PROBE_COUNT; i++) {
    analogSetPinAttenuation(ADC_PROBE_PINS[i], ADC_11db);
  }
  // The battery divider output is tiny (~140 mV): use the narrow range.
  analogSetPinAttenuation(batteryPin, BATTERY_ATTEN);

  Serial.println("\n🌱 IOSeeds ESP32 starting...");
  Serial.println("DHT_PIN    : GPIO22");
  Serial.println("SOIL_PIN   : GPIO32");
  Serial.printf("BATTERY_PIN: GPIO%d\n", batteryPin);

  scanBatteryPins();

  // Read the battery before connecting so the first ONLINE status carries it.
  battPct = batteryPercent(readBatteryVoltage());

  connectWifi();

  mqtt.setBufferSize(2048);
  mqtt.setServer(MQTT_BROKER, MQTT_PORT);
  mqtt.setCallback(onMessage);
}

// ── Loop ──────────────────────────────────────────────────────────
void loop() {
  // The radio-off probe blocks for ~3 s, so it runs outside the callback.
  if (battProbePending) runBatteryProbe();

  if (!mqtt.connected()) {
    // Broker also fires the LWT; the worker dedupes, so only the first
    // OFFLINE produces a log/notification.
    if (!quietReconnect) publishStatus("OFFLINE", "disconnect");
    quietReconnect = false;
    connectMQTT();
  }
  mqtt.loop();

  // Publish the probe once the link is back.
  if (battProbeReady && mqtt.connected()) {
    battProbeReady = false;
    publishBatteryProbeReport();
  }

  unsigned long now = millis();

  // ── Read real sensors + publish every READ_INTERVAL ─────────────
  if (now - lastRead >= READ_INTERVAL) {
    lastRead = now;

    // DHT11
    float temperature = dht.readTemperature();
    float humidity    = dht.readHumidity();
    dhtError          = isnan(temperature) || isnan(humidity);

    // Capacitive soil moisture — raw ADC only (app converts to %)
    int rawSoil = analogRead(SOIL_PIN);

    // Battery — calibrated pin voltage × divider ratio
    int   battRaw     = readBatteryRaw();
    float battMv      = readBatteryMilliVolts();
    float battVoltage = batteryVoltageFromMv(battMv);
    battPct           = batteryPercent(battVoltage);
    bool  battLow     = battPct < 20.0;

    // 1) Soil moisture → Sensor-A1-Moisture
    sendSoilMoistureData(rawSoil, battVoltage, battPct);

    // 2) Temperature → Sensor-A1-Temp (only when the DHT read is valid)
    if (!isnan(temperature)) {
      sendTemperatureData(temperature, battVoltage, battPct);
    }

    // Red LED = sensor error or low battery
    digitalWrite(LED_1, (dhtError || battLow) ? HIGH : LOW);

    Serial.println("------------------------------");
    if (dhtError) {
      Serial.println("DHT11 ERROR - check GPIO22 wiring");
    } else {
      Serial.printf("Temp %.1f C | Humidity %.1f %%\n", temperature, humidity);
    }
    Serial.printf("Soil raw %d (converted in app)\n", rawSoil);
    Serial.printf("Battery raw %d / %.0f mV → %.2f V (%0.f %%)%s\n",
                  battRaw, battMv, battVoltage, battPct, battLow ? "  ⚠️ LOW" : "");
    Serial.println("------------------------------\n");
  }

  // ── Periodic status/battery refresh (keeps MCU battery current) ─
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
