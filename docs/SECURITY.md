# Security notes — MQTT worker & ESP-NOW mesh

Two layers were hardened together: the **worker's authority over the database**
and the **identity of each radio node**.

## 1. Least-privilege database role

The worker parses untrusted MQTT payloads, so it must not hold the application
role (which can read sessions, users and audit logs).

1. Create the role and its grants **once**, as the database owner:

   ```powershell
   psql "$env:DATABASE_URL" -v worker_password="'change-me'" `
     -f docker/postgres/worker-role.sql
   ```

   The script is idempotent. It grants:
   - `SELECT` on device metadata + notification tables;
   - `SELECT (id, email)` only on `"user"`;
   - `INSERT` on telemetry / connectivity / notification tables;
   - `UPDATE` on an explicit column list per table;
   - nothing on `AuditLog`, `session`, `account`, `verification`, `Threshold`.

2. Point the worker at it (store the password outside git):

   ```
   WORKER_DATABASE_URL="postgresql://ioseeds_worker:change-me@localhost:5432/<db>?schema=public"
   ```

   The worker logs a warning and falls back to `DATABASE_URL` while this is unset.

3. Network exposure: Postgres is now published on `127.0.0.1:5432` only. MQTT
   stays on the LAN because the gateways connect to it — put it behind a firewall
   or VPN, and add per-field MQTT users + ACLs (next step).

## 2. Publish bridge (Next.js → worker → broker)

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

## 3. Per-device ESP-NOW identity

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

## 4. What is still open

- Frames are authenticated but **not encrypted**; anyone in radio range can read
  them. Per-field AEAD (network key) is the next phase.
- Nodes do not verify downlink frames, so an in-range attacker could inject a
  COMMAND/CONFIG addressed to a node. Same AEAD phase.
- MQTT is plaintext (1883) with one shared broker account (Level 2).
- The worker's replay cache is in memory; a restart forgets it.
