// IOSeeds MESH NODE - sensor + (optional) actuator + relay, native esp_now.h
//
// Everything on the air is a Frame holding a list of Entry = (id, mac, data).
//   UP   frames: node reports travelling toward the gateway
//   DOWN frames: commands/config travelling from the gateway to nodes
// Every transmission is a BROADCAST; each node decides by ID what to do.
//
// NOTE: functions below only use simple types (uint8_t, ...) in their signatures and
// work on the globals rxf/txf, because the Arduino IDE generates prototypes above
// the struct definitions (that caused the earlier "'Packet' does not name a type").

#include <Arduino.h>
#include <WiFi.h>
#include <esp_now.h>
#include <DHT.h>
#include "battery.h"

// ── Per-node settings ─────────────────────────────────────────────
const uint16_t MY_ID     = 1;    // short numeric ID of THIS board: unique per node, stored in your DB
const uint8_t  CHANNEL   = 1;    // MUST equal the router's channel (gateway prints it)
const uint8_t  TTL_START = 3;    // max relay hops
uint16_t       intervalSec = 5;  // report interval; changed remotely by a "config" entry

#define DHT_PIN    22
#define SOIL_PIN   32
#define LED_STATUS 16   // blue: blinks (fast = DHT error)
#define LED_1      33   // red : DHT error or low battery
#define DHT_TYPE   DHT11
DHT dht(DHT_PIN, DHT_TYPE);

// ── Frame format: MUST be identical in the gateway ────────────────
const uint8_t MAGIC = 0xA7;
const uint8_t DIR_UP = 1, DIR_DOWN = 2;
const uint8_t KIND_REPORT = 1, KIND_CMD = 2, KIND_CONFIG = 3;
const uint8_t MAX_ENTRIES = 12;
const uint8_t HDR_LEN = 6;

struct __attribute__((packed)) Entry {   // 16 bytes
  uint16_t id;        // device this entry is about (short ID)
  uint8_t  mac[6];    // that device's MAC (the server learns it on first sight)
  uint8_t  seq;       // per-device counter: lets every node drop duplicates
  uint8_t  kind;      // KIND_*
  uint8_t  data[6];   // REPORT: soilRaw u16, tempX10 i16 (INT16_MIN=error), battery u8, actuatorOpen u8
                      // CMD   : data[0] = 1 open / 0 close
                      // CONFIG: data[0..1] = report interval in seconds (u16)
};
struct __attribute__((packed)) Frame {
  uint8_t  magic;
  uint8_t  dir;       // DIR_UP / DIR_DOWN
  uint16_t sender;    // ID of the node that transmitted THIS copy
  uint8_t  ttl;       // remaining hops
  uint8_t  count;     // number of entries
  Entry    e[MAX_ENTRIES];
};
static_assert(sizeof(Entry) == 16, "Entry size");
static_assert(offsetof(Frame, e) == HDR_LEN, "Frame header size");

// ── State ─────────────────────────────────────────────────────────
const uint8_t BCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};
uint8_t myMac[6];
Frame   rxf, txf;                 // frame being processed / being built
Entry   own;                      // my latest report
bool    ownPending = false;       // report made but not transmitted yet
unsigned long ownDeadline = 0, nextRead = 0, lastBlink = 0;
bool    reportNow = false, actOpen = false, dhtError = false, battLow = false, ledState = false;
uint8_t reportSeq = 0;
BatteryReading batt = {0, 0, 0};

// Ring buffer: ESP-NOW callback (producer) -> loop() (consumer)
struct RxItem { uint8_t len; Frame f; };
const uint8_t RING = 6;
RxItem ring[RING];
volatile uint8_t head = 0, tail = 0;

// Duplicate filter: last seq seen per (device, direction)
const uint8_t SEEN_MAX = 24;
struct SeenSlot { uint16_t id; uint8_t dir, seq; };
SeenSlot seen[SEEN_MAX];
uint8_t seenUsed = 0, seenNext = 0;

// ── ESP-NOW receive: validate size, copy, return ──────────────────
void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len < HDR_LEN || len > (int)sizeof(Frame)) return;
  uint8_t h = head, n = (h + 1) % RING;
  if (n == tail) return;                       // full: drop
  memcpy(&ring[h].f, data, len);
  ring[h].len = len;
  __sync_synchronize();
  head = n;
}

// true if this (device, direction, seq) is new to us (and remembers it)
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

void startFrame(uint8_t dir, uint8_t ttl) {
  txf.magic = MAGIC; txf.dir = dir; txf.sender = MY_ID; txf.ttl = ttl; txf.count = 0;
}

void sendFrame() {
  esp_now_send(BCAST, (const uint8_t *)&txf, HDR_LEN + txf.count * sizeof(Entry));
}

// Relay after a short random pause so neighbours don't all transmit at once
void relay() {
  delay(random(10, 60));
  sendFrame();
}

// ── What a node does with an entry addressed to it ────────────────
void executeEntry(uint8_t kind, const uint8_t *d) {
  if (kind == KIND_CMD) {
    actOpen = d[0] != 0;
    Serial.println(actOpen ? "[CMD] OPEN (relay ON)" : "[CMD] CLOSE (relay OFF)");
    // TODO(real hardware): drive the relay pin here
    reportNow = true;                          // report the new state right away
  } else if (kind == KIND_CONFIG) {
    uint16_t s; memcpy(&s, d, 2);
    if (s >= 2 && s <= 3600) intervalSec = s;
    Serial.printf("[CFG] report interval = %u s\n", intervalSec);
  }
}

// UP frame heard: relay only entries we have not seen, adding our own data
void handleUp() {
  startFrame(DIR_UP, rxf.ttl ? rxf.ttl - 1 : 0);
  for (uint8_t i = 0; i < rxf.count; i++)
    if (isNew(rxf.e[i].id, DIR_UP, rxf.e[i].seq)) txf.e[txf.count++] = rxf.e[i];
  if (txf.count == 0 || rxf.ttl == 0) return;  // nothing new, or hop limit reached
  if (ownPending && txf.count < MAX_ENTRIES) { txf.e[txf.count++] = own; ownPending = false; }
  Serial.printf("[RELAY UP] %u entries\n", txf.count);
  relay();
}

// DOWN frame heard: execute my entry, drop the sender's, relay the rest
void handleDown() {
  startFrame(DIR_DOWN, rxf.ttl ? rxf.ttl - 1 : 0);
  for (uint8_t i = 0; i < rxf.count; i++) {
    const Entry *e = &rxf.e[i];
    if (!isNew(e->id, DIR_DOWN, e->seq)) continue;            // already handled
    if (e->id == MY_ID) { executeEntry(e->kind, e->data); continue; }   // mine: execute, don't relay
    if (e->id == rxf.sender) continue;                        // remove the sender's entry
    txf.e[txf.count++] = *e;
  }
  if (txf.count == 0 || rxf.ttl == 0) return;
  Serial.printf("[RELAY DOWN] %u entries\n", txf.count);
  relay();
}

// Read sensors and build my own entry (sent alone after 300 ms, or sooner inside a relayed frame)
void makeOwnEntry() {
  batt    = readBattery();
  battLow = batt.percent < 20.0;
  float t = dht.readTemperature();
  float h = dht.readHumidity();
  dhtError = isnan(t) || isnan(h);

  uint16_t soil = analogRead(SOIL_PIN);
  int16_t  t10  = dhtError ? INT16_MIN : (int16_t)lroundf(t * 10);

  memset(&own, 0, sizeof(own));
  own.id = MY_ID;
  memcpy(own.mac, myMac, 6);
  own.seq  = ++reportSeq;
  own.kind = KIND_REPORT;
  memcpy(own.data, &soil, 2);
  memcpy(own.data + 2, &t10, 2);
  own.data[4] = (uint8_t)constrain(lroundf(batt.percent), 0, 100);
  own.data[5] = actOpen;

  isNew(MY_ID, DIR_UP, own.seq);               // remember it so copies coming back are dropped
  ownPending  = true;
  ownDeadline = millis() + 300;
  Serial.printf("[REPORT] #%u soil=%u temp=%s batt=%u%%\n", own.seq, soil,
                dhtError ? "ERR" : String(t, 1).c_str(), own.data[4]);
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
  WiFi.macAddress(myMac);
  Serial.println("Node " + String(MY_ID) + " MAC: " + WiFi.macAddress());

  if (esp_now_init() != ESP_OK) { Serial.println("esp_now_init failed"); while (true) delay(1000); }
  esp_now_register_recv_cb(onRecv);

  esp_now_peer_info_t peer = {};               // the only peer: the broadcast address
  memcpy(peer.peer_addr, BCAST, 6);
  peer.channel = CHANNEL;
  peer.ifidx   = WIFI_IF_STA;
  peer.encrypt = false;
  if (esp_now_add_peer(&peer) != ESP_OK) { Serial.println("add_peer failed"); while (true) delay(1000); }

  reportSeq = esp_random() & 0xFF;             // random start, so stale duplicates can't match
  nextRead  = millis() + random(0, intervalSec * 1000UL);   // spread nodes in time
}

void loop() {
  unsigned long now = millis();

  // 1) frames heard from neighbours
  while (tail != head) {
    uint8_t len = ring[tail].len;
    memcpy(&rxf, &ring[tail].f, len);
    __sync_synchronize();
    tail = (tail + 1) % RING;
    if (rxf.magic != MAGIC || rxf.count > MAX_ENTRIES || len != HDR_LEN + rxf.count * sizeof(Entry)) continue;
    if (rxf.dir == DIR_UP)        handleUp();
    else if (rxf.dir == DIR_DOWN) handleDown();
  }

  // 2) my own report
  if (reportNow || (long)(now - nextRead) >= 0) {
    reportNow = false;
    nextRead  = now + intervalSec * 1000UL;
    makeOwnEntry();
  }

  // 3) nobody to travel with: send my report alone
  if (ownPending && (long)(now - ownDeadline) >= 0) {
    startFrame(DIR_UP, TTL_START);
    txf.e[0] = own;
    txf.count = 1;
    sendFrame();
    ownPending = false;
  }

  // LEDs (non-blocking)
  digitalWrite(LED_1, (dhtError || battLow) ? HIGH : LOW);
  long interval = dhtError ? 200 : 1000;
  if (now - lastBlink >= (unsigned long)interval) {
    lastBlink = now;
    ledState = !ledState;
    digitalWrite(LED_STATUS, ledState);
  }
}
