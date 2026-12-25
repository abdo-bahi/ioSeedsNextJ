// IoSeedsMesh.h
// ESP-NOW "managed flooding" mesh layer shared by the IOSeeds gateway and node sketches.
//
// HOW IT WORKS
//  - Every message is a sealed Message: a small Header + a payload. Nobody edits it on the
//    way, except the two hop fields (ttl, hops).
//  - Every frame carries an 8-byte authentication tag (Header.auth). It is an
//    HMAC-SHA256 over (version, type, src, dst, counter, len, payload), keyed with
//    SHA256(the board's own API key). The gateway forwards the tag to the server, which
//    checks it against the MCU that owns `src` — so a node cannot impersonate another.
//    Repeaters never recompute it; they only decrement ttl / increment hops.
//  - Every transmission is an ESP-NOW broadcast. Each node decides by ID what to do:
//      already seen (src + counter)?  -> drop it
//      addressed to me?               -> give it to the sketch, do NOT repeat it
//      addressed to everyone?         -> give it to the sketch AND repeat it
//      addressed to someone else?     -> repeat it (after a short random pause) while ttl > 0
//  - There are no RELAY/LEAF roles: every paired node repeats. A sleeping node simply
//    does nothing while it is asleep.
//  - Nodes find the Wi-Fi channel by themselves (probe + gateway beacon).
//    The gateway simply uses the router's channel.
//
// NOT DONE YET: authentication, encryption, unicast routing, sleepy-node listen windows.
//
// USAGE
//   Gateway: Mesh::beginGateway(onMessage);
//   Node   : Mesh::beginNode(id, defaultChannel, onMessage);
//   Mesh::loop();                                       // on every pass of loop()
//   Mesh::sendMessage(Mesh::MSG_REPORT, Mesh::GATEWAY_ID, &payload, sizeof(payload));
//   onMessage(...) is called from Mesh::loop(), so it may do slow things (MQTT, Serial, ...).
//
// A node may host several sensors. The server sends their wire IDs, drivers and pins in
// ConfigPayload; the node answers with one ReportPayload containing one item per sensor.

#pragma once
#include <Arduino.h>

namespace Mesh {

const uint8_t  VERSION      = 1;
const uint16_t GATEWAY_ID   = 0;        // the gateway's ID (nodes use 1, 2, 3, ...)
const uint16_t BROADCAST_ID = 0xFFFF;   // "everyone"
const uint8_t  MAX_PAYLOAD  = 96;
const uint8_t  MAX_HOPS_CAP = 8;        // the hop limit from the server is never allowed above this
const uint8_t  MAX_SENSORS  = 8;        // sensors a single node can report per CONFIG

enum Type : uint8_t {
  MSG_PROBE = 1,    // node -> everyone : "is anybody there on this channel?" (not repeated)
  MSG_BEACON,       // gateway -> everyone : hop limit + "pairing open" flag, every few seconds
  MSG_HELLO,        // node -> gateway : boot announcement / heartbeat
  MSG_REPORT,       // node -> gateway : sensor data
  MSG_PAIR_REQ,     // unpaired node -> gateway : "pair me", carries the node's MAC
  MSG_PAIR_OK,      // gateway -> node : accepted, carries the first config
  MSG_CONFIG,       // gateway -> node : new settings                      (acknowledged)
  MSG_COMMAND,      // gateway -> node : actuator command                  (acknowledged)
  MSG_ACK,          // node -> gateway : confirms COMMAND / CONFIG / PAIR_OK
  MSG_SCHEDULES     // gateway -> node : schedule list for this MCU        (acknowledged)
};

// How a node reads a sensor. The server stores this on SensorType.meshDriver
// and sends the matching code in CONFIG.
enum SensorDriver : uint8_t {
  DRIVER_ANALOG       = 1,  // analogRead(pin)          -> rawValue
  DRIVER_DHT_TEMP     = 2,  // DHT temperature          -> value (x100)
  DRIVER_DHT_HUMIDITY = 3   // DHT humidity             -> value (x100)
};

// ReportItem.flags
const uint8_t RF_VALUE = 0x01;   // value is valid
const uint8_t RF_RAW   = 0x02;   // raw is valid (ADC reading)

// ── The envelope (22 bytes). Only ttl and hops are changed by repeaters. ──
struct __attribute__((packed)) Header {
  uint8_t  version;   // VERSION
  uint8_t  type;      // Type
  uint16_t src;       // who created the message
  uint16_t dst;       // who it is for (GATEWAY_ID, a node ID, or BROADCAST_ID)
  uint32_t counter;   // with src it is the message's unique ID (kept across reboots)
  uint8_t  flags;     // reserved (later: "secured" bit)
  uint8_t  ttl;       // remaining repeats allowed
  uint8_t  hops;      // times it has been repeated (0 = heard directly from its source)
  uint8_t  len;       // payload length
  uint8_t  auth[8];   // HMAC-SHA256(version..len + payload)[0..8], keyed with SHA256(API key)
};

struct __attribute__((packed)) Message {
  Header  h;
  uint8_t payload[MAX_PAYLOAD];
};

// ── Payloads (what goes inside Message.payload) ──
struct __attribute__((packed)) BeaconPayload  { uint8_t maxHops; uint8_t pairingOpen; };

// HELLO and PAIR_REQ: who I am and which config version I hold.
struct __attribute__((packed)) HelloPayload   { uint8_t mac[6]; uint8_t cfgVersion; };

// One sensor as configured by the server on this MCU.
struct __attribute__((packed)) SensorDef {
  uint8_t id;       // meshSensorId (1..255), the server's short wire ID
  uint8_t driver;   // SensorDriver
  uint8_t pin;      // GPIO used by the driver
};

// One actuator as configured by the server on this MCU.
struct __attribute__((packed)) ActuatorDef {
  uint8_t id;       // meshActuatorId (1..255), the server's short wire ID
  uint8_t pin;      // GPIO the relay/MOSFET is wired to
};

struct __attribute__((packed)) ConfigPayload {
  uint8_t     version;       // bumped by the server whenever the settings change
  uint8_t     sensorCount;   // valid entries in sensors[]
  uint8_t     actuatorCount; // valid entries in actuators[]
  uint16_t    intervalSec;   // report interval
  SensorDef   sensors[MAX_SENSORS];
  ActuatorDef actuators[MAX_SENSORS];
};

struct __attribute__((packed)) PairOkPayload  { uint8_t mac[6]; ConfigPayload cfg; };   // mac = the node it is meant for

// One reading inside a REPORT. Fixed point x100 keeps the frame small; the server
// applies the per-sensor conversion it already stores.
struct __attribute__((packed)) ReportItem {
  uint8_t  id;      // meshSensorId
  uint8_t  flags;   // RF_VALUE / RF_RAW
  int16_t  value;   // physical value x100 (only if RF_VALUE)
  uint16_t raw;     // ADC reading          (only if RF_RAW)
};

struct __attribute__((packed)) ReportPayload {
  uint8_t    cfgVersion;
  uint8_t    count;
  ReportItem items[MAX_SENSORS];
};

struct __attribute__((packed)) CommandPayload { uint16_t cmdId; uint8_t actuatorId; uint8_t action; };      // action: 1 = open/on, 0 = close/off
struct __attribute__((packed)) AckPayload     { uint8_t forType; uint16_t refId; uint8_t result; };   // refId = cmdId / config version; result 0 = ok

// ── Schedules (gateway -> node) ─────────────────────────────────────────
// One schedule entry. The node stores these and triggers actuators locally.
// weekDays bitmask: bit 0 = Sunday, bit 1 = Monday, ..., bit 6 = Saturday.
// repeatEveryDays: 0 = no repeat, N = repeat every N days from startDate.
// flags: bit 0 = isActive, bit 1 = toggleAtThresholds.
struct __attribute__((packed)) ScheduleEntry {
  uint16_t scheduleId;      // DB ID for ACK
  uint8_t  actuatorId;      // meshActuatorId (1..255)
  uint16_t duration;        // minutes to run the actuator
  uint8_t  startHour;       // 0-23 (UTC)
  uint8_t  startMin;        // 0-59 (UTC)
  uint8_t  weekDays;        // bitmask: bit 0=Sun, bit 1=Mon, ..., bit 6=Sat
  uint8_t  repeatEveryDays; // 0 = no repeat, N = repeat every N days
  uint8_t  flags;           // bit 0 = isActive, bit 1 = toggleAtThresholds
};

#define MAX_SCHEDULES 8

struct __attribute__((packed)) SchedulePayload {
  uint8_t count;
  ScheduleEntry entries[MAX_SCHEDULES];
};

static_assert(sizeof(Header) == 22, "Header size");
static_assert(sizeof(SensorDef) == 3, "SensorDef size");
static_assert(sizeof(ConfigPayload) == 45, "ConfigPayload size");
static_assert(sizeof(HelloPayload) == 7, "HelloPayload size");
static_assert(sizeof(PairOkPayload) == 51, "PairOkPayload size");
static_assert(sizeof(ReportItem) == 6, "ReportItem size");
static_assert(sizeof(ReportPayload) == 50, "ReportPayload size");
static_assert(sizeof(ScheduleEntry) == 10, "ScheduleEntry size");
static_assert(sizeof(SchedulePayload) == 81, "SchedulePayload size");

typedef void (*Handler)(const Message &msg);

// ── Core ──
// Gateway: connect to Wi-Fi BEFORE calling beginGateway(); the router's channel is used.
// Node   : defaultChannel is only the first channel to try (the last working one is remembered).
void beginGateway(Handler onMessage);
void beginNode(uint16_t nodeId, uint8_t defaultChannel, Handler onMessage);
void loop();
bool sendMessage(uint8_t type, uint16_t dst, const void *payload, uint8_t len);   // false if not on the mesh channel yet, or queue full

// ── Status ──
bool     synced();        // true once the mesh's channel is known
uint8_t  channel();
uint8_t  maxHops();       // hop limit (nodes learn it from the beacon)
bool     pairingOpen();   // gateway says "pairing window is open" (nodes)
uint8_t  hops();          // repeats between the gateway's last beacon and us (255 = unknown)
void     mac(uint8_t out[6]);

// ── Authentication ──
// Call once in setup(), BEFORE beginGateway()/beginNode(), with the API key printed
// by the app for THIS board (64 hex chars). If it is not set, frames are signed with
// an all-zero key and the server rejects them.
void setDeviceKey(const char *hexKey);
bool deviceKeySet();
// Copies the 11 bytes the tag covers (version, type, src, dst, counter, len).
void authPrefix(const Message &msg, uint8_t out[11]);

// ── Gateway only ──
void setBeacon(uint8_t hopLimit, bool open);   // hop limit and pairing flag announced to all nodes

// ── Saved in the chip's flash (survive reboots and battery swaps) ──
bool paired();
void setPaired(bool isPaired);
bool loadConfig(ConfigPayload &cfg);
void saveConfig(const ConfigPayload &cfg);

}  // namespace Mesh
