// IOSeeds ACTUATOR NODE - drives a relay and is controlled over the IoSeedsMesh network.
//
// Same pairing/config flow as the sensor node, but instead of reporting sensors it waits
// for COMMAND messages and answers with an ACK. Every command carries a cmdId, so a retry
// from the server is acknowledged again without switching the relay twice.
//
// There are no RELAY/LEAF roles any more: every paired node repeats other nodes' frames.
// Change RELAY_PIN / RELAY_ACTIVE_LOW to match your board.
//
// Libraries: IoSeedsMesh

#include <Arduino.h>
#include <IoSeedsMesh.h>

// ── Node settings ─────────────────────────────────────────────────
const uint16_t NODE_ID         = 2;    // the server's mesh ID for this MCU (typed in "Add MCU")
const uint8_t  DEFAULT_CHANNEL = 8;    // first channel to try; the node finds the right one
const bool     SKIP_PAIRING    = true; // true: start ACTIVE without pairing (first tests); false: test pairing

// The API key the app printed ONCE for THIS MCU (64 hex chars). Each board has its
// own key: it signs every frame (HMAC), so this node cannot impersonate another one.
const char* DEVICE_API_KEY = "PASTE_THIS_MCUS_API_KEY_HERE";

#define RELAY_PIN        25     // default relay / MOSFET control pin
#define RELAY_ACTIVE_LOW false  // true for relay boards that switch on a LOW output
#define LED_STATUS       16
#define LED_1            33
#define MAX_RELAYS       8

// ── State ─────────────────────────────────────────────────────────
enum NodeState : uint8_t { UNPAIRED, ACTIVE };
NodeState state = UNPAIRED;

Mesh::ConfigPayload cfg;
uint8_t  myMac[6];
bool     wasSynced = false, ledState = false;
int32_t  lastCmdId = -1;
uint32_t nextHello = 0, nextPairReq = 0, lastBlink = 0, lastStatus = 0;

// One node may drive several relays. Their pins come from CONFIG (actuators[]).
uint8_t relayPins[MAX_RELAYS];
bool    relayStates[MAX_RELAYS];
uint8_t relayCount = 0;

// ── Relay helpers ─────────────────────────────────────────────────
void writeRelayPin(uint8_t idx, bool on) {
  if (idx >= relayCount) return;
  digitalWrite(relayPins[idx], (on ^ RELAY_ACTIVE_LOW) ? HIGH : LOW);
  relayStates[idx] = on;
}

bool anyRelayOn() {
  for (uint8_t i = 0; i < relayCount; i++) if (relayStates[i]) return true;
  return false;
}

// ── Settings ──────────────────────────────────────────────────────
void defaultConfig() {              // used until the server sends a real config
  memset(&cfg, 0, sizeof(cfg));
  cfg.version     = 0;
  cfg.intervalSec = 5;
  cfg.sensorCount = 0;
  cfg.actuatorCount = 1;
  cfg.actuators[0].id  = 1;
  cfg.actuators[0].pin = RELAY_PIN;
  relayCount = 1;
  relayPins[0] = RELAY_PIN;
  relayStates[0] = false;
  pinMode(RELAY_PIN, OUTPUT);
  writeRelayPin(0, false);
}

// Clamp what the server sent. Every node repeats; there is no role to apply.
void useConfig(const Mesh::ConfigPayload &c) {
  cfg = c;
  if (cfg.intervalSec < 2) cfg.intervalSec = 2;
  cfg.sensorCount = 0;
  if (cfg.actuatorCount > MAX_RELAYS) cfg.actuatorCount = MAX_RELAYS;
  relayCount = cfg.actuatorCount;
  if (relayCount == 0) {
    relayCount = 1;
    cfg.actuatorCount = 1;
    cfg.actuators[0].id  = 1;
    cfg.actuators[0].pin = RELAY_PIN;
  }
  for (uint8_t i = 0; i < relayCount; i++) {
    relayPins[i] = cfg.actuators[i].pin;
    relayStates[i] = false;
    pinMode(relayPins[i], OUTPUT);
    writeRelayPin(i, false);
  }
}

void applyConfig(const Mesh::ConfigPayload &c) {
  useConfig(c);
  Mesh::saveConfig(cfg);
  Serial.printf("[CFG] version %u, interval %u s\n", cfg.version, cfg.intervalSec);
}

// Heartbeat: this node has no sensor report, so a HELLO keeps it "online" on the
// server (the watchdog allows 120 s of silence). 30 to 60 s, from the config.
uint32_t heartbeatMs() {
  uint32_t ms = (uint32_t)cfg.intervalSec * 6000UL;
  if (ms < 30000UL) ms = 30000UL;
  if (ms > 60000UL) ms = 60000UL;
  return ms;
}

// ── Sending ───────────────────────────────────────────────────────
void sendAck(uint8_t forType, uint16_t refId, uint8_t result) {
  Mesh::AckPayload a = {forType, refId, result};
  Mesh::sendMessage(Mesh::MSG_ACK, Mesh::GATEWAY_ID, &a, sizeof(a));
}

// HELLO (boot announcement / heartbeat) and PAIR_REQ carry the same data.
void sendHello(uint8_t type) {
  Mesh::HelloPayload h;
  memset(&h, 0, sizeof(h));
  memcpy(h.mac, myMac, 6);
  h.cfgVersion = cfg.version;
  Mesh::sendMessage(type, Mesh::GATEWAY_ID, &h, sizeof(h));
}

// ── Receiving: called by the library for messages addressed to this node ──
void onMeshMessage(const Mesh::Message &m) {
  switch (m.h.type) {

    case Mesh::MSG_PAIR_OK: {
      if (state != UNPAIRED || m.h.len < sizeof(Mesh::PairOkPayload)) return;
      const Mesh::PairOkPayload *p = (const Mesh::PairOkPayload *)m.payload;
      if (memcmp(p->mac, myMac, 6) != 0) return;           // the MAC inside must be ours
      Mesh::ConfigPayload c = p->cfg;                      // copy out of the packed payload
      applyConfig(c);
      Mesh::setPaired(true);
      state = ACTIVE;
      nextHello = millis() + 1000;
      Serial.println("[PAIR] paired");
      sendAck(Mesh::MSG_PAIR_OK, c.version, 0);
      break;
    }

    case Mesh::MSG_CONFIG: {
      if (state != ACTIVE || m.h.len < sizeof(Mesh::ConfigPayload)) return;
      Mesh::ConfigPayload c = *(const Mesh::ConfigPayload *)m.payload;
      if (c.version > cfg.version) applyConfig(c);         // only newer versions are applied
      sendAck(Mesh::MSG_CONFIG, c.version, 0);             // ...but every copy is acknowledged
      break;
    }

    case Mesh::MSG_COMMAND: {                              // open / close a relay
      if (state != ACTIVE || m.h.len < sizeof(Mesh::CommandPayload)) return;
      Mesh::CommandPayload c = *(const Mesh::CommandPayload *)m.payload;
      if ((int32_t)c.cmdId != lastCmdId) {                 // a resend of the same command is not executed twice
        lastCmdId = c.cmdId;
        uint8_t idx = 0;
        bool found = false;
        for (uint8_t i = 0; i < relayCount; i++) {
          if (cfg.actuators[i].id == c.actuatorId) { idx = i; found = true; break; }
        }
        if (!found && relayCount > 0) idx = 0;             // fall back to the first relay
        writeRelayPin(idx, c.action != 0);
        Serial.printf("[CMD] %u -> relay %u (pin %u) %s\n",
                      c.cmdId, cfg.actuators[idx].id, relayPins[idx],
                      relayStates[idx] ? "ON" : "OFF");
      }
      sendAck(Mesh::MSG_COMMAND, c.cmdId, 0);
      break;
    }

    default:
      break;
  }
}

// ── LEDs (non-blocking) ───────────────────────────────────────────
void updateLeds(uint32_t now) {
  digitalWrite(LED_1, anyRelayOn() ? HIGH : LOW);
  long interval = !Mesh::synced() ? 100 : (state == UNPAIRED ? 300 : 1000);
  if (now - lastBlink >= (unsigned long)interval) {
    lastBlink = now;
    ledState = !ledState;
    digitalWrite(LED_STATUS, ledState);
  }
}

// ── Arduino entry points ──────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  pinMode(LED_STATUS, OUTPUT);
  pinMode(LED_1, OUTPUT);
  pinMode(RELAY_PIN, OUTPUT);
  writeRelayPin(0, false);                                         // always boot with relays OFF
  digitalWrite(LED_1, LOW);

  Mesh::setDeviceKey(DEVICE_API_KEY);                      // sign every frame with this board's key
  Mesh::beginNode(NODE_ID, DEFAULT_CHANNEL, onMeshMessage);
  Mesh::mac(myMac);
  Serial.printf("[BOOT] actuator node %u, MAC %02X:%02X:%02X:%02X:%02X:%02X\n", NODE_ID,
                myMac[0], myMac[1], myMac[2], myMac[3], myMac[4], myMac[5]);

  defaultConfig();
  if (SKIP_PAIRING) Mesh::setPaired(true);
  if (Mesh::paired()) {
    state = ACTIVE;
    Mesh::loadConfig(cfg);
    useConfig(cfg);
  }
  nextHello = millis() + random(0, 2000);
}

void loop() {
  Mesh::loop();                                            // radio: receive, repeat, search, transmit
  uint32_t now = millis();

  bool nowSynced = Mesh::synced();
  if (nowSynced && !wasSynced) nextHello = now;            // (re)joined: announce ourselves now
  wasSynced = nowSynced;

  if (nowSynced) {
    if (state == UNPAIRED) {
      if (Mesh::pairingOpen() && (int32_t)(now - nextPairReq) >= 0) {
        sendHello(Mesh::MSG_PAIR_REQ);
        Serial.println("[PAIR] request sent");
        nextPairReq = now + 5000 + random(0, 1500);
      }
    } else if ((int32_t)(now - nextHello) >= 0) {
      nextHello = now + heartbeatMs();
      sendHello(Mesh::MSG_HELLO);
    }
  }

  updateLeds(now);

  if (now - lastStatus >= 10000) {
    lastStatus = now;
    Serial.printf("[STATUS] synced=%d channel=%u hopsToGateway=%u maxHops=%u state=%s relays=%u\n",
                  Mesh::synced(), Mesh::channel(), Mesh::hops(), Mesh::maxHops(),
                  state == ACTIVE ? "ACTIVE" : "UNPAIRED", relayCount);
  }
}
