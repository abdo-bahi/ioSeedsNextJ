#!/usr/bin/env bash
# Generate a private CA and a TLS server certificate for the Mosquitto broker.
#
# Field gateways pin the CA certificate (ca.crt) in their firmware, so a
# self-signed private CA is enough. No public DNS or Let's Encrypt account is
# needed, and the broker certificate does not have to be trusted by browsers.
#
# Usage:
#   ./docker/certs/generate-certs.sh              # create if missing
#   ./docker/certs/generate-certs.sh --force      # overwrite existing certs
#
# Requirements: openssl 1.1.1+ (Git for Windows, WSL, Linux, macOS).
#
# The server certificate is valid for the SANs below. If your broker is reached
# by a different IP or hostname, edit SAN below and re-run with --force, then
# re-flash the gateways with the new CA (only needed if the CA changed).
set -euo pipefail

# ── Settings ──────────────────────────────────────────────────────
# Broker address(es). Add DNS names and IPs separated by commas.
SAN="IP:192.168.100.35,IP:127.0.0.1,DNS:ioseeds-broker,DNS:localhost"

CA_DAYS=3650          # private CA lifetime
SERVER_DAYS=825       # server cert lifetime (Apple/browser-friendly)
CA_SUBJECT="/CN=IOSeeds Private CA/O=IOSeeds"
SERVER_SUBJECT="/CN=ioseeds-broker/O=IOSeeds"

# ── Paths ─────────────────────────────────────────────────────────
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CA_KEY="$SCRIPT_DIR/ca.key"
CA_CRT="$SCRIPT_DIR/ca.crt"
SERVER_KEY="$SCRIPT_DIR/server.key"
SERVER_CRT="$SCRIPT_DIR/server.crt"
SERVER_CSR="$SCRIPT_DIR/server.csr"
SERVER_EXT="$SCRIPT_DIR/server.ext"

FORCE=0
if [[ "${1:-}" == "--force" ]]; then
  FORCE=1
fi

if [[ -f "$CA_CRT" && $FORCE -eq 0 ]]; then
  echo "[certs] $CA_CRT already exists."
  echo "[certs] Re-run with --force to overwrite (gateways must then be re-flashed)."
  exit 0
fi

command -v openssl >/dev/null 2>&1 || {
  echo "[certs] openssl not found. Install it or use Git Bash/WSL." >&2
  exit 1
}

umask 077   # keys are created 0600

# ── 1) Private CA (EC P-256) ──────────────────────────────────────
echo "[certs] creating private CA..."
openssl ecparam -name prime256v1 -genkey -noout -out "$CA_KEY"
openssl req -x509 -new -key "$CA_KEY" -sha256 -days "$CA_DAYS" \
  -subj "$CA_SUBJECT" -out "$CA_CRT"

# ── 2) Server key + CSR ───────────────────────────────────────────
echo "[certs] creating server key and CSR..."
openssl ecparam -name prime256v1 -genkey -noout -out "$SERVER_KEY"
openssl req -new -key "$SERVER_KEY" -subj "$SERVER_SUBJECT" -out "$SERVER_CSR"

# ── 3) Sign the server cert with the SAN extension ────────────────
cat > "$SERVER_EXT" <<EOF
basicConstraints = CA:FALSE
keyUsage = digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = $SAN
EOF

echo "[certs] signing server certificate..."
openssl x509 -req -in "$SERVER_CSR" -CA "$CA_CRT" -CAkey "$CA_KEY" \
  -CAcreateserial -out "$SERVER_CRT" -days "$SERVER_DAYS" -sha256 \
  -extfile "$SERVER_EXT"

rm -f "$SERVER_CSR" "$SERVER_EXT"

# Certificates are public; keys stay private. The broker process (the
# mosquitto container user, uid 1883) must be able to read server.crt/server.key.
# On Windows bind mounts permissions are not enforced, so this just works. On a
# Linux host, if the container cannot read the key:
#   sudo chown 1883:1883 docker/certs/server.key && sudo chmod 640 docker/certs/server.key
chmod 644 "$CA_CRT" "$SERVER_CRT"
chmod 600 "$CA_KEY" "$SERVER_KEY"

# ── 4) Sanity checks ──────────────────────────────────────────────
echo
echo "[certs] verifying chain..."
openssl verify -CAfile "$CA_CRT" "$SERVER_CRT"

echo
echo "[certs] server certificate SANs:"
openssl x509 -in "$SERVER_CRT" -noout -ext subjectAltName

echo
echo "[certs] done:"
echo "  CA cert     : $CA_CRT   (pin this in gateway firmware)"
echo "  Server cert : $SERVER_CRT"
echo "  Server key  : $SERVER_KEY"
echo
echo "Next steps:"
echo "  1. Copy the contents of ca.crt into MQTT_CA_CERT in"
echo "     firmware/mesh/ESP32_Gateway/ESP32_Gateway.ino"
echo "  2. docker compose restart mosquitto"
echo "  3. Re-flash gateways and confirm they connect on port 8883"
