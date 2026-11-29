import mqtt from "mqtt";
import crypto from "crypto";
import * as dotenv from "dotenv";
import path from "path";
// Load .env manually from project root
dotenv.config({ path: path.resolve(__dirname, "../.env") });

import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import type { MCU } from "../generated/prisma/client";
import { notify } from "../src/lib/notifications";
import { convertRawToPhysical } from "../src/lib/sensor-conversion";
import {
  MESH_ACK,
  meshCfg as buildMeshCfg,
  meshTopic,
  type MeshSensorForConfig,
} from "../src/lib/mesh-config";

import http from "http";

interface MQTTData {
  value?:      string | number
  rawValue?:   string | number
  unit?:       string
  state?:      string | boolean
  status?:     string
  source?:     string
  apiKey?:     string
  commandId?:  string
  success?:    boolean
  message?:    string
  // Battery — devices may send either field name.
  batteryPercent?: string | number
  battery?:        string | number
  // Mesh envelope (gateway → server). The gateway adds apiKey/deviceId/counter/hops.
  type?:       string
  deviceId?:   number
  counter?:    number
  hops?:       number
  ttl?:        number
  mac?:        string
  cfgVersion?: number
  // REPORT: [{ sensorId, value?, rawValue? }] or { "<sensorId>": { value } }
  data?:       unknown
  // ACK: explicit name of the acknowledged message ("pair_ok" | "config" | "command")
  forType?:    string
  refId?:      number   // ACK: cmdId or config version
  result?:     number   // ACK: 0 = ok
}

// Normalise a battery value from a payload to a 0-100 number (or undefined).
function parseBattery(data: MQTTData): number | undefined {
  const raw = data.batteryPercent ?? data.battery;
  if (raw === undefined || raw === null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(100, Math.max(0, n));
}

// ── Simple HTTP server for receiving publish commands ──────────────
const httpServer = http.createServer(async (req, res) => {
  if (req.method !== "POST") {
    res.writeHead(405);
    res.end();
    return;
  }

  // Auth check
  const workerKey = req.headers["x-worker-key"];
  if (workerKey !== process.env.WORKER_SECRET) {
    res.writeHead(401);
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }

  // Parse body
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    try {
      const { topic, payload, retain } = JSON.parse(body);
      client.publish(topic, JSON.stringify(payload), {
        qos: 2,
        retain: retain === true, // keep the latest state on the broker
      });
      console.log(`📤 Published to ${topic}${retain === true ? " (retained)" : ""}`);
      res.writeHead(200);
      res.end(JSON.stringify({ ok: true }));
    } catch {
      res.writeHead(500);
      res.end(JSON.stringify({ error: "Failed" }));
    }
  });
});

httpServer.listen(Number(process.env.WORKER_PORT ?? 3001), () => {
  console.log(`📡 Worker HTTP server on port ${process.env.WORKER_PORT ?? 3001}`);
});

// ✅ Create directly here — not from prisma/lib/prisma.ts
const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL!,
});
const prisma = new PrismaClient({ adapter });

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

// Mesh v1: every node shares the gateway's API key, so a mesh frame only proves
// "this sender belongs to the field". We accept any active MCU key of that field
// and then resolve the real device by its numeric meshId.
async function validateFieldApiKey(fieldId: string, rawApiKey: string) {
  if (!rawApiKey) return null;
  return await prisma.mCU.findFirst({
    where: {
      apiKeyHash: sha256(rawApiKey),
      isActive: true,
      fk_irrigationField: fieldId,
    },
    select: { id: true },
  });
}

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

async function maybePushConfig(
  mcu: MeshMCU,
  sensors?: MeshSensorForConfig[]
) {
  const meshId = mcu.meshId;
  if (meshId == null) return;
  const reported = mcu.reportedConfigVersion ?? 0;
  if (reported >= mcu.configVersion) return;             // node is up to date
  const last = lastConfigPush.get(mcu.id) ?? 0;
  if (Date.now() - last < CONFIG_PUSH_MIN_MS) return;
  lastConfigPush.set(mcu.id, Date.now());

  const list = sensors ?? (await loadMeshSensors(mcu.id));
  const farmId = mcu.irrigationField.FarmingUnit!.id;
  publishMeshDown(farmId, mcu.fk_irrigationField, {
    cmd: "config",
    id: meshId,
    cfg: buildMeshCfg(mcu, list),
  });
}

// ── SSE broadcast ──────────────────────────────────────────────────
async function broadcast(event: string, data: unknown) {
  console.log("📡 worker broadcast CALLED")

  try {
    await fetch(`${process.env.NEXT_PUBLIC_BETTER_AUTH_URL}/api/sse/broadcast`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-worker-key": process.env.WORKER_SECRET ?? "",
      },
      body: JSON.stringify({ event, data }),
    });
  } catch(error) {
    console.error("❌ SSE broadcast failed:", error)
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
  const loggable = changed || source === "connect" || source === "disconnect" || source === "will";
  const event = status === "ONLINE" ? ("ON" as const)
    : status === "OFFLINE" ? ("OFF" as const) : status; // SLEEPING / ERROR

    console.log('***********battery mcu'+batteryPercent);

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
        type:    "MCU_INACTIVE",
        title:   "📡 MCU hors ligne",
        message: `${mcu.name} est passé hors ligne`,
        fk_mcu:  mcu.id,
        fieldId: mcu.fk_irrigationField,
      },
      (d) => broadcast("notification", d)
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
        id: true, name: true, status: true, lastSeenAt: true,
        sleepingTime: true, fk_irrigationField: true,
      },
    });
    const now = Date.now();
    for (const mcu of mcus) {
      if (!mcu.lastSeenAt || mcu.status === "OFFLINE") continue;
      const staleMs = now - mcu.lastSeenAt.getTime();
      const allowedMs = mcu.sleepingTime > 0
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
    if (parts[3] === "mesh" && parts[4] === "up") {
      await handleMeshUp(fieldId, data);
      return;
    }

    // Firmware topics: irrigation/<farm>/<field>/<mcuId>/...
    const mcuId = parts[3];

    // Validate MCU
    const mcu = await validateMCU(mcuId, fieldId, data.apiKey ?? "");
    if (!mcu) {
      console.warn(`⚠️  Rejected message — invalid apiKey for mcuId=${mcuId}`);
      return;
    }

    // Any valid message proves the MCU is connected → refresh presence
    await touchMCU(mcu);

    // Route by topic pattern
    if (parts[4] === "sensor" && parts[6] === "data") {
      await handleSensorData(mcu, parts[5], data);
    } else if (parts[4] === "actuator" && parts[6] === "state") {
      await handleActuatorState(mcu, parts[5], data);
    } else if (parts[4] === "status") {
      await handleMCUStatus(mcu, data);
    } else if (parts[4] === "ack") {
      await handleAck(mcu, data);
    }
  } catch (err) {
    console.error("Message error:", err, "topic:", topic);
  }
});

// ── 1. Sensor data handler ─────────────────────────────────────────
async function handleSensorData(mcu: MCU, sensorId: string, data: MQTTData) {
  console.log(`🌱 Sensor ${sensorId}: value=${data.value} raw=${data.rawValue}`);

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
    data.rawValue !== undefined && data.rawValue !== null && data.rawValue !== ""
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

  // Save reading (converted value + raw ADC)
  await prisma.environmentData.create({
    data: {
      value,
      rawValue,
      fk_sensor: sensor.id,
      fk_action: null,
    },
  });

  // Track sensor liveness + battery level reported by the sensor
  const batteryPercent = parseBattery(data);
  console.log('***********battery sensor'+batteryPercent);
  
  await prisma.sensor.update({
    where: { id: sensor.id },
    data: {
      lastSeenAt: new Date(),
      ...(batteryPercent !== undefined ? { batteryPercent } : {}),
    },
  });

  // Broadcast to dashboard 
  await broadcast("sensor_reading", {
    mcuId:      mcu.id,
    sensorId:   sensor.id,
    sensorType: sensor.fk_sensorType,
    fieldId:    mcu.fk_irrigationField,
    value,
    rawValue,
    unit,
    batteryPercent: batteryPercent ?? sensor.batteryPercent ?? null,
    timestamp:  new Date().toISOString(),
  })

  console.log(`✅ Reading saved: ${sensor.name} = ${value}${unit} (raw ${rawValue})`);

  // ── Multi-sensor thresholds ─────────────────────────────────────
  // A threshold may reference several sensors (sensorIds) with an aggregation
  // (AVG/MIN/MAX/SUM/NONE) and a divisor. It fires when the resulting value
  // crosses minValue/maxValue, then drives one or more actuators.
  const candidateThresholds = await prisma.threshold.findMany({
    where: { isActive: true },
  });
  // Only thresholds that involve this sensor (single or multi).
  const relevant = candidateThresholds.filter((t) => {
    const ids = t.sensorIds && t.sensorIds.length ? t.sensorIds : (t.fk_sensor ? [t.fk_sensor] : []);
    return ids.includes(sensor.id);
  });

  for (const t of relevant) {
    const ids = t.sensorIds && t.sensorIds.length ? t.sensorIds : (t.fk_sensor ? [t.fk_sensor] : []);
    // Latest value of each participating sensor.
    const values: number[] = [];
    for (const sid of ids) {
      const s = await prisma.sensor.findUnique({ where: { id: sid }, select: { name: true } });
      const last = await prisma.environmentData.findFirst({
        where: { fk_sensor: sid },
        orderBy: { createdAt: "desc" },
        select: { value: true },
      });
      if (last && Number.isFinite(last.value)) values.push(last.value);
    }
    if (!values.length) continue;

    let agg = values[0];
    if (t.aggregation === "AVG") agg = values.reduce((a, b) => a + b, 0) / values.length;
    else if (t.aggregation === "MIN") agg = Math.min(...values);
    else if (t.aggregation === "MAX") agg = Math.max(...values);
    else if (t.aggregation === "SUM") agg = values.reduce((a, b) => a + b, 0);
    // NONE keeps the first (single sensor) value.
    const divisor = t.divisor && t.divisor !== 0 ? t.divisor : 1;
    const result = agg / divisor;

    const below = t.minValue !== null && result < t.minValue;
    const above = t.maxValue !== null && result > t.maxValue;
    if (!below && !above) continue;

    const state = below ? t.minValueAction : t.maxValueAction;
    const label = below ? "MIN_THRESHOLD" : "MAX_THRESHOLD";
    const bound = below ? t.minValue : t.maxValue;

    await notify(
      {
        type: label,
        title: below ? "⚠️ Seuil min atteint" : "⚠️ Seuil max atteint",
        message: `${t.name ?? "seuil"} = ${result.toFixed(2)} (seuil: ${bound})`,
        fk_sensor: sensor.id,
        fk_actuator: t.fk_actuator ?? undefined,
        fieldId: mcu.fk_irrigationField,
      },
      (d) => broadcast("notification", d)
    );

    // Drive actuators.
    const targets: { actuatorId: string; state: boolean }[] = [];
    if (t.actions && Array.isArray(t.actions)) {
      for (const a of t.actions as { actuatorId?: string; state?: boolean }[]) {
        if (a.actuatorId && a.state !== undefined) targets.push({ actuatorId: a.actuatorId, state: a.state });
      }
    } else if (t.fk_actuator && state !== null && state !== undefined) {
      targets.push({ actuatorId: t.fk_actuator, state: state as boolean });
    }

    for (const tgt of targets) {
      const act = await prisma.actuator.findUnique({
        where: { id: tgt.actuatorId },
        select: { fk_mcu: true, targetState: true },
      });
      if (!act?.fk_mcu) continue;
      const actMcu = await prisma.mCU.findUnique({
        where: { id: act.fk_mcu },
        select: { id: true, meshId: true, fk_irrigationField: true, irrigationField: { select: { FarmingUnit: { select: { id: true } } } } },
      });
      if (!actMcu) continue;
      const farmId = actMcu.irrigationField?.FarmingUnit?.id;
      if (!farmId) continue;

      // Update desired state.
      await prisma.actuator.update({
        where: { id: tgt.actuatorId },
        data: { targetState: tgt.state, toggleStartedAt: tgt.state ? new Date() : null },
      });

      if (actMcu.meshId !== null) {
        const actuatorRow = await prisma.actuator.findUnique({ where: { id: tgt.actuatorId }, select: { meshActuatorId: true } });
        publishMeshDown(farmId, actMcu.fk_irrigationField, {
          cmd: "command",
          id: actMcu.meshId,
          actuatorId: actuatorRow?.meshActuatorId ?? 0,
          cmdId: Date.now() % 65536,
          action: tgt.state ? 1 : 0,
        });
      } else {
        const topic = `irrigation/${farmId}/${actMcu.fk_irrigationField}/${actMcu.id}/actuator/${tgt.actuatorId}/cmd`;
        client.publish(topic, JSON.stringify({ targetState: tgt.state }), { qos: 1, retain: true });
      }
    }
  }
}

// ── 2. Actuator state handler ──────────────────────────────────────
async function handleActuatorState(mcu: MCU, actuatorId: string, data: MQTTData) {
  console.log(`⚡ Actuator ${actuatorId}: state=${data.state}`);

  // Verify actuator belongs to this MCU
  const actuator = await prisma.actuator.findFirst({
    where: { id: actuatorId, fk_mcu: mcu.id },
  });

  if (!actuator) {
    console.warn(`⚠️  Actuator ${actuatorId} not found on MCU ${mcu.name}`);
    return;
  }

  const newState = data.state === true || data.state === "true";
  const batteryPercent = parseBattery(data);
  console.log('***********battery actuator'+batteryPercent);


  // Update targetState optimistically — opening always restarts the countdown
  await prisma.actuator.update({
    where: { id: actuatorId },
    data: {
      targetState:     newState,
      toggleStartedAt: newState ? new Date() : null,
      lastSeenAt:      new Date(),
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
        fk_user:     null,         
      },
    });

    await notify(
      {
        type:        "ACTUATOR_AUTO",
        title:       "🤖 Action automatique",
        message:     `${actuator.name} ${newState ? "ouvert" : "fermé"} par le MCU`,
        fk_actuator: actuatorId,
        fieldId:     mcu.fk_irrigationField,
      },
      (d) => broadcast("notification", d)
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
    data.source === "will" || data.source === "connect" || data.source === "disconnect"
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
    raw === "EXECUTED" ? "EXECUTED"
    : raw === "FAILED" ? "FAILED"
    : "DELIVERED";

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
    current === "WAITING" || (current === "DELIVERED" && (next === "EXECUTED" || next === "FAILED"));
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
// The gateway publishes one JSON object per mesh message on .../mesh/up.
// Envelope: apiKey, deviceId (numeric mesh id), counter, hops, ttl, type.
async function handleMeshUp(fieldId: string, data: MQTTData) {
  const deviceId = Number(data.deviceId);
  //The mesh header uses uint16_t src/dst, so the ID space is 0..65535
  if (!Number.isInteger(deviceId) || deviceId < 1 || deviceId > 65534) {
    console.warn(`⚠️  Mesh frame with invalid deviceId=${data.deviceId}`);
    return;
  }

  const fieldKey = await validateFieldApiKey(fieldId, String(data.apiKey ?? ""));
  if (!fieldKey) {
    console.warn(`⚠️  Mesh frame rejected — invalid apiKey for field=${fieldId}`);
    return;
  }

  const mcu = await findMeshMCU(fieldId, deviceId);
  if (!mcu) {
    console.warn(`⚠️  Mesh frame for unknown/unpaired meshId=${deviceId} in field=${fieldId}`);
    return;
  }

  switch (data.type) {
    case "report":   await handleMeshReport(mcu, data); break;
    case "hello":    await handleMeshHello(mcu, data); break;
    case "pair_req": await handleMeshPairReq(mcu, data); break;
    case "ack":      await handleMeshAck(mcu, data); break;
    default:
      console.warn(`⚠️  Unknown mesh frame type=${data.type} from meshId=${deviceId}`);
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
    if (entry.value !== undefined && entry.value !== null && entry.value !== "") {
      const value = Number(entry.value);
      if (Number.isFinite(value)) item.value = value;
    }
    if (entry.rawValue !== undefined && entry.rawValue !== null && entry.rawValue !== "") {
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

// One REPORT may contain any number of configured sensors. Each reading is
// written through the normal sensor path, so conversion, thresholds and the
// live dashboard keep working unchanged.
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

  await maybePushConfig(mcu, sensors);
}

// A HELLO is sent when a node (re)joins and as a heartbeat by actuator nodes.
async function handleMeshHello(mcu: MeshMCU, data: MQTTData) {
  // Presence is refreshed here (not for every frame): a hello is the explicit
  // "I am alive" message, and folding the DB write into this handler avoids a
  // duplicate update on every REPORT/ACK.
  await touchMCU(mcu);

  if (mcu.macAddress && data.mac && mcu.macAddress.toUpperCase() !== data.mac.toUpperCase()) {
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
    console.warn(`⚠️  PAIR_REQ with bad MAC "${data.mac}" from meshId=${mcu.meshId}`);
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
    console.warn(`⚠️  PAIR_REQ for meshId=${mcu.meshId} outside an open window`);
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

  await prisma.meshPairingWindow.update({
    where: { id: window.id },
    data: { pairedAt: new Date(), pairedMac: mac, pairedMcuId: mcu.id },
  });

  const farmId = mcu.irrigationField.FarmingUnit!.id;
  publishMeshDown(farmId, mcu.fk_irrigationField, {
    cmd: "pair_ok",
    id: mcu.meshId,
    mac,
    cfg: buildMeshCfg(updated, sensors),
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
  const refId   = Number(data.refId);
  const result  = Number(data.result ?? 0);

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

  if (forType === MESH_ACK.PAIR_OK) return;              // nothing to store

  if (forType !== MESH_ACK.COMMAND) {
    console.warn(`⚠️  Unknown ACK forType=${data.forType} from meshId=${mcu.meshId}`);
    return;
  }

  const action = await prisma.actions.findFirst({
    where: { meshCmdId: refId, actuator: { is: { fk_mcu: mcu.id } } },
    orderBy: { createdAt: "desc" },
  });
  if (!action) {
    console.warn(`⚠️  Mesh ACK for unknown command refId=${refId} (meshId=${mcu.meshId})`);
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
            mcu: { include: { irrigationField: { include: { FarmingUnit: true } } } },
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
  console.log(`📤 Actuator cmd → ${actuatorId}: state=${targetState} (retained)`);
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
