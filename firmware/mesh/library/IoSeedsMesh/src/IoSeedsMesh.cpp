// IoSeedsMesh.cpp - see IoSeedsMesh.h for the big picture.

#include "IoSeedsMesh.h"
#include <WiFi.h>
#include <esp_now.h>
#include <esp_wifi.h>
#include <Preferences.h>
#include <mbedtls/md.h>

namespace Mesh {

// ── Tunables ──────────────────────────────────────────────────────
static const uint8_t  RING_SIZE       = 8;                 // received frames waiting to be processed
static const uint8_t  SEEN_SIZE       = 48;                // remembered (src, counter) pairs
static const uint8_t  PEND_SIZE       = 8;                 // frames waiting for their transmit time
static const uint32_t BEACON_MS       = 5000;              // gateway beacon period
static const uint32_t BEACON_FRESH_MS = 3 * BEACON_MS;     // "pairing open" expires without fresh beacons
static const uint32_t LOST_MS         = 60000;             // silence before a node searches again
static const uint32_t FAST_DWELL_MS   = 400;               // channel search: time per channel (probe + listen)
static const uint32_t SLOW_DWELL_MS   = BEACON_MS + 1000;  // slow sweep: long enough to catch a beacon
static const uint32_t COUNTER_STEP    = 64;                // counter is saved to flash every 64 messages

static const uint8_t BCAST[6] = {0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF};

// ── State (private to this file) ──────────────────────────────────
static uint16_t    myId = 0;
static bool        isGateway = false;
static Handler     handler = nullptr;
static uint8_t     myMac[6] = {0};
static Preferences prefs;
static bool        begun = false, pairedFlag = false;

static uint8_t  curChannel = 1;
static bool     isSynced = false, searchStarted = false, slowSweep = false;
static uint32_t nextHop = 0, lastHeard = 0, lastBeaconRx = 0, lastBeaconTx = 0, nextBeacon = 0;
static uint8_t  netMaxHops = 4, hopsToGw = 255;
static bool     netPairing = false, beaconPairing = false;
static uint32_t counter = 0, counterLimit = 0;

// Per-device authentication: HMAC key = SHA256(the board's own API key). The server
// stores the same SHA256, so it can verify the tag without ever seeing the raw key.
static uint8_t devKey[32] = {0};
static bool    devKeySet = false;

// Received frames: ESP-NOW callback (producer) -> Mesh::loop() (consumer)
struct RxItem { uint8_t len; Message m; };
static RxItem ring[RING_SIZE];
static volatile uint8_t head = 0, tail = 0;
static Message rxMsg;                                      // working copy of the frame being handled

// Messages already seen: (src, counter)
struct Seen { uint16_t src; uint32_t counter; };
static Seen    seen[SEEN_SIZE];
static uint8_t seenUsed = 0, seenNext = 0;

// Messages waiting to be transmitted (own sends now, repeats after a random pause)
struct Pending { bool used; uint32_t at; Message m; };
static Pending pend[PEND_SIZE];

// ── ESP-NOW receive callback: runs in the Wi-Fi task, so only check size, copy, return ──
static void onRecv(const esp_now_recv_info_t *info, const uint8_t *data, int len) {
  if (len < (int)sizeof(Header) || len > (int)sizeof(Message)) return;
  uint8_t h = head, n = (h + 1) % RING_SIZE;
  if (n == tail) return;                                   // ring full: drop
  memcpy(&ring[h].m, data, len);
  ring[h].len = (uint8_t)len;
  __sync_synchronize();                                    // data must be visible before the index moves
  head = n;
}

// ── Small helpers ─────────────────────────────────────────────────

// Move the radio to channel ch (1..13). The promiscuous on/off makes the change accepted.
static void setRadioChannel(uint8_t ch) {
  esp_wifi_set_promiscuous(true);
  esp_wifi_set_channel(ch, WIFI_SECOND_CHAN_NONE);
  esp_wifi_set_promiscuous(false);
}

// Message counters survive reboots: we always promise the flash "I will not pass this number",
// and after a reboot we continue from that promise.
static uint32_t nextCounter() {
  if (counter >= counterLimit) {
    counterLimit += COUNTER_STEP;
    prefs.putULong("ctr", counterLimit);
  }
  return counter++;
}

// Returns true if (src, ctr) was already seen; otherwise remembers it and returns false.
static bool markSeen(uint16_t src, uint32_t ctr) {
  for (uint8_t i = 0; i < seenUsed; i++)
    if (seen[i].src == src && seen[i].counter == ctr) return true;
  uint8_t i = (seenUsed < SEEN_SIZE) ? seenUsed++ : (seenNext++ % SEEN_SIZE);
  seen[i].src = src;
  seen[i].counter = ctr;
  return false;
}

static bool schedule(const Message &m, uint32_t delayMs) {
  for (uint8_t i = 0; i < PEND_SIZE; i++) {
    if (!pend[i].used) {
      pend[i].m = m;
      pend[i].at = millis() + delayMs;
      pend[i].used = true;
      return true;
    }
  }
  return false;                                            // queue full: drop
}

static void transmit(const Message &m) {
  esp_now_send(BCAST, (const uint8_t *)&m, sizeof(Header) + m.h.len);
}

// ── Authentication tag ────────────────────────────────────────────
void setDeviceKey(const char *hexKey) {
  devKeySet = false;
  memset(devKey, 0, sizeof(devKey));
  if (!hexKey) return;
  size_t n = strlen(hexKey);
  if (n < 16 || n > 128) {
    Serial.println("[MESH] device key ignored (bad length)");
    return;
  }
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!info || mbedtls_md(info, (const unsigned char *)hexKey, n, devKey) != 0) {
    Serial.println("[MESH] device key hashing failed");
    return;
  }
  devKeySet = true;
  Serial.println("[MESH] device key loaded");
}

bool deviceKeySet() { return devKeySet; }

void authPrefix(const Message &m, uint8_t out[11]) {
  out[0]  = m.h.version;
  out[1]  = m.h.type;
  out[2]  = (uint8_t)(m.h.src & 0xFF);
  out[3]  = (uint8_t)(m.h.src >> 8);
  out[4]  = (uint8_t)(m.h.dst & 0xFF);
  out[5]  = (uint8_t)(m.h.dst >> 8);
  out[6]  = (uint8_t)(m.h.counter & 0xFF);
  out[7]  = (uint8_t)((m.h.counter >> 8) & 0xFF);
  out[8]  = (uint8_t)((m.h.counter >> 16) & 0xFF);
  out[9]  = (uint8_t)((m.h.counter >> 24) & 0xFF);
  out[10] = m.h.len;
}

// HMAC-SHA256 over (authPrefix || payload), keep the first 8 bytes.
// ttl/hops/flags are deliberately NOT covered: repeaters change ttl/hops in flight.
static void computeAuth(Message &m) {
  uint8_t in[11 + MAX_PAYLOAD];
  authPrefix(m, in);
  if (m.h.len) memcpy(in + 11, m.payload, m.h.len);

  uint8_t digest[32];
  const mbedtls_md_info_t *info = mbedtls_md_info_from_type(MBEDTLS_MD_SHA256);
  if (!info || mbedtls_md_hmac(info, devKey, sizeof(devKey), in, 11 + m.h.len, digest) != 0) {
    memset(m.h.auth, 0, sizeof(m.h.auth));
    return;
  }
  memcpy(m.h.auth, digest, sizeof(m.h.auth));
}

// Build a NEW message from this node and queue it.
// useCounter=false is only for probes: they are never repeated, so they need no unique ID.
static bool queueNew(uint8_t type, uint16_t dst, const void *payload, uint8_t len, bool useCounter) {
  if (len > MAX_PAYLOAD) return false;
  Message m;
  memset(&m, 0, sizeof(m));
  m.h.version = VERSION;
  m.h.type    = type;
  m.h.src     = myId;
  m.h.dst     = dst;
  m.h.counter = useCounter ? nextCounter() : 0;
  m.h.ttl     = netMaxHops;
  m.h.len     = len;
  if (len) memcpy(m.payload, payload, len);
  computeAuth(m);                                          // seal before it can be repeated
  if (useCounter) markSeen(myId, m.h.counter);             // so my own echo is ignored
  return schedule(m, 0);
}

static void sendBeacon() {
  BeaconPayload b;
  b.maxHops     = netMaxHops;
  b.pairingOpen = beaconPairing ? 1 : 0;
  queueNew(MSG_BEACON, BROADCAST_ID, &b, sizeof(b), true);
  lastBeaconTx = millis();
}

// ── The repeater rule: what to do with one valid frame ────────────
static void handle(const Message &m) {
  uint32_t now = millis();

  // A probe is a node asking "anybody here?": the gateway answers with a beacon. Never repeated.
  if (m.h.type == MSG_PROBE) {
    if (isGateway && (int32_t)(now - lastBeaconTx) > 500) sendBeacon();
    return;
  }

  // Any other valid frame proves we are on the mesh's channel.
  lastHeard = now;
  if (!isGateway && !isSynced) {
    isSynced = true;
    if (prefs.getUChar("ch", 0) != curChannel) prefs.putUChar("ch", curChannel);
    Serial.printf("[MESH] channel %u confirmed (traffic heard)\n", curChannel);
  }

  if (markSeen(m.h.src, m.h.counter)) return;              // seen before: drop
  if (m.h.src == myId) return;                             // my own message coming back: drop

  // Beacons carry the network settings from the server.
  if (m.h.type == MSG_BEACON && m.h.len >= sizeof(BeaconPayload)) {
    const BeaconPayload *b = (const BeaconPayload *)m.payload;
    netMaxHops   = constrain(b->maxHops, 1, MAX_HOPS_CAP);
    netPairing   = b->pairingOpen != 0;
    lastBeaconRx = now;
    hopsToGw     = m.h.hops;
  }

  // Is it for me? (Beacons are consumed by the library itself.)
  bool forMe = (m.h.dst == myId) || (m.h.dst == BROADCAST_ID);
  if (forMe && m.h.type != MSG_BEACON && handler) handler(m);

  // Repeat it?
  if (m.h.dst == myId) return;                             // meant only for me: it stops here
  if (isGateway || !pairedFlag) return;                    // gateway and unpaired nodes never repeat
  if (m.h.type == MSG_PAIR_REQ && !pairingOpen()) return;  // pairing requests travel only while a window is open
  if (m.h.ttl == 0) return;                                // hop limit used up

  Message r = m;
  r.h.ttl--;
  r.h.hops++;
  schedule(r, random(10, 60));                             // random pause so neighbours don't all transmit together
}

// ── Channel search (nodes only) ───────────────────────────────────
// Visit channels 1..13. On each one, send a probe and listen. A fast sweep (400 ms per channel)
// finds a gateway in range; every second sweep is slow (6 s per channel) so a node out of the
// gateway's range can catch a beacon repeated by a neighbour.
static void searchStep(uint32_t now) {
  if ((int32_t)(now - nextHop) < 0) return;
  if (searchStarted) {
    curChannel = curChannel % 13 + 1;
    if (curChannel == 1) slowSweep = !slowSweep;           // a full sweep ended
    setRadioChannel(curChannel);
  }
  searchStarted = true;
  Serial.printf("[MESH] searching: channel %u\n", curChannel);
  queueNew(MSG_PROBE, BROADCAST_ID, nullptr, 0, false);
  nextHop = now + (slowSweep ? SLOW_DWELL_MS : FAST_DWELL_MS);
}

// ── Shared start-up (radio, flash, ESP-NOW peer) ──
static void beginCommon(uint16_t nodeId, bool gateway, uint8_t defaultChannel) {
  myId      = nodeId;
  isGateway = gateway;

  prefs.begin("mesh", false);
  pairedFlag   = prefs.getBool("paired", false);
  counter      = prefs.getULong("ctr", 0);                 // continue after the last promise
  counterLimit = counter + COUNTER_STEP;
  prefs.putULong("ctr", counterLimit);

  if (gateway) {
    // The router decided the channel; just listen on it.
    esp_wifi_set_ps(WIFI_PS_NONE);
    curChannel = WiFi.channel();
    isSynced = true;
  } else {
    // Nodes are not connected to an AP. Drop any stale auto-connection (it would drag us
    // onto the router's channel) and turn modem sleep off so ESP-NOW frames are not missed.
    WiFi.mode(WIFI_STA);
    WiFi.disconnect(false);                                // keep stored credentials, drop the link
    delay(100);                                            // let the STA interface come up
    esp_wifi_set_ps(WIFI_PS_NONE);

    curChannel = prefs.getUChar("ch", defaultChannel);     // last working channel, or the default
    setRadioChannel(curChannel);
    isSynced = false;
    searchStarted = false;
    slowSweep = false;
    nextHop = millis();
  }
  WiFi.macAddress(myMac);

  if (!devKeySet) {
    Serial.println("[MESH] WARNING: no device key set (Mesh::setDeviceKey) — server will reject frames");
  }

  if (esp_now_init() != ESP_OK) { Serial.println("[MESH] esp_now_init failed"); return; }
  esp_now_register_recv_cb(onRecv);

  esp_now_peer_info_t peer = {};                           // the only peer: broadcast, "current channel"
  memcpy(peer.peer_addr, BCAST, 6);
  peer.channel = 0;
  peer.ifidx   = WIFI_IF_STA;
  peer.encrypt = false;
  if (esp_now_add_peer(&peer) != ESP_OK) { Serial.println("[MESH] add_peer failed"); return; }

  lastHeard = millis();
  nextBeacon = millis() + 1000;
  begun = true;
  Serial.printf("[MESH] started: id=%u gateway=%u channel=%u\n", myId, isGateway ? 1 : 0, curChannel);
}

// ── Public API ────────────────────────────────────────────────────
void beginGateway(Handler onMessage) {
  handler = onMessage;
  beginCommon(GATEWAY_ID, true, 0);
}

void beginNode(uint16_t nodeId, uint8_t defaultChannel, Handler onMessage) {
  handler = onMessage;
  beginCommon(nodeId, false, defaultChannel);
}

void loop() {
  if (!begun) return;
  uint32_t now = millis();

  // 1) frames received since the last pass
  while (tail != head) {
    uint8_t len = ring[tail].len;
    memcpy(&rxMsg, &ring[tail].m, len);
    __sync_synchronize();
    tail = (tail + 1) % RING_SIZE;
    if (rxMsg.h.version == VERSION && rxMsg.h.len <= MAX_PAYLOAD && len == sizeof(Header) + rxMsg.h.len)
      handle(rxMsg);
  }

  // 2) nodes: lost the channel? search for it
  if (!isGateway) {
    if (isSynced) {
      if ((int32_t)(now - lastHeard) > (int32_t)LOST_MS) {
        isSynced = false;
        searchStarted = false;
        slowSweep = false;
        nextHop = now;
        Serial.println("[MESH] mesh silent, searching for the channel");
      }
    } else {
      searchStep(now);
    }
  }

  // 3) gateway: periodic beacon
  if (isGateway && (int32_t)(now - nextBeacon) >= 0) {
    sendBeacon();
    nextBeacon = now + BEACON_MS;
  }

  // 4) transmit at most one due frame per pass (avoids bursts)
  for (uint8_t i = 0; i < PEND_SIZE; i++) {
    if (pend[i].used && (int32_t)(now - pend[i].at) >= 0) {
      transmit(pend[i].m);
      pend[i].used = false;
      break;
    }
  }
}

bool sendMessage(uint8_t type, uint16_t dst, const void *payload, uint8_t len) {
  if (!begun || !isSynced) return false;                   // nobody would hear us yet
  return queueNew(type, dst, payload, len, true);
}

bool    synced()      { return isSynced; }
uint8_t channel()     { return curChannel; }
uint8_t maxHops()     { return netMaxHops; }
uint8_t hops()        { return hopsToGw; }
bool    pairingOpen() { return netPairing && (millis() - lastBeaconRx) < BEACON_FRESH_MS; }
void    mac(uint8_t out[6]) { memcpy(out, myMac, 6); }

void setBeacon(uint8_t hopLimit, bool open) {
  netMaxHops    = constrain(hopLimit, 1, MAX_HOPS_CAP);
  beaconPairing = open;
  if (begun && isGateway) sendBeacon();                    // announce the change right away
}

bool paired() { return pairedFlag; }
void setPaired(bool isPaired) {
  pairedFlag = isPaired;
  prefs.putBool("paired", isPaired);
}
bool loadConfig(ConfigPayload &cfg) { return prefs.getBytes("cfg", &cfg, sizeof(cfg)) == sizeof(cfg); }
void saveConfig(const ConfigPayload &cfg) { prefs.putBytes("cfg", &cfg, sizeof(cfg)); }

}  // namespace Mesh
