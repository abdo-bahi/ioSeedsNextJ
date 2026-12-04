// src/server/routers/device-sync.ts
// Publishes the full actuator/sensor list of an MCU over MQTT (retained)
// whenever devices are created, updated or deleted — the MCU replaces
// its whole device list with the latest config on receipt.
import { prisma } from "../../../prisma/lib/prisma";
import { publishToMCU } from "@/lib/mqtt-publish";
import { meshCfg, meshTopic } from "@/lib/mesh-config";

type MCUContext = {
  farmId:  string;
  fieldId: string;
  mcuId:   string;
};

async function getMCUContext(mcuId: string): Promise<MCUContext | null> {
  const mcu = await prisma.mCU.findUnique({
    where: { id: mcuId },
    select: {
      id: true,
      fk_irrigationField: true,
      irrigationField: {
        select: { FarmingUnit: { select: { id: true } } },
      },
    },
  });

  if (!mcu || !mcu.irrigationField) return null;

  return {
    farmId:  mcu.irrigationField.FarmingUnit!.id,
    fieldId: mcu.fk_irrigationField,
    mcuId:   mcu.id,
  };
}

// ── Actuators ───────────────────────────────────────────────────────
export async function syncActuatorsToMCU(mcuId: string) {
  const ctx = await getMCUContext(mcuId);
  if (!ctx) return;

  const actuators = await prisma.actuator.findMany({
    where: { fk_mcu: mcuId },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      targetState: true,
      toggleTimeLimit: true,
      isActive: true,
      fk_actuatorType: true,
      actuatorType: { select: { name: true, isForIrrigation: true } },
    },
  });

  await publishToMCU(
    `irrigation/${ctx.farmId}/${ctx.fieldId}/${ctx.mcuId}/actuators`,
    {
      commandId: `actuators-${Date.now()}`,
      actuators: actuators.map((a) => ({
        id:           a.id,
        name:         a.name,
        targetState:  a.targetState,
        toggleTimeLimit: a.toggleTimeLimit,
        isActive:     a.isActive,
        actuatorType: a.actuatorType?.name ?? null,
        isForIrrigation: a.actuatorType?.isForIrrigation === true,
      })),
    },
    { retain: true }
  );

  console.log(`📤 Synced ${actuators.length} actuators to MCU ${mcuId}`);
}

// ── Sensors ─────────────────────────────────────────────────────────
export async function syncSensorsToMCU(mcuId: string) {
  const ctx = await getMCUContext(mcuId);
  if (!ctx) return;

  const sensors = await prisma.sensor.findMany({
    where: { fk_mcu: mcuId },
    orderBy: { createdAt: "asc" },
    select: {
      id: true,
      name: true,
      unit: true,
      isActive: true,
      fk_sensorType: true,
      minAnalogue: true,
      maxAnalogue: true,
      minToConvertValue: true,
      maxToConvertValue: true,
      rowValueConversion: true,
    },
  });

  await publishToMCU(
    `irrigation/${ctx.farmId}/${ctx.fieldId}/${ctx.mcuId}/sensors`,
    {
      commandId: `sensors-${Date.now()}`,
      sensors: sensors.map((s) => ({
        id:                 s.id,
        name:               s.name,
        unit:               s.unit,
        isActive:           s.isActive,
        sensorType:         s.fk_sensorType,
        minAnalogue:        s.minAnalogue,
        maxAnalogue:        s.maxAnalogue,
        minToConvertValue:  s.minToConvertValue,
        maxToConvertValue:  s.maxToConvertValue,
        rowValueConversion: s.rowValueConversion,
      })),
    },
    { retain: true }
  );

  console.log(`📤 Synced ${sensors.length} sensors to MCU ${mcuId}`);
}

// ── ESP-NOW mesh CONFIG ─────────────────────────────────────────────
// A sensor change (new row, new pin/type, deactivation) means the node must
// re-read its hardware. Bump the MCU config version and push the new CONFIG.
// ── ESP-NOW mesh thresholds ──────────────────────────────────────
// Thresholds are evaluated on the gateway (it sees every REPORT frame), so we
// push the whole field's threshold set to it as a downlink. DB ids are translated
// to the short wire ids the radio uses.
export async function syncThresholdsToGateway(fieldId: string) {
  const gateway = await prisma.mCU.findFirst({
    where: { fk_irrigationField: fieldId, isGateway: true, isActive: true },
    include: { irrigationField: { include: { FarmingUnit: true } } },
  });

  // A threshold is relevant to this field if any of its sensors OR any of its
  // actuators lives here (multi-sensor thresholds may have no fk_sensor, and
  // multi-actuator ones may have no fk_actuator).
  const thresholds = await prisma.threshold.findMany({
    where: { isActive: true },
    include: { actuator: { include: { mcu: true } } },
  });

  // Translate each threshold into wire ids.
  const payload = [];
  for (const t of thresholds) {
    const sensorIds =
      t.sensorIds && t.sensorIds.length ? t.sensorIds : (t.fk_sensor ? [t.fk_sensor] : []);
    const sensors = [];
    let sensorInField = false;
    for (const sid of sensorIds) {
      const s = await prisma.sensor.findUnique({
        where: { id: sid },
        select: {
          meshSensorId: true,
          // The gateway evaluates thresholds on physical values, so it needs
          // the same analog calibration the worker applies on ingest.
          rowValueConversion: true,
          minAnalogue: true,
          maxAnalogue: true,
          minToConvertValue: true,
          maxToConvertValue: true,
          mcu: { select: { meshId: true, fk_irrigationField: true } },
        },
      });
      if (s?.mcu?.fk_irrigationField === fieldId) sensorInField = true;
      if (
        s?.mcu?.meshId != null &&
        s.meshSensorId != null &&
        s.mcu.fk_irrigationField === fieldId
      ) {
        sensors.push({
          nodeId: s.mcu.meshId,
          sensorId: s.meshSensorId,
          convert: s.rowValueConversion === true,
          aMin: s.minAnalogue,
          aMax: s.maxAnalogue,
          vMin: s.minToConvertValue,
          vMax: s.maxToConvertValue,
        });
      }
    }
    if (!sensors.length || !sensorInField) continue;

    let actions: { actuatorId?: string; state?: boolean }[] = [];
    if (Array.isArray(t.actions) && t.actions.length) {
      actions = t.actions as { actuatorId?: string; state?: boolean }[];
    } else if (t.fk_actuator) {
      actions = [{ actuatorId: t.fk_actuator }];   // legacy single-actuator row
    }

    const acts = [];
    for (const a of actions) {
      if (!a.actuatorId) continue;
      const act = await prisma.actuator.findUnique({
        where: { id: a.actuatorId },
        select: {
          meshActuatorId: true,
          mcu: { select: { meshId: true, fk_irrigationField: true } },
        },
      });
      if (
        act?.mcu?.meshId != null &&
        act.meshActuatorId != null &&
        act.mcu.fk_irrigationField === fieldId
      ) {
        acts.push({ nodeId: act.mcu.meshId, actuatorId: act.meshActuatorId, state: a.state ?? false });
      }
    }
    if (!acts.length) continue;

    // Only send keys that exist: a JSON null would be read as 0 by the firmware.
    // `id` is echoed back with the edge so the worker can notify the right row.
    const entry: Record<string, unknown> = {
      id: t.id,
      sensors,
      aggregation: t.aggregation ?? "NONE",
      divisor: t.divisor ?? 1,
      minValueAction: t.minValueAction ?? false,
      maxValueAction: t.maxValueAction ?? false,
      actuators: acts,
    };
    if (t.minValue !== null && t.minValue !== undefined) entry.minValue = t.minValue;
    if (t.maxValue !== null && t.maxValue !== undefined) entry.maxValue = t.maxValue;
    payload.push(entry);
  }

  if (gateway) {
    const farmId = gateway.irrigationField.FarmingUnit!.id;
    // Retained so a gateway that reboots restores its threshold set on subscribe.
    await publishToMCU(`irrigation/${farmId}/${fieldId}/mesh/down`, {
      cmd: "thresholds",
      thresholds: payload,
    }, { retain: true });
  }

  // Direct (non-mesh) nodes still receive thresholds on their own topic.
  // (handled by existing syncThresholdsToMCU per actuator's MCU)
  console.log(`📤 Synced ${payload.length} thresholds to field ${fieldId} gateway`);
}

export async function syncMeshConfigToMCU(mcuId: string) {
  const mcu = await prisma.mCU.findUnique({
    where: { id: mcuId },
    include: { irrigationField: { include: { FarmingUnit: true } } },
  });
  if (!mcu || mcu.meshId === null) return;

  const updated = await prisma.mCU.update({
    where: { id: mcu.id },
    data: { configVersion: { increment: 1 } },
  });

  const sensors = await prisma.sensor.findMany({
    where: { fk_mcu: mcu.id, isActive: true, meshSensorId: { not: null } },
    orderBy: { meshSensorId: "asc" },
    select: {
      id: true,
      meshSensorId: true,
      meshPin: true,
      sensorType: { select: { meshDriver: true } },
    },
  });

  const actuators = await prisma.actuator.findMany({
    where: { fk_mcu: mcu.id, isActive: true, meshActuatorId: { not: null } },
    orderBy: { meshActuatorId: "asc" },
    select: {
      id: true,
      meshActuatorId: true,
      meshPin: true,
    },
  });

  await publishToMCU(
    meshTopic(mcu.irrigationField.FarmingUnit!.id, mcu.fk_irrigationField),
    {
      cmd: "config",
      id: updated.meshId,
      cfg: meshCfg(updated, sensors, actuators),
    }
  );

  console.log(`📤 Synced mesh CONFIG v${updated.configVersion} to MCU ${mcuId}`);
}