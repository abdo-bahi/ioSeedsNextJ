// Encrypted gateway meta config.
//
// The gateway receives its Wi-Fi + broker settings as an AES-256-GCM blob over
// MQTT (on the normal `mesh/down` topic). The broker only sees ciphertext.
//
// Key agreement needs no new secret on either side:
//   server stores apiKeyHash = SHA256(API_KEY)          (already in the DB)
//   gateway computes SHA256(API_KEY) from its flashed key
//   key = HKDF-SHA256(ikm = apiKeyHash, salt, info, 32)
//
// Payload shape (published with retain=false):
//   { "cmd": "meta", "v": 3, "nonce": "<b64 12B>", "data": "<b64 ct||tag>" }
// AAD binds the protocol name and the version, which the gateway persists and
// rejects when it sees a value it has already applied.

import crypto from "crypto";

export const META_SALT = "ioseeds-meta-salt";
export const META_INFO = "ioseeds-config-v1";
export const META_AAD_PREFIX = "ioseeds-meta-v1:";

export type GatewayMetaPlain = {
  farmId: string;
  fieldId: string;
  wifiSsid: string;
  wifiPassword: string;
  mqttHost: string;
  mqttPort: number;
  mqttUser: string;
  mqttPassword: string;
};

export function deriveMetaKey(apiKeyHashHex: string): Buffer {
  const ikm = Buffer.from(apiKeyHashHex, "hex");
  if (ikm.length !== 32) {
    throw new Error("apiKeyHash must be a 32-byte SHA-256 hex digest");
  }
  return Buffer.from(
    crypto.hkdfSync(
      "sha256",
      ikm,
      Buffer.from(META_SALT, "utf8"),
      Buffer.from(META_INFO, "utf8"),
      32
    )
  );
}

export function sealGatewayMeta(
  apiKeyHashHex: string,
  version: number,
  plain: GatewayMetaPlain
): { v: number; nonce: string; data: string } {
  if (!Number.isInteger(version) || version <= 0) {
    throw new Error("meta version must be a positive integer");
  }

  const key = deriveMetaKey(apiKeyHashHex);
  const nonce = crypto.randomBytes(12);
  const aad = Buffer.from(`${META_AAD_PREFIX}${version}`, "utf8");

  const cipher = crypto.createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(plain), "utf8")),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();

  return {
    v: version,
    nonce: nonce.toString("base64"),
    // mbedTLS expects ciphertext || tag.
    data: Buffer.concat([ciphertext, tag]).toString("base64"),
  };
}

// Broker details pushed to gateways. These are the LAN-facing TLS endpoint,
// not the loopback URL the worker uses. Credentials are shared by all gateways.
export function gatewayBrokerConfig(): {
  mqttHost: string;
  mqttPort: number;
  mqttUser: string;
  mqttPassword: string;
} {
  let host = process.env.MQTT_GATEWAY_HOST ?? "";
  let port = Number(process.env.MQTT_GATEWAY_PORT ?? 0);

  if (!host) {
    try {
      host = new URL(process.env.MQTT_BROKER_URL ?? "").hostname;
    } catch {
      host = "";
    }
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) port = 8883;

  return {
    mqttHost: host,
    mqttPort: port,
    mqttUser: process.env.MQTT_USER ?? "",
    mqttPassword: process.env.MQTT_PASSWORD ?? "",
  };
}
