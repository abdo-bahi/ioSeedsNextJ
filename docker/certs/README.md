# Broker TLS certificates

This directory holds the private CA and the Mosquitto server certificate used by
the TLS listener (`8883`). Field gateways **pin `ca.crt`**, so this CA does not
need to be trusted by browsers or the public.

Generated files are ignored by git (see the repo `.gitignore`). Only this
README and `generate-certs.sh` are committed.

## Generate

```bash
# Git Bash / WSL / Linux / macOS
./docker/certs/generate-certs.sh
```

It creates:

| File | Purpose |
|---|---|
| `ca.crt` | CA certificate — copy into gateway firmware (`MQTT_CA_CERT`) |
| `ca.key` | CA private key — **keep secret**, never commit or ship |
| `server.crt` | Broker certificate |
| `server.key` | Broker private key — **keep secret** |

The default SANs are `IP:192.168.100.35`, `IP:127.0.0.1`,
`DNS:ioseeds-broker`, `DNS:localhost`. Edit `SAN=` in the script if your broker
uses a different address, then regenerate with `--force`.

Regenerating the CA invalidates every gateway that pinned the old one, so they
must be re-flashed. Regenerating only the server certificate (keeping the CA) is
safe as long as the SANs still match.

On a Linux host the broker container runs as uid `1883` and must be able to read
`server.crt` and `server.key`. If it cannot start, run:

```bash
sudo chown 1883:1883 docker/certs/server.key docker/certs/server.crt
sudo chmod 640 docker/certs/server.key
```

## Wire it up

1. Start the broker with the certs mounted:

   ```bash
   docker compose up -d mosquitto
   ```

   Compose mounts this directory read-only at `/mosquitto/certs`, and
   `docker/mosquitto.conf` points the `8883` listener at it.

2. Confirm the TLS listener from the host:

   ```bash
   openssl s_client -connect 192.168.100.35:8883 -CAfile docker/certs/ca.crt -servername ioseeds-broker
   ```

   Look for `Verify return code: 0 (ok)`.

3. Pin the CA in the gateway firmware. Open `docker/certs/ca.crt` and paste the
   full PEM block into `MQTT_CA_CERT` in
   `firmware/mesh/ESP32_Gateway/ESP32_Gateway.ino`.

## Ports

- `8883` — TLS, exposed on `0.0.0.0` for field gateways.
- `1883` — plaintext, bound to `127.0.0.1` only (the local worker).
- `9001` — WebSocket, loopback only (browser debugging).

## Clock requirement

The ESP32 must have a correct clock before TLS validation succeeds. The gateway
starts SNTP after joining Wi-Fi and falls back to a build-time timestamp if the
network time server is unreachable. A gateway with a wrong clock fails the
handshake with a certificate-not-yet-valid / expired error.
