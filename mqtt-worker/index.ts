import mqtt from "mqtt";
import crypto from "crypto";
import * as dotenv from "dotenv";
import path from "path";
import { z } from "zod";
// Load .env manually from project root
dotenv.config({ path: path.resolve(__dirname, "../.env") });

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import type { MCU } from "../generated/prisma/client";
import type { Prisma } from "../generated/prisma/client";
import { notify } from "../src/lib/notifications";
import { convertRawToPhysical } from "../src/lib/sensor-conversion";
import {
  MESH_ACK,
  meshCfg as buildMeshCfg,
  meshTopic,
  type MeshActuatorForConfig,
  type MeshSensorForConfig,
} from "../src/lib/mesh-config";

import http from "http";

interface MQTTData {
  value?: string | number;
  rawValue?: string | number;
  unit?: string;
  state?: string | boolean | number;
  status?: string;
  source?: string;
  apiKey?: string;
  commandId?: string;
  success?: boolean;
  message?: string;
  // Battery — devices may send either field name.
  batteryPercent?: string | number;
  battery?: string | number;
  // Mesh envelope (gateway → server). The gateway adds apiKey/deviceId/counter/hops.
  type?: string;
  deviceId?: number;
  counter?: number;
  hops?: number;
  ttl?: number;
  mac?: string;
  cfgVersion?: number;
  // REPORT: [{ sensorId, value?, rawValue? }] or { "<sensorId>": { value } }
  data?: unknown;
  // REPORT: threshold edges the gateway fired, for notifications.
  thr?: { id: string; dir: number; value: number }[];
  // ACK: explicit name of the acknowledged message ("pair_ok" | "config" | "command")
  forType?: string;
  refId?: number; // ACK: cmdId or config version
  result?: number; // ACK: 0 = ok
}

// ── Inbound payload schemas ────────────────────────────────────────
// Everything arriving on the broker is untrusted: validate shape and ranges
// before it ever reaches Prisma.
const meshUpSchema = z.object({
  apiKey: z.string().min(16).max(256),
  deviceId: z.number().int().min(1).max(65534),
  counter: z.number().int().min(0).max(0xffffffff),
  hops: z.number().int().min(0).max(64).optional(),
  ttl: z.number().int().min(0).max(64).optional(),
  type: z.enum(["hello", "report", "pair_req", "ack"]),
  hdr: z.string().regex(/^[0-9a-f]{22}$/i),
  auth: z.string().regex(/^[0-9a-f]{16}$/i),
  raw: z.string().max(256).optional(),
  mac: z
    .string()
    .regex(/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/i)
    .optional(),
  cfgVersion: z.number().int().min(0).max(255).optional(),
  data: z.unknown().optional(),
  // Threshold edges evaluated on the gateway for this REPORT. The gateway is
  // authenticated by its own MQTT key; these are not part of the node's HMAC.
  thr: z
    .array(
      z.object({
        id: z.string().min(1).max(64),
        dir: z.number().int().min(0).max(1), // 0 = min, 1 = max
        value: z.number(), // aggregated value after divisor
      })
    )
    .max(16)
    .optional(),
  forType: z.enum(["pair_ok", "config", "command"]).optional(),
  refId: z.number().int().min(0).max(65535).optional(),
  result: z.number().int().min(0).max(255).optional(),
});
type MeshUp = z.infer<typeof meshUpSchema>;

const deviceMessageSchema = z
  .object({
    apiKey: z.string().min(16).max(256),
    value: z.union([z.string(), z.number()]).optional(),
    rawValue: z.union([z.string(), z.number()]).optional(),
    unit: z.string().max(16).optional(),
    state: z.union([z.boolean(), z.string().max(16), z.number()]).optional(),
    status: z.string().max(32).optional(),
    source: z
      .enum(["will", "connect", "disconnect", "message", "status"])
      .optional(),
    commandId: z.string().max(64).optional(),
    batteryPercent: z.union([z.string(), z.number()]).optional(),
    battery: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

// Normalise a battery value from a payload to a 0-100 number (or undefined).
function parseBattery(data: MQTTData): number | undefined {
  const raw = data.batteryPercent ?? data.battery;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(100, Math.max(0, n));
}

// ── HTTP publish bridge (Next.js server → broker) ──────────────────
// This endpoint can actuate hardware, so it is deliberately narrow:
//  - a single shared secret, compared in constant time, must be configured;
//  - only server→device topics match the allowlist;
//  - retained commands are refused (they would replay after a reboot);
//  - the body is size-limited and schema-validated.
// Bind it to loopback unless WORKER_BIND explicitly widens it.
const PUBLISH_TOPIC_RE =
  /^irrigation\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\/(mesh\/down|[A-Za-z0-9_-]{1,64}\/(config|sensors|actuators|schedules|thresholds|actuator\/[A-Za-z0-9_-]{1,64}\/cmd))$/;
const MAX_BODY_BYTES = 16 * 1024;

const publishBodySchema = z.object({
  topic: z.string().regex(PUBLISH_TOPIC_RE),
  payload: z.record(z.string(), z.unknown()),
  retain: z.boolean().optional().default(false),
});

// Fail closed: an unset/short WORKER_SECRET disables the bridge entirely
// (otherwise '' === undefined would let anyone publish).
function workerSecretMatches(given: unknown): boolean {
  const expected = process.env.WORKER_SECRET;
  if (!expected || expected.length < 16) return false;
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const httpServer = http.createServer((req, res) => {
  const reply = (code: number, body: object) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  if (req.method !== "POST") return reply(405, { error: "method" });
  if (!workerSecretMatches(req.headers["x-worker-key"])) {
    return reply(401, { error: "Unauthorized" });
  }

  const chunks: Buffer[] = [];
  let size = 0;
  let tooBig = false;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      tooBig = true;
      return;
    }
    chunks.push(chunk);
  });
  req.on("end", () => {
    if (tooBig) return reply(413, { error: "Payload too large" });

    let parsed: z.infer<typeof publishBodySchema>;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const result = publishBodySchema.safeParse(body);
      if (!result.success)
        return reply(400, { error: "Invalid publish request" });
      parsed = result.data;
    } catch {
      return reply(400, { error: "Invalid JSON" });
    }

    if (parsed.retain && parsed.topic.endsWith("/cmd")) {
      return reply(400, { error: "Retained commands are refused" });
    }

    client.publish(parsed.topic, JSON.stringify(parsed.payload), {
      qos: 2,
      retain: parsed.retain,
    });
    console.log(
      `📤 Published to ${parsed.topic}${parsed.retain ? " (retained)" : ""}`
    );
    reply(200, { ok: true });
  });
});

httpServer.listen(
  Number(process.env.WORKER_PORT ?? 3001),
  process.env.WORKER_BIND ?? "127.0.0.1",
  () => {
    console.log(
      `📡 Worker HTTP server on ${process.env.WORKER_BIND ?? "127.0.0.1"}:${
        process.env.WORKER_PORT ?? 3001
      }`
    );
  }
);

// ✅ Create directly here — not from prisma/lib/prisma.ts
// The worker must NOT run as the app's database role: it parses untrusted MQTT.
// Preferred: WORKER_DATABASE_URL. Otherwise WORKER_DB_PASSWORD switches the
// DATABASE_URL credentials to the least-privilege role created by
// docker/postgres/worker-role.sql (run automatically by `db-worker-init`).
function resolveWorkerDatabaseUrl(): string {
  if (process.env.WORKER_DATABASE_URL) return process.env.WORKER_DATABASE_URL;

  const base = process.env.DATABASE_URL;
  const password = process.env.WORKER_DB_PASSWORD;
  if (base && password) {
    const url = new URL(base);
    url.username = process.env.WORKER_DB_USER || "ioseeds_worker";
    url.password = password;
    return url.toString();
  }

  console.warn(
    "⚠️  WORKER_DATABASE_URL / WORKER_DB_PASSWORD not set — falling back to DATABASE_URL (full app role)"
  );
  return base!;
}

const adapter = new PrismaPg({ connectionString: resolveWorkerDatabaseUrl() });
const prisma = new PrismaClient({ adapter });

// ── EnvironmentData batch buffer (flushes every 5s or 500 rows) ─────────
// Uses raw SQL INSERT ... ON CONFLICT for TimescaleDB hypertable performance.
interface EnvDataRow {
  id: string;
  value: number;
  rawValue: number | null;
  createdAt: Date;
  fk_sensor: string;
  fk_action: string | null;
}
const envDataBuffer: EnvDataRow[] = [];
const ENV_BATCH_MAX = 500;
const ENV_BATCH_MS = 5000;

async function flushEnvDataBuffer() {
  if (envDataBuffer.length === 0) return;
  const rows = envDataBuffer.splice(0, ENV_BATCH_MAX);
  const values = rows
    .map(
      (r) =>
        `('${r.id}',${r.value},${
          r.rawValue ?? "NULL"
        },'${r.createdAt.toISOString()}','${r.fk_sensor}',${
          r.fk_action ? `'${r.fk_action}'` : "NULL"
        })`
    )
    .join(",");
  const sql = `
    INSERT INTO "EnvironmentData" ("id","value","rawValue","createdAt","fk_sensor","fk_action")
    VALUES ${values}
    ON CONFLICT ("id","createdAt") DO NOTHING
  `;
  try {
    await prisma.$executeRawUnsafe(sql);
  } catch (e) {
    console.error(
      "❌ EnvironmentData batch insert failed, falling back to individual:",
      e
    );
    // Fallback: individual inserts so we don't lose data
    for (const r of rows) {
      try {
        await prisma.environmentData.create({ data: r });
      } catch (e2) {
        console.error("❌ Individual insert also failed:", e2);
      }
    }
  }
}

// Periodic flush
setInterval(flushEnvDataBuffer, ENV_BATCH_MS);
// Flush on shutdown
process.on("SIGINT", flushEnvDataBuffer);
process.on("SIGTERM", flushEnvDataBuffer);

// ── Dead letter queue for failed mesh frames ────────────────────────────
async function deadLetterMeshFrame(
  fieldId: string,
  mcuId: string,
  counter: number,
  payload: unknown,
  error: Error | string
) {
  const errMsg = error instanceof Error ? error.message : String(error);
  try {
    await prisma.meshFrameDeadLetter.create({
      data: {
        fieldId,
        mcuId,
        counter,
        payload: payload as Prisma.InputJsonValue,
        error: errMsg,
      },
    });
    console.warn(
      `📥 Dead-lettered mesh frame: field=${fieldId} mcu=${mcuId} counter=${counter}`
    );
  } catch (e) {
    console.error("❌ Failed to write dead letter:", e);
  }
}

async function retryDeadLetters() {
  const cutoff = new Date(Date.now() - 60 * 60 * 1000); // retry frames from last hour
  const dead = await prisma.meshFrameDeadLetter.findMany({
    where: { createdAt: { gte: cutoff }, attempts: { lt: 5 } },
    take: 50,
    orderBy: { createdAt: "asc" },
  });
  for (const d of dead) {
    try {
      // Re-process by calling handleMeshUp directly
      await handleMeshUp(d.fieldId, d.payload);
      await prisma.meshFrameDeadLetter.delete({ where: { id: d.id } });
      console.log(`♻️  Replayed dead letter: ${d.id}`);
    } catch (e) {
      await prisma.meshFrameDeadLetter.update({
        where: { id: d.id },
        data: {
          attempts: { increment: 1 },
          lastAttempt: new Date(),
          error: String(e),
        },
      });
    }
  }
}

// Retry dead letters every 5 minutes
setInterval(retryDeadLetters, 5 * 60 * 1000);

const client = mqtt.connect(process.env.MQTT_BROKER_URL!, {
  username: process.env.MQTT_USER,
  password: process.env.MQTT_PASSWORD,
  clientId: "irrigation-worker",
  reconnectPeriod: 3000,
  clean: true,
});

// ── Validate MCU API key ───────────────────────────────────────────
function sha256(value: string) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

async function validateMCU(mcuId: string, fieldId: string, rawApiKey: string) {
  const apiKeyHash = sha256(rawApiKey);

  return await prisma.mCU.findFirst({
    where: {
      id: mcuId,
      apiKeyHash,
      isActive: true,
      fk_irrigationField: fieldId,
    },
  });
}

// Mesh frames are authenticated twice:
//  1. the MQTT envelope carries the GATEWAY's own API key (proves which field relayed it);
//  2. the frame carries an 8-byte HMAC tag keyed with SHA256(the source node's API key).
// The server stores only that SHA256 (apiKeyHash), so it can verify the tag without
// keeping the raw device key. A node therefore cannot impersonate another node.
async function findGatewayMCU(fieldId: string) {
  const field = await prisma.irrigationField.findUnique({
    where: { id: fieldId },
    include: { gatewayMcu: { select: { id: true, apiKeyHash: true } } },
  });
  return field?.gatewayMcu ?? null;
}

function hashEquals(rawApiKey: string, expectedHex: string): boolean {
  if (!expectedHex) return false;
  const got = Buffer.from(sha256(rawApiKey), "hex");
  const want = Buffer.from(expectedHex, "hex");
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// Numeric Mesh::Type values that may be forwarded by the gateway.
const MESH_TYPE_NUM: Record<string, number> = {
  hello: 3,
  report: 4,
  pair_req: 5,
  ack: 9,
};

// HMAC-SHA256(prefix || payload)[0..8], where prefix is
// version,type,src(LE16),dst(LE16),counter(LE32),len — exactly what the firmware signs.
function verifyMeshFrame(apiKeyHashHex: string, frame: MeshUp): boolean {
  const hdr = Buffer.from(frame.hdr, "hex");
  const raw = Buffer.from(frame.raw ?? "", "base64");
  if (hdr.length !== 11) return false;
  if (hdr[0] !== 1) return false; // Mesh::VERSION
  if (hdr[1] !== MESH_TYPE_NUM[frame.type]) return false;
  if (hdr[10] !== raw.length) return false;
  const src = hdr[2] | (hdr[3] << 8);
  if (src !== frame.deviceId) return false;

  const expected = crypto
    .createHmac("sha256", Buffer.from(apiKeyHashHex, "hex"))
    .update(hdr)
    .update(raw)
    .digest()
    .subarray(0, 8);
  const got = Buffer.from(frame.auth, "hex");
  return got.length === 8 && crypto.timingSafeEqual(expected, got);
}

// ── Persistent replay cache (DB-backed, survives worker restarts) ────────
// Keyed by (fieldId, mcuId, counter) where mcuId = meshId as string.
// Uses a unique index to handle concurrent inserts atomically.
async function firstTimeFrame(
  fieldId: string,
  mcuId: string,
  counter: number
): Promise<boolean> {
  try {
    await prisma.meshFrameReplay.create({
      data: { fieldId, mcuId, counter },
    });
    return true;
  } catch (e) {
    const err = e as { code?: string };
    if (err.code === "P2002") return false; // unique violation = already seen
    throw e;
  }
}

// A re-paired / reflashed board restarts its counter. Remove old entries so
// the fresh sequence is accepted; the signature still proves it is the same key.
async function forgetFrames(fieldId: string, mcuId: string) {
  await prisma.meshFrameReplay.deleteMany({
    where: { fieldId, mcuId },
  });
}

// Background cleanup: remove entries older than 24h to keep the table bounded.
// Runs every hour.
setInterval(async () => {
  try {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const result = await prisma.meshFrameReplay.deleteMany({
      where: { createdAt: { lt: cutoff } },
    });
    if (result.count > 0) {
      console.log(`🧹 Cleaned ${result.count} old mesh frame replay entries`);
    }
  } catch (e) {
    console.error("❌ Mesh frame replay cleanup error:", e);
  }
}, 60 * 60 * 1000);

// A mesh frame names its source by the numeric ID flashed into the board.
async function findMeshMCU(fieldId: string, meshId: number) {
  return await prisma.mCU.findFirst({
    where: {
      fk_irrigationField: fieldId,
      meshId,
      isActive: true,
    },
    include: {
      irrigationField: { include: { FarmingUnit: true } },
    },
  });
}

type MeshMCU = NonNullable<Awaited<ReturnType<typeof findMeshMCU>>>;

// Sensors that participate in a mesh REPORT: they have a short wire ID and an
// active parent MCU. Their driver comes from SensorType, so the worker never
// hardcodes "soil_moisture"/"temperature".
async function loadMeshSensors(mcuId: string): Promise<MeshSensorForConfig[]> {
  return prisma.sensor.findMany({
    where: { fk_mcu: mcuId, isActive: true, meshSensorId: { not: null } },
    orderBy: { meshSensorId: "asc" },
    select: {
      id: true,
      meshSensorId: true,
      meshPin: true,
      sensorType: { select: { meshDriver: true } },
    },
  });
}

// Actuators that participate in CONFIG: short wire ID + GPIO pin. Without this
// list a node would fall back to its sketch's default pin after a resync.
async function loadMeshActuators(
  mcuId: string
): Promise<MeshActuatorForConfig[]> {
  return prisma.actuator.findMany({
    where: { fk_mcu: mcuId, isActive: true, meshActuatorId: { not: null } },
    orderBy: { meshActuatorId: "asc" },
    select: {
      id: true,
      meshActuatorId: true,
      meshPin: true,
    },
  });
}

// Publish a server → mesh downlink. Commands are never retained: a retained
// command would be replayed (and re-executed) after a gateway reboot.
function publishMeshDown(
  farmId: string,
  fieldId: string,
  payload: object,
  retain = false
) {
  const topic = meshTopic(farmId, fieldId);
  client.publish(topic, JSON.stringify(payload), { qos: 1, retain });
  console.log(`📤 Mesh down → ${topic}:`, JSON.stringify(payload));
}

// Avoid flooding a node with config messages while it has not applied one yet.
const lastConfigPush = new Map<string, number>();
const CONFIG_PUSH_MIN_MS = 15_000;

async function maybePushConfig(mcu: MeshMCU, sensors?: MeshSensorForConfig[]) {
  const meshId = mcu.meshId;
  if (meshId == null) return;
  const reported = mcu.reportedConfigVersion ?? 0;
  if (reported >= mcu.configVersion) return; // node is up to date
  const last = lastConfigPush.get(mcu.id) ?? 0;
  if (Date.now() - last < CONFIG_PUSH_MIN_MS) return;
  lastConfigPush.set(mcu.id, Date.now());

  const list = sensors ?? (await loadMeshSensors(mcu.id));
  const actuators = await loadMeshActuators(mcu.id);
  const farmId = mcu.irrigationField.FarmingUnit!.id;
  publishMeshDown(farmId, mcu.fk_irrigationField, {
    cmd: "config",
    id: meshId,
    cfg: buildMeshCfg(mcu, list, actuators),
  });
}

// ── SSE broadcast ──────────────────────────────────────────────────
async function broadcast(event: string, data: unknown) {
  console.log("📡 worker broadcast CALLED");

  try {
    await fetch(
      `${process.env.NEXT_PUBLIC_BETTER_AUTH_URL}/api/sse/broadcast`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-worker-key": process.env.WORKER_SECRET ?? "",
        },
        body: JSON.stringify({ event, data }),
      }
    );
  } catch (error) {
    console.error("❌ SSE broadcast failed:", error);
  }
}

// ── Device presence / connectivity tracking ─────────────────────────
async function logDeviceEvent(
  deviceType: "MCU" | "SENSOR" | "ACTUATOR",
  deviceId: string,
  deviceName: string | null,
  event: "ON" | "OFF" | "SLEEPING" | "ERROR",
  source: "connect" | "disconnect" | "will" | "status" | "watchdog" | "message"
) {
  try {
    await prisma.deviceConnectionLog.create({
      data: { deviceType, deviceId, deviceName, event, source },
    });
  } catch (e) {
    console.error("❌ Failed to log device event:", e);
  }
}

// Update an MCU's presence in DB + log + broadcast. No-ops when unchanged.
async function setMCUPresence(
  mcu: MCU,
  status: "ONLINE" | "OFFLINE" | "SLEEPING" | "ERROR",
  source: "connect" | "disconnect" | "will" | "status" | "watchdog" | "message",
  batteryPercent?: number
) {
  const changed = mcu.status !== status;
  // Log connectivity events (connect/disconnect/will) even when the status
  // didn't change (e.g. MCU was already ONLINE) so every session is recorded.
  const loggable =
    changed ||
    source === "connect" ||
    source === "disconnect" ||
    source === "will";
  const event =
    status === "ONLINE"
      ? ("ON" as const)
      : status === "OFFLINE"
      ? ("OFF" as const)
      : status; // SLEEPING / ERROR

  console.log("***********battery mcu" + batteryPercent);

  await prisma.mCU.update({
    where: { id: mcu.id },
    // The watchdog flags a device OFFLINE without any inbound message —
    // keep the real lastSeenAt instead of overwriting it with the flag time.
    data: {
      status,
      ...(source !== "watchdog" ? { lastSeenAt: new Date() } : {}),
      ...(batteryPercent !== undefined ? { batteryPercent } : {}),
    },
  });

  if (loggable) {
    await logDeviceEvent("MCU", mcu.id, mcu.name, event, source);
    console.log(`📡 MCU ${mcu.name} → ${status} (${source})`);
  }

  await broadcast("device_status", {
    mcuId: mcu.id,
    name: mcu.name,
    fieldId: mcu.fk_irrigationField,
    status,
    batteryPercent,
    lastSeenAt: new Date().toISOString(),
  });

  if (changed && status === "OFFLINE") {
    await notify(
      {
        type: "MCU_INACTIVE",
        title: "📡 MCU hors ligne",
        message: `${mcu.name} est passé hors ligne`,
        fk_mcu: mcu.id,
        fieldId: mcu.fk_irrigationField,
      },
      (d) => broadcast("notification", d),
      prisma
    );
  }
}

// Any valid message = the MCU is alive → touch lastSeenAt (+ ONLINE if it dropped).
async function touchMCU(mcu: MCU) {
  if (mcu.status !== "ONLINE") {
    await setMCUPresence(mcu, "ONLINE", "message" as const);
  } else {
    await prisma.mCU.update({
      where: { id: mcu.id },
      data: { lastSeenAt: new Date() },
    });
  }
}

// ── Watchdog: flag MCUs that stopped talking ────────────────────────
async function checkDevicePresence() {
  try {
    const mcus = await prisma.mCU.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        status: true,
        lastSeenAt: true,
        sleepingTime: true,
        fk_irrigationField: true,
      },
    });
    const now = Date.now();
    for (const mcu of mcus) {
      if (!mcu.lastSeenAt || mcu.status === "OFFLINE") continue;
      const staleMs = now - mcu.lastSeenAt.getTime();
      const allowedMs =
        mcu.sleepingTime > 0
          ? Math.max(mcu.sleepingTime * 2 * 1000, 60_000)
          : 120_000;
      if (staleMs > allowedMs) {
        await setMCUPresence(mcu as MCU, "OFFLINE", "watchdog" as const);
      }
    }
  } catch (e) {
    console.error("❌ Watchdog error:", e);
  }
}
setInterval(checkDevicePresence, 30_000);

// ── Subscribe ──────────────────────────────────────────────────────
client.on("connect", () => {
  console.log("✅ MQTT Worker connected");

  const topics = [
    "irrigation/+/+/+/sensor/+/data", // sensor readings
    "irrigation/+/+/+/actuator/+/state", // actuator state reports
    "irrigation/+/+/+/status", // MCU online/offline fecheck
    "irrigation/+/+/+/ack", // command acknowledgements
    "irrigation/+/+/mesh/up", // ESP-NOW mesh frames forwarded by the gateway
  ];

  client.subscribe(topics, { qos: 1 }, (err) => {
    if (err) console.error("Subscribe error:", err);
    else console.log("📡 Subscribed to:", topics);
  });
});

// ── Route messages ─────────────────────────────────────────────────
client.on("message", async (topic, payload) => {
  try {
    const parts = topic.split("/");
    // irrigation / farmId / fieldId / <rest>
    const [, , fieldId] = parts;
    const data = JSON.parse(payload.toString());

    // Mesh frames: irrigation/<farm>/<field>/mesh/up
    // parts[3] is "mesh", not an MCU id, so they need their own branch.
    // Shape + ranges are validated there before anything touches the DB.
    if (parts[3] === "mesh" && parts[4] === "up") {
      // Gateway meta acknowledgement: a plain status, authenticated with the
      // gateway's own API key, not a mesh frame.
      if ((data as { type?: unknown })?.type === "meta_ack") {
        await handleGatewayMetaAck(fieldId, data);
        return;
      }
      try {
        await handleMeshUp(fieldId, data);
      } catch (e) {
        const d = data as { deviceId?: unknown; counter?: unknown };
        await deadLetterMeshFrame(
          fieldId,
          String(d.deviceId ?? "unknown"),
          Number(d.counter ?? 0),
          data,
          e as Error
        );
      }
      return;
    }

    // Firmware topics: irrigation/<farm>/<field>/<mcuId>/...
    const mcuId = parts[3];
    const parsed = deviceMessageSchema.safeParse(data);
    if (!parsed.success) {
      console.warn(`⚠️  Rejected malformed payload on ${topic}`);
      return;
    }

    // Validate MCU
    const mcu = await validateMCU(mcuId, fieldId, parsed.data.apiKey);
    if (!mcu) {
      console.warn(`⚠️  Rejected message — invalid apiKey for mcuId=${mcuId}`);
      return;
    }

    // Any valid message proves the MCU is connected → refresh presence
    await touchMCU(mcu);

    // Route by topic pattern
    if (parts[4] === "sensor" && parts[6] === "data") {
      await handleSensorData(mcu, parts[5], parsed.data as MQTTData);
    } else if (parts[4] === "actuator" && parts[6] === "state") {
      await handleActuatorState(mcu, parts[5], parsed.data as MQTTData);
    } else if (parts[4] === "status") {
      await handleMCUStatus(mcu, parsed.data as MQTTData);
    } else if (parts[4] === "ack") {
      await handleAck(mcu, parsed.data as MQTTData);
    }
  } catch (err) {
    console.error("Message error:", err, "topic:", topic);
  }
});

// ── 1. Sensor data handler ─────────────────────────────────────────
async function handleSensorData(mcu: MCU, sensorId: string, data: MQTTData) {
  console.log(
    `🌱 Sensor ${sensorId}: value=${data.value} raw=${data.rawValue}`
  );

  // Verify sensor belongs to this MCU
  const sensor = await prisma.sensor.findFirst({
    where: { id: sensorId, fk_mcu: mcu.id, isActive: true },
  });

  if (!sensor) {
    console.warn(`⚠️  Sensor ${sensorId} not found or inactive`);
    return;
  }

  // ── Convert raw ADC → physical value using the APP configuration ──
  // The ESP only sends the raw reading; the sensor's min/max analogue and
  // converted ranges (set in the app) are the source of truth.
  const rawValue =
    data.rawValue !== undefined &&
    data.rawValue !== null &&
    data.rawValue !== ""
      ? Number(data.rawValue)
      : null;
  const reportedValue =
    data.value !== undefined && data.value !== null && data.value !== ""
      ? Number(data.value)
      : null;

  const value =
    sensor.rowValueConversion && rawValue !== null && Number.isFinite(rawValue)
      ? convertRawToPhysical(
          rawValue,
          sensor.minAnalogue,
          sensor.maxAnalogue,
          sensor.minToConvertValue,
          sensor.maxToConvertValue
        )
      : reportedValue ?? rawValue;

  if (value === null || !Number.isFinite(value)) {
    console.warn(`⚠️  Sensor ${sensorId} sent no usable value`);
    return;
  }

  const unit = data.unit ?? sensor.unit ?? "";

  // Save reading (converted value + raw ADC) — buffered for batch insert
  envDataBuffer.push({
    id: crypto.randomUUID(),
    value,
    rawValue,
    createdAt: new Date(),
    fk_sensor: sensor.id,
    fk_action: null,
  });
  if (envDataBuffer.length >= ENV_BATCH_MAX) await flushEnvDataBuffer();

  // Track sensor liveness + battery level reported by the sensor
  const batteryPercent = parseBattery(data);
  console.log("***********battery sensor" + batteryPercent);

  await prisma.sensor.update({
    where: { id: sensor.id },
    data: {
      lastSeenAt: new Date(),
      ...(batteryPercent !== undefined ? { batteryPercent } : {}),
    },
  });

  // Broadcast to dashboard
  await broadcast("sensor_reading", {
    mcuId: mcu.id,
    sensorId: sensor.id,
    sensorType: sensor.fk_sensorType,
    fieldId: mcu.fk_irrigationField,
    value,
    rawValue,
    unit,
    batteryPercent: batteryPercent ?? sensor.batteryPercent ?? null,
    timestamp: new Date().toISOString(),
  });

  console.log(
    `✅ Reading saved: ${sensor.name} = ${value}${unit} (raw ${rawValue})`
  );

  // Thresholds are evaluated on the gateway (see cmd:"thresholds" downlink),
  // not here — the worker only records readings and tracks command ACKs.
}

// ── 2. Actuator state handler ──────────────────────────────────────
async function handleActuatorState(
  mcu: MCU,
  actuatorId: string,
  data: MQTTData
) {
  console.log(`⚡ Actuator ${actuatorId}: state=${data.state}`);

  // Verify actuator belongs to this MCU
  const actuator = await prisma.actuator.findFirst({
    where: { id: actuatorId, fk_mcu: mcu.id },
  });

  if (!actuator) {
    console.warn(`⚠️  Actuator ${actuatorId} not found on MCU ${mcu.name}`);
    return;
  }

  const newState =
    data.state === true ||
    data.state === "true" ||
    data.state === 1 ||
    data.state === "1";
  const batteryPercent = parseBattery(data);
  console.log("***********battery actuator" + batteryPercent);

  // Update targetState optimistically — opening always restarts the countdown
  await prisma.actuator.update({
    where: { id: actuatorId },
    data: {
      targetState: newState,
      toggleStartedAt: newState ? new Date() : null,
      lastSeenAt: new Date(),
      ...(batteryPercent !== undefined ? { batteryPercent } : {}),
    },
  });

  if (actuator.targetState !== newState) {
    // Create action record
    await prisma.actions.create({
      data: {
        actionVal: newState,
        sentAt: new Date(),
        fk_actuator: actuatorId,
        mcuAction: true,
        fk_user: null,
      },
    });

    await notify(
      {
        type: "ACTUATOR_AUTO",
        title: "🤖 Action automatique",
        message: `${actuator.name} ${newState ? "ouvert" : "fermé"} par le MCU`,
        fk_actuator: actuatorId,
        fieldId: mcu.fk_irrigationField,
      },
      (d) => broadcast("notification", d),
      prisma
    );
  }

  // Broadcast to dashboard
  await broadcast("actuator_state", {
    mcuId: mcu.id,
    actuatorId: actuator.id,
    name: actuator.name,
    state: newState,
    fieldId: mcu.fk_irrigationField,
    batteryPercent: batteryPercent ?? actuator.batteryPercent ?? null,
    timestamp: new Date().toISOString(),
  });

  console.log(`✅ Actuator ${actuator.name} state updated: ${data.state}`);
}

// ── 3. MCU status handler ──────────────────────────────────────────
async function handleMCUStatus(mcu: MCU, data: MQTTData) {
  const status = (data.status as string)?.toUpperCase() ?? "OFFLINE";

  // Preserve the firmware/broker-reported source (connect / will / disconnect),
  // otherwise derive from the status value.
  const source =
    data.source === "will" ||
    data.source === "connect" ||
    data.source === "disconnect"
      ? (data.source as "will" | "connect" | "disconnect")
      : status === "OFFLINE"
      ? ("disconnect" as const)
      : ("status" as const);

  await setMCUPresence(
    mcu,
    status as "ONLINE" | "OFFLINE" | "SLEEPING" | "ERROR",
    source,
    parseBattery(data)
  );
}

// ── 4. Ack handler ─────────────────────────────────────────────────
// MCU feedback for a command sent from the dashboard:
//   status "delivered" → command received
//   status "executed"  → actuator operated successfully
//   status "failed"    → actuator unreachable / action could not be done
async function handleAck(mcu: MCU, data: MQTTData) {
  if (!data.commandId) return;

  const raw = String(data.status ?? "delivered").toUpperCase();
  const next: "WAITING" | "DELIVERED" | "EXECUTED" | "FAILED" =
    raw === "EXECUTED" ? "EXECUTED" : raw === "FAILED" ? "FAILED" : "DELIVERED";

  const action = await prisma.actions.findUnique({
    where: { id: data.commandId },
  });
  if (!action) {
    console.warn(`⚠️  Ack for unknown command ${data.commandId}`);
    return;
  }

  const current = action.cmdStatus ?? "WAITING";
  // Forward-only transitions: WAITING → {DELIVERED, EXECUTED, FAILED},
  // DELIVERED → {EXECUTED, FAILED}; EXECUTED/FAILED are terminal.
  const accepted =
    current === "WAITING" ||
    (current === "DELIVERED" && (next === "EXECUTED" || next === "FAILED"));
  if (!accepted || current === next) return;

  await prisma.actions.update({
    where: { id: data.commandId },
    data: { cmdStatus: next, ackedAt: new Date() },
  });

  await broadcast("command_ack", {
    mcuId: mcu.id,
    commandId: data.commandId,
    status: next,
    message: data.message,
  });

  console.log(`✅ Ack: commandId=${data.commandId} status=${next}`);
}

// ── 5. Mesh frames (gateway → server) ──────────────────────────────
// The gateway confirms it applied an encrypted meta config. This is a plain
// status (not a mesh frame): it is authenticated with the gateway's API key.
async function handleGatewayMetaAck(fieldId: string, data: unknown) {
  const d = (data ?? {}) as {
    apiKey?: unknown;
    version?: unknown;
    ok?: unknown;
  };
  const apiKey = typeof d.apiKey === "string" ? d.apiKey : "";
  const version = Number(d.version);
  if (!Number.isInteger(version) || version < 0) return;

  const gateway = await findGatewayMCU(fieldId);
  if (!gateway || !hashEquals(apiKey, gateway.apiKeyHash)) {
    console.warn(`⚠️  meta_ack rejected — not the gateway of field=${fieldId}`);
    return;
  }
  if (d.ok === false) {
    console.warn(`⚠️  Gateway ${fieldId} could not apply meta v${version}`);
    return;
  }

  await prisma.irrigationField.updateMany({
    where: {
      id: fieldId,
      OR: [
        { gatewayReportedMetaVersion: null },
        { gatewayReportedMetaVersion: { lt: version } },
      ],
    },
    data: { gatewayReportedMetaVersion: version },
  });
  console.log(`✅ Gateway ${fieldId} applied meta v${version}`);
}

// The gateway publishes one JSON object per mesh message on .../mesh/up.
// Envelope: apiKey (gateway's own key), deviceId (source mesh id), counter, hops,
// ttl, type, hdr/auth/raw (the signed bytes the source node produced).
async function handleMeshUp(fieldId: string, data: unknown) {
  const parsed = meshUpSchema.safeParse(data);
  if (!parsed.success) {
    console.warn(
      `⚠️  Mesh frame rejected — malformed payload for field=${fieldId}`
    );
    return;
  }
  const frame = parsed.data;

  // 1) The relay must be the field's gateway, using the gateway's own key.
  const gateway = await findGatewayMCU(fieldId);
  if (!gateway || !hashEquals(frame.apiKey, gateway.apiKeyHash)) {
    console.warn(
      `⚠️  Mesh frame rejected — not the gateway of field=${fieldId}`
    );
    return;
  }

  // 2) The named source must exist in this field...
  const mcu = await findMeshMCU(fieldId, frame.deviceId);
  if (!mcu) {
    console.warn(
      `⚠️  Mesh frame for unknown/unpaired meshId=${frame.deviceId} in field=${fieldId}`
    );
    return;
  }

  // 3) ...and its own key must have signed the frame (per-device identity).
  if (!verifyMeshFrame(mcu.apiKeyHash, frame)) {
    console.warn(
      `⚠️  Mesh frame rejected — bad signature for meshId=${frame.deviceId}`
    );
    return;
  }

  // 4) Exact replays are dropped (persistent across worker restarts).
  if (!firstTimeFrame(fieldId, String(mcu.meshId), frame.counter)) {
    console.warn(
      `⚠️  Mesh frame replay dropped (meshId=${frame.deviceId}, counter=${frame.counter})`
    );
    return;
  }

  switch (frame.type) {
    case "report":
      await handleMeshReport(mcu, frame);
      break;
    case "hello":
      await handleMeshHello(mcu, frame);
      break;
    case "pair_req":
      await handleMeshPairReq(mcu, frame);
      break;
    case "ack":
      await handleMeshAck(mcu, frame);
      break;
  }
}

// Store the config version reported by the node, then push ours if it is stale.
async function recordReportedVersion(mcu: MeshMCU, rawVersion: unknown) {
  const version = Number(rawVersion);
  if (!Number.isInteger(version) || version < 0) return;
  if ((mcu.reportedConfigVersion ?? -1) === version) return;

  mcu.reportedConfigVersion = version;
  await prisma.mCU.update({
    where: { id: mcu.id },
    data: { reportedConfigVersion: version },
  });
}

// A report is a list of readings keyed by the sensor's short wire ID:
//   "data": [{ "sensorId": 1, "value": 27.8 }, { "sensorId": 3, "rawValue": 2130 }]
// It may also be an object map: "data": { "1": { "value": 27.8 } }.
// No SensorType name is hardcoded here: whatever sensors the app configured
// on this MCU are looked up by their wire ID.
type ReportEntry = { sensorId: number; value?: number; rawValue?: number };

function reportEntries(raw: unknown): ReportEntry[] {
  const out: ReportEntry[] = [];

  function push(rawId: unknown, rawEntry: unknown) {
    const sensorId = Number(rawId);
    if (!Number.isInteger(sensorId)) return;

    // Shorthand: "data": { "1": 27.8 }
    if (rawEntry === null || typeof rawEntry !== "object") {
      const value = Number(rawEntry);
      if (Number.isFinite(value)) out.push({ sensorId, value });
      return;
    }

    const entry = rawEntry as Record<string, unknown>;
    const item: ReportEntry = { sensorId };
    if (
      entry.value !== undefined &&
      entry.value !== null &&
      entry.value !== ""
    ) {
      const value = Number(entry.value);
      if (Number.isFinite(value)) item.value = value;
    }
    if (
      entry.rawValue !== undefined &&
      entry.rawValue !== null &&
      entry.rawValue !== ""
    ) {
      const rawValue = Number(entry.rawValue);
      if (Number.isFinite(rawValue)) item.rawValue = rawValue;
    }
    if (item.value !== undefined || item.rawValue !== undefined) out.push(item);
  }

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      const record = entry as Record<string, unknown>;
      push(record?.sensorId, entry);
    }
  } else if (raw && typeof raw === "object") {
    for (const [sensorId, entry] of Object.entries(raw)) push(sensorId, entry);
  }

  return out;
}

// The gateway evaluates thresholds locally (it sees every REPORT) and reports
// the edges it just fired in `thr`. The worker does not re-evaluate anything;
// it only turns those edges into notifications for thresholds that opted in.
async function handleThresholdEvents(mcu: MeshMCU, events: unknown) {
  if (!Array.isArray(events) || events.length === 0) return;

  for (const raw of events) {
    const e = raw as { id?: unknown; dir?: unknown; value?: unknown };
    if (typeof e.id !== "string" || !e.id) continue;

    const threshold = await prisma.threshold.findFirst({
      where: { id: e.id, isActive: true },
      select: {
        name: true,
        notify: true,
        fk_sensor: true,
        sensorIds: true,
        fk_actuator: true,
        actions: true,
      },
    });
    if (!threshold || !threshold.notify) continue;

    // The event came from this field's gateway, but only notify if the
    // threshold's sensors or actuators really live in that field.
    const sensorIds =
      threshold.sensorIds.length > 0
        ? threshold.sensorIds
        : threshold.fk_sensor
        ? [threshold.fk_sensor]
        : [];

    let inField = false;
    if (sensorIds.length) {
      inField = !!(await prisma.sensor.findFirst({
        where: {
          id: { in: sensorIds },
          mcu: { fk_irrigationField: mcu.fk_irrigationField },
        },
        select: { id: true },
      }));
    }

    const actionIds = Array.isArray(threshold.actions)
      ? (threshold.actions as { actuatorId?: string }[])
          .map((a) => a.actuatorId)
          .filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    if (threshold.fk_actuator) actionIds.push(threshold.fk_actuator);

    if (!inField && actionIds.length) {
      inField = !!(await prisma.actuator.findFirst({
        where: {
          id: { in: actionIds },
          mcu: { fk_irrigationField: mcu.fk_irrigationField },
        },
        select: { id: true },
      }));
    }
    if (!inField) continue;

    const dir = e.dir === 1 || e.dir === "1" ? 1 : 0;
    const value =
      typeof e.value === "number" && Number.isFinite(e.value) ? e.value : null;

    await notify(
      {
        type: dir === 0 ? "MIN_THRESHOLD" : "MAX_THRESHOLD",
        title:
          dir === 0 ? "📉 Seuil minimum atteint" : "📈 Seuil maximum atteint",
        message: `${threshold.name ?? "Seuil"}${
          value === null ? "" : ` : ${value}`
        }`,
        fk_sensor: threshold.fk_sensor ?? sensorIds[0],
        fk_actuator: threshold.fk_actuator ?? actionIds[0],
        fk_mcu: mcu.id,
        fieldId: mcu.fk_irrigationField,
      },
      (d) => broadcast("notification", d),
      prisma
    );
  }
}

// One REPORT may contain any number of configured sensors. Each reading is
// written through the normal sensor path, so conversion and the live dashboard
// keep working unchanged. Thresholds are evaluated on the gateway; the report
// carries the edges it fired in `thr`.
async function handleMeshReport(mcu: MeshMCU, data: MQTTData) {
  await touchMCU(mcu);
  await recordReportedVersion(mcu, data.cfgVersion);

  const sensors = await loadMeshSensors(mcu.id);
  const byWireId = new Map(
    sensors
      .filter((s) => s.meshSensorId !== null)
      .map((s) => [s.meshSensorId as number, s])
  );

  for (const entry of reportEntries(data.data)) {
    const sensor = byWireId.get(entry.sensorId);
    if (!sensor) {
      console.warn(
        `⚠️  meshId=${mcu.meshId} reported unknown sensorId=${entry.sensorId}`
      );
      continue;
    }
    await handleSensorData(mcu, sensor.id, {
      ...(entry.value !== undefined ? { value: entry.value } : {}),
      ...(entry.rawValue !== undefined ? { rawValue: entry.rawValue } : {}),
    });
  }

  await handleThresholdEvents(mcu, data.thr);
  await maybePushConfig(mcu, sensors);
}

// A HELLO is sent when a node (re)joins and as a heartbeat by actuator nodes.
async function handleMeshHello(mcu: MeshMCU, data: MQTTData) {
  // Presence is refreshed here (not for every frame): a hello is the explicit
  // "I am alive" message, and folding the DB write into this handler avoids a
  // duplicate update on every REPORT/ACK.
  await touchMCU(mcu);

  if (
    mcu.macAddress &&
    data.mac &&
    mcu.macAddress.toUpperCase() !== data.mac.toUpperCase()
  ) {
    // A different board reports the same ID: a replacement must go through
    // pairing again (open a window and re-pair) instead of silently rebinding.
    console.warn(
      `⚠️  meshId=${mcu.meshId} hello from MAC ${data.mac}, server has ${mcu.macAddress} (re-pair needed)`
    );
  }
  await recordReportedVersion(mcu, data.cfgVersion);
  await maybePushConfig(mcu);
}

// PAIR_REQ: one field-wide window is shared by every device class. Any active
// MCU of the field that still has no MAC (or is being replaced) can bind.
async function handleMeshPairReq(mcu: MeshMCU, data: MQTTData) {
  const mac = String(data.mac ?? "").toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(mac)) {
    console.warn(
      `⚠️  PAIR_REQ with bad MAC "${data.mac}" from meshId=${mcu.meshId}`
    );
    return;
  }

  const window = await prisma.meshPairingWindow.findFirst({
    where: {
      fk_irrigationField: mcu.fk_irrigationField,
      pairedAt: null,
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: "desc" },
  });

  if (!window) {
    console.warn(
      `⚠️  PAIR_REQ for meshId=${mcu.meshId} outside an open window`
    );
    return;
  }

  if (
    mcu.macAddress &&
    mcu.macAddress.toUpperCase() !== mac &&
    !window.allowReplace
  ) {
    // Replacing a board: the window must explicitly allow a new MAC.
    console.warn(
      `⚠️  PAIR_REQ for meshId=${mcu.meshId}: MAC ${mac} != bound ${mcu.macAddress} (replace not allowed)`
    );
    return;
  }

  const sensors = await loadMeshSensors(mcu.id);
  const actuators = await loadMeshActuators(mcu.id);

  // First config version for a freshly paired node.
  const configVersion = Math.max(mcu.configVersion, 1);
  const updated = await prisma.mCU.update({
    where: { id: mcu.id },
    data: {
      macAddress: mac,
      configVersion,
      reportedConfigVersion: 0,
    },
  });
  await forgetFrames(mcu.fk_irrigationField, String(mcu.meshId));

  await prisma.meshPairingWindow.update({
    where: { id: window.id },
    data: { pairedAt: new Date(), pairedMac: mac, pairedMcuId: mcu.id },
  });

  const farmId = mcu.irrigationField.FarmingUnit!.id;
  publishMeshDown(farmId, mcu.fk_irrigationField, {
    cmd: "pair_ok",
    id: mcu.meshId,
    mac,
    cfg: buildMeshCfg(updated, sensors, actuators),
  });

  await broadcast("mesh_paired", {
    mcuId: mcu.id,
    fieldId: mcu.fk_irrigationField,
    meshId: mcu.meshId,
    isGateway: mcu.isGateway,
    mac,
  });

  console.log(`✅ Mesh paired: meshId=${mcu.meshId} (${mcu.name}) ← ${mac}`);
}

// ACK closes the loop for COMMAND / CONFIG (PAIR_OK needs no server state change).
async function handleMeshAck(mcu: MeshMCU, data: MQTTData) {
  const forType = String(data.forType ?? "");
  const refId = Number(data.refId);
  const result = Number(data.result ?? 0);

  if (!Number.isInteger(refId)) return;

  // CONFIG: remember the version the node now holds.
  if (forType === MESH_ACK.CONFIG) {
    await prisma.mCU.updateMany({
      where: {
        id: mcu.id,
        OR: [
          { reportedConfigVersion: null },
          { reportedConfigVersion: { lt: refId } },
        ],
      },
      data: { reportedConfigVersion: refId },
    });
    return;
  }

  if (forType === MESH_ACK.PAIR_OK) return; // nothing to store
  if (forType === MESH_ACK.SCHEDULES) {
    console.log(`✅ Mesh ACK: schedules (${refId} entries) received by meshId=${mcu.meshId}`);
    return;
  }

  if (forType !== MESH_ACK.COMMAND) {
    console.warn(
      `⚠️  Unknown ACK forType=${data.forType} from meshId=${mcu.meshId}`
    );
    return;
  }

  const action = await prisma.actions.findFirst({
    where: { meshCmdId: refId, actuator: { is: { fk_mcu: mcu.id } } },
    orderBy: { createdAt: "desc" },
  });
  if (!action) {
    console.warn(
      `⚠️  Mesh ACK for unknown command refId=${refId} (meshId=${mcu.meshId})`
    );
    return;
  }

  const current = action.cmdStatus ?? "WAITING";
  if (current === "EXECUTED" || current === "FAILED") return; // terminal

  const next = result === 0 ? "EXECUTED" : "FAILED";

  await prisma.actions.update({
    where: { id: action.id },
    data: { cmdStatus: next, ackedAt: new Date() },
  });

  if (result === 0) {
    await prisma.actuator.update({
      where: { id: action.fk_actuator },
      data: { lastSeenAt: new Date() },
    });
  } else {
    // The node could not operate: undo the optimistic state set by the dashboard.
    await prisma.actuator.update({
      where: { id: action.fk_actuator },
      data: { targetState: !action.actionVal, toggleStartedAt: null },
    });
  }

  await broadcast("command_ack", {
    mcuId: mcu.id,
    commandId: action.id,
    meshCmdId: refId,
    status: next,
    meshResult: result,
  });

  console.log(`✅ Mesh ACK: cmdId=${refId} action=${action.id} → ${next}`);
}

// ── 6. Mesh command retries ────────────────────────────────────────
// ESP-NOW broadcast is lossy, so the server resends the SAME meshCmdId.
// The node is idempotent: a duplicate is acknowledged but not executed twice.
const MAX_MESH_ATTEMPTS = 3;
const MESH_RETRY_AFTER_MS = 10_000;

async function retryMeshCommands() {
  try {
    const pending = await prisma.actions.findMany({
      where: {
        cmdStatus: "WAITING",
        meshCmdId: { not: null },
        sentAt: { lt: new Date(Date.now() - MESH_RETRY_AFTER_MS) },
        meshAttempts: { lte: MAX_MESH_ATTEMPTS },
      },
      include: {
        actuator: {
          include: {
            mcu: {
              include: { irrigationField: { include: { FarmingUnit: true } } },
            },
          },
        },
      },
    });

    for (const action of pending) {
      const mcu = action.actuator.mcu;
      const farmId = mcu?.irrigationField.FarmingUnit?.id;

      // Give up after the last attempt, or if the MCU disappeared from the mesh.
      if (!mcu || mcu.meshId === null || !mcu.isActive || !farmId) {
        await prisma.actions.update({
          where: { id: action.id },
          data: { cmdStatus: "FAILED" },
        });
        continue;
      }

      if (action.meshAttempts >= MAX_MESH_ATTEMPTS) {
        await prisma.actions.update({
          where: { id: action.id },
          data: { cmdStatus: "FAILED" },
        });
        await broadcast("command_ack", {
          mcuId: mcu.id,
          commandId: action.id,
          meshCmdId: action.meshCmdId,
          status: "FAILED",
          reason: "no_ack",
        });
        continue;
      }

      publishMeshDown(farmId, mcu.fk_irrigationField, {
        cmd: "command",
        id: mcu.meshId,
        actuatorId: action.actuator.meshActuatorId ?? 0,
        cmdId: action.meshCmdId,
        action: action.actionVal ? 1 : 0,
      });

      await prisma.actions.update({
        where: { id: action.id },
        data: { meshAttempts: { increment: 1 }, sentAt: new Date() },
      });
    }
  } catch (e) {
    console.error("❌ Mesh retry error:", e);
  }
}
setInterval(retryMeshCommands, 10_000);

// ── Publish helpers (called from Next.js via HTTP or direct import) ─

// Send actuator command to device
export function publishActuatorCommand(
  farmId: string,
  fieldId: string,
  mcuId: string,
  actuatorId: string,
  commandId: string,
  targetState: boolean
) {
  const topic = `irrigation/${farmId}/${fieldId}/${mcuId}/actuator/${actuatorId}/cmd`;
  const payload = JSON.stringify({ commandId, actuatorId, targetState });
  // Retained: broker keeps the last state → a reconnecting MCU instantly
  // receives the current command when it (re)subscribes.
  client.publish(topic, payload, { qos: 1, retain: true });
  console.log(
    `📤 Actuator cmd → ${actuatorId}: state=${targetState} (retained)`
  );
}

// Send config update to MCU
export function publishMCUConfig(
  farmId: string,
  fieldId: string,
  mcuId: string,
  commandId: string,
  config: {
    sleepingTime?: number;
    autoControlledIrrigation?: boolean;
  }
) {
  const topic = `irrigation/${farmId}/${fieldId}/${mcuId}/config`;
  const payload = JSON.stringify({ commandId, ...config });
  client.publish(topic, payload, { qos: 1, retain: true });
  console.log(`📤 Config → MCU ${mcuId}:`, config, "(retained)");
}

// ── Graceful shutdown ──────────────────────────────────────────────
process.on("SIGINT", () => {
  client.end();
  prisma.$disconnect();
  process.exit(0);
});
process.on("SIGTERM", () => {
  client.end();
  prisma.$disconnect();
  process.exit(0);
});

console.log("🌱 MQTT Worker starting...");
