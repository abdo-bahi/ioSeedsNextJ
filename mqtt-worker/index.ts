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
async function validateMCU(mcuId: string, fieldId: string, rawApiKey: string) {
  const apiKeyHash = crypto
    .createHash("sha256")
    .update(rawApiKey)
    .digest("hex");
    
  return await prisma.mCU.findFirst({
    where: {
      id: mcuId,
      apiKeyHash,
      isActive: true,
      fk_irrigationField: fieldId,
    },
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
    // irrigation / farmId / fieldId / mcuId / ...rest
    const [, , fieldId, mcuId] = parts;
    const data = JSON.parse(payload.toString());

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

  // Check thresholds
  const thresholds = await prisma.threshold.findMany({
    where: { fk_sensor: sensor.id, isActive: true },
  });

  if (thresholds.length) {
    for (const t of thresholds) {
      if (t.minValue !== null && value < t.minValue) {
        await notify(
          {
            type:        "MIN_THRESHOLD",
            title:       "⚠️ Seuil min atteint",
            message:     `${sensor.name} = ${value}${unit} (seuil: ${t.minValue})`,
            fk_sensor:   sensor.id,
            fk_actuator: t.fk_actuator,
            fieldId:     mcu.fk_irrigationField,
          },
          (d) => broadcast("notification", d)
        );
      }

      if (t.maxValue !== null && value > t.maxValue) {
        await notify(
          {
            type:        "MAX_THRESHOLD",
            title:       "⚠️ Seuil max atteint",
            message:     `${sensor.name} = ${value}${unit} (seuil: ${t.maxValue})`,
            fk_sensor:   sensor.id,
            fk_actuator: t.fk_actuator,
            fieldId:     mcu.fk_irrigationField,
          },
          (d) => broadcast("notification", d)
        );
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
