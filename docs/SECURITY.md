# Security notes — MQTT worker & ESP-NOW mesh

Two layers were hardened together: the **worker's authority over the database**
and the **identity of each radio node**.

## 1. Least-privilege database role

The worker parses untrusted MQTT payloads, so it must not hold the application
role (which can read sessions, users and audit logs).

1. Set `WORKER_DB_USER` (default `ioseeds_worker`) and `WORKER_DB_PASSWORD`
   in `.env`, then create the role and its grants:

   ```powershell
   docker compose up -d db-worker-init
   ```

   The `db-worker-init` compose service waits for Postgres to be healthy and runs
   `docker/postgres/worker-role.sql`; it exits once the grants are applied and is
   safe to re-run. On a brand-new database, run the Prisma migrations first, then
   re-run `docker compose up -d db-worker-init` (the grant script needs the tables
   to exist). The script is idempotent. It grants:
   - `SELECT` on device metadata + notification tables (including `Threshold`,
     which the worker reads to decide whether a fired edge notifies);
   - `SELECT (id, email)` only on `"user"`;
   - `INSERT` on telemetry / connectivity / notification tables;
   - `UPDATE` on an explicit column list per table;
   - nothing on `AuditLog`, `session`, `account`, `verification`.

2. Point the worker at it (store the password outside git):

   ```
   WORKER_DB_USER=ioseeds_worker
   WORKER_DB_PASSWORD=change-me
   ```

   The worker derives `WORKER_DATABASE_URL` from `DATABASE_URL` + these values.
   Set `WORKER_DATABASE_URL` explicitly to override. While both are unset, the
   worker logs a warning and falls back to `DATABASE_URL`.

3. Network exposure: Postgres is now published on `127.0.0.1:5432` only. MQTT
   plaintext (`1883`) is bound to `127.0.0.1` for the local worker; gateways use
   the TLS listener on `8883` (see section 2).

## 2. MQTTS for field gateways

The broker keeps speaking MQTT, but gateways now connect over TLS on port
`8883`. Only the gateway is an MQTT client; sensor/actuator nodes stay
ESP-NOW-only and never receive Wi-Fi or broker credentials.

- **Private CA, pinned in firmware.** `docker/certs/generate-certs.sh` creates an
  EC P-256 CA and a server certificate. `docker/mosquitto.conf` serves it on
  `8883`. The gateway pins `ca.crt` via `setCACert()`, so no public CA or
  Let's Encrypt account is needed. Never use `setInsecure()`.
- **SANs matter.** The server certificate must include the address the gateway
  dials (`IP:192.168.100.35` by default). Regenerate with `--force` if the broker
  IP or hostname changes.
- **Clock matters.** ESP32 TLS validation needs a valid date. The gateway starts
  SNTP after joining Wi-Fi and falls back to the firmware build timestamp if the
  network has no time source. Build the firmware after generating the certs, or
  the fallback clock can be older than the certificate.
- **Ports.** `8883` is exposed on `0.0.0.0` for gateways; `1883` and `9001` are
  loopback-only. Existing gateways on the old plaintext port must be reflashed.

Setup:

```bash
./docker/certs/generate-certs.sh
# paste docker/certs/ca.crt into MQTT_CA_CERT in the gateway sketch
docker compose up -d mosquitto
```

Per-field MQTT users + ACLs and per-gateway client certificates (mTLS) are still
recommended; today gateways share the broker username/password over TLS.

### Encrypted gateway meta config

TLS protects the hop, but the broker still terminates it. Gateway Wi-Fi and
broker settings are therefore also encrypted end-to-end:

- **What is pushed:** `{farmId, fieldId, wifiSsid, wifiPassword, mqttHost,
  mqttPort, mqttUser, mqttPassword}` as AES-256-GCM.
- **Where it lives:** Wi-Fi is per MCU (`MCU.wifiSsid` / `MCU.wifiPassword`,
  edited in the app). The broker host/port/user/password come from `.env`
  (`MQTT_GATEWAY_HOST`, `MQTT_GATEWAY_PORT`, `MQTT_USER`, `MQTT_PASSWORD`) and
  are the same for every gateway. `wifiPassword` is write-only in the API: it is
  never returned to clients.
- **Key:** `HKDF-SHA256(SHA256(API_KEY), salt, "ioseeds-config-v1", 32)`. The
  server already stores only `apiKeyHash`, so no extra secret is stored.
- **Replay protection:** each push increments `MCU.metaVersion`; the gateway
  persists the last applied version in NVS and rejects `v <= last`. The version
  is also bound into the GCM AAD.
- **Safe apply:** the gateway saves the previous settings to NVS, applies the
  new ones, and waits up to 60 s for Wi-Fi + MQTT. If it cannot reconnect it
  restores the old settings automatically. A power loss during the trial rolls
  back on the next boot. The payload is published with `retain=false`.
- **Confirmation:** the gateway publishes `{type:"meta_ack", version, ok}` on
  `mesh/up`, authenticated with its API key; the worker stores
  `MCU.reportedMetaVersion`.

Triggering a push requires `canUpdate` on `mcu` for that field (the
“Update metadata” button in the MCU table). Treat the DB and the server host as
trusted: `wifiPassword` is stored in the database and in the gateway's NVS, which
are not encrypted at rest unless you enable Postgres/NVS encryption.

## 3. Publish bridge (Next.js → worker → broker)

`POST http://127.0.0.1:3001` is the only way the app publishes to devices, so it
is locked down:

- fails closed if `WORKER_SECRET` is unset or shorter than 16 chars;
- constant-time secret comparison (`crypto.timingSafeEqual`);
- topic allowlist: only `irrigation/<farm>/<field>/…` device topics;
- **retained `…/cmd` messages are refused** (they would replay after a reboot);
- 16 KB request cap and a Zod schema for the body;
- binds to `127.0.0.1` unless `WORKER_BIND` is set.

The reverse direction (`/api/sse/broadcast`) uses the same constant-time check.

Every inbound MQTT payload is validated with Zod before touching Prisma, and
numeric values are range-checked.

## 4. Per-device ESP-NOW identity

Before: every node used the gateway's API key, so the server could only prove
“some device of this field sent this”. Any node could spoof another.

Now:

- Each MCU has its **own** API key (the app already generated it per row).
- The board is flashed with that key (`DEVICE_API_KEY` on nodes, `API_KEY` on the
  gateway) and computes `HMAC-SHA256(prefix || payload)` over every frame.
- The gateway relays the tag (`auth`), the signed prefix (`hdr`) and the raw
  payload (`raw`) to the server.
- The worker checks:
  1. the MQTT envelope key belongs to the field's **gateway** MCU;
  2. `auth` matches the **source** MCU's `apiKeyHash` (the server stores only the
     SHA-256 of the key, never the key itself);
  3. `(mcuId, counter)` was not already seen (bounded replay cache, cleared when a
     board re-pairs and restarts its counter).

Result: a node cannot impersonate another node, and an old frame cannot be
replayed. `PAIR_REQ` now also requires possession of the device key.

## 5. What is still open

- Frames are authenticated but **not encrypted**; anyone in radio range can read
  them. Per-field AEAD (network key) is the next phase.
- Nodes do not verify downlink frames, so an in-range attacker could inject a
  COMMAND/CONFIG addressed to a node. Same AEAD phase.
- MQTT payloads other than the gateway meta config are still plaintext JSON
  inside TLS: the broker (and anything terminating TLS) can read threshold,
  command and telemetry payloads. Extending end-to-end encryption to those is
  the next phase.
- Gateways share one broker username/password; per-field users, ACLs and
  per-gateway client certificates (mTLS) are not done yet.
- `wifiPassword` and the gateway's NVS are not encrypted at rest. Enable NVS
  encryption (and a DB/disk encryption layer) if physical theft is in scope.
- The worker's replay cache is in memory; a restart forgets it.
